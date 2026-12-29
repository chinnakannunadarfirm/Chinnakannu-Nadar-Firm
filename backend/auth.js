const crypto = require("crypto");
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const rateLimit = require("express-rate-limit");
const { z } = require("zod");
const { supabase } = require("./db");
const { isMailConfigured, sendPasswordResetEmail, sendAdminOtpEmail } = require("./mailer");
const { invalidateSessionCache } = require("./ssr");

const router = express.Router();

const COOKIE_NAME = "pcnf_token";
const ADMIN_OTP_COOKIE = "pcnf_admin_2fa";
const JWT_EXPIRES_IN = "7d";
const ADMIN_OTP_TTL_SEC = 5 * 60;
const ADMIN_OTP_COOLDOWN_SEC = 60;
const ADMIN_OTP_MAX_ATTEMPTS = 5;
const RESET_CODE_TTL_MS = 15 * 60 * 1000;
const RESET_COOLDOWN_MS = 60 * 1000;
const RESET_MAX_ATTEMPTS = 5;

function getJwtSecret(domain = "session") {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET environment variable is required");
  if (domain === "session") return secret;
  return crypto.createHmac("sha256", secret).update(`pcnf-jwt-domain:${domain}`).digest("hex");
}

function normalizePhoneDigits(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) return digits.slice(1);
  return digits;
}

const adminOtpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many admin OTP verification attempts. Please wait 15 minutes and try again." }
});

const adminVerifyOtpSchema = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, "Enter the 6-digit verification code sent to your email.")
  })
  .strict();

function maskEmail(email) {
  const parts = String(email || "").split("@");
  if (parts.length !== 2) return "your admin email";
  const local = parts[0];
  const vis = local.length <= 2 ? local[0] || "*" : local.slice(0, 2);
  return `${vis}***@${parts[1]}`;
}

async function createAdminOtpChallenge(res, user, code) {
  const otpTag = `admin2fa:${String(user.email || "").toLowerCase()}`;
  // Invalidate any prior unused admin OTP challenges for this admin
  await supabase
    .from("password_resets")
    .update({ used: true })
    .eq("user_id", user.id)
    .eq("email", otpTag)
    .eq("used", false);

  const codeHash = await bcrypt.hash(code, 10);
  const expiresAt = new Date(Date.now() + ADMIN_OTP_TTL_SEC * 1000).toISOString();
  const { data: row, error } = await supabase
    .from("password_resets")
    .insert({
      user_id: user.id,
      email: otpTag,
      code_hash: codeHash,
      expires_at: expiresAt,
      attempts: 0,
      used: false
    })
    .select("id")
    .single();
  if (error) throw error;

  const challenge = jwt.sign(
    {
      purpose: "admin_2fa",
      sub: user.id,
      email: user.email,
      name: user.name || "Admin",
      tv: Number(user.token_version || 0),
      challengeId: row.id,
      sentAt: Math.floor(Date.now() / 1000)
    },
    getJwtSecret("admin_2fa"),
    { algorithm: "HS256", expiresIn: ADMIN_OTP_TTL_SEC }
  );
  res.cookie(ADMIN_OTP_COOKIE, challenge, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: ADMIN_OTP_TTL_SEC * 1000
  });
}

function clearAdminOtpCookie(res) {
  res.clearCookie(ADMIN_OTP_COOKIE, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production"
  });
}

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many auth attempts. Please try again later." }
});

const strongPassword = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(128, "Password must be 128 characters or fewer")
  .refine((v) => !/\s/.test(v), "Password cannot contain spaces")
  .refine((v) => /[A-Z]/.test(v), "Password must include an uppercase letter")
  .refine((v) => /[a-z]/.test(v), "Password must include a lowercase letter")
  .refine((v) => /\d/.test(v), "Password must include a number")
  .refine((v) => /[^A-Za-z0-9]/.test(v), "Password must include a special character");

const signupSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(120),
    email: z.string().trim().email("Valid email is required").toLowerCase(),
    phone: z
      .string()
      .trim()
      .refine((v) => !v || /^(\+?91[\s-]?)?[6-9]\d{9}$/.test(v.replace(/\s+/g, "")), "Enter a valid 10-digit Indian mobile number")
      .optional(),
    password: strongPassword
  })
  .strict();

const loginSchema = z
  .object({
    email: z.string().trim().min(3, "Email or phone is required").max(160),
    password: z.string().min(1, "Password is required").max(128)
  })
  .strict();

const updateProfileSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(120),
    phone: z
      .string()
      .trim()
      .refine((v) => /^(\+?91[\s-]?)?[6-9]\d{9}$/.test(v.replace(/\s+/g, "")), "Enter a valid 10-digit Indian mobile number"),
    address: z.string().trim().max(400).optional().default(""),
    city: z.string().trim().max(80).optional().default(""),
    pin: z
      .string()
      .trim()
      .refine((v) => !v || /^[1-9]\d{5}$/.test(v), "Enter a valid 6-digit Indian pincode")
      .optional()
      .default("")
  })
  .strict();

const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, "Current password is required").max(128),
    newPassword: strongPassword
  })
  .strict();

function setAuthCookie(res, user) {
  const token = jwt.sign(
    { purpose: "session", sub: user.id, email: user.email, role: user.role, tv: Number(user.token_version || 0) },
    getJwtSecret("session"),
    { algorithm: "HS256", expiresIn: JWT_EXPIRES_IN }
  );

  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 7 * 24 * 60 * 60 * 1000
  });
}

async function verifySessionToken(token) {
  const decoded = jwt.verify(token, getJwtSecret("session"), { algorithms: ["HS256"] });
  if (!decoded || decoded.purpose !== "session" || typeof decoded.tv !== "number" || !decoded.sub) {
    return null;
  }
  const { data: user, error } = await supabase
    .from("users")
    .select("id, email, role, token_version")
    .eq("id", decoded.sub)
    .maybeSingle();
  if (error || !user) return null;
  if (Number(user.token_version || 0) !== decoded.tv) {
    return null;
  }
  return { sub: user.id, email: user.email, role: user.role, tv: Number(user.token_version || 0) };
}

async function optionalAuth(req, _res, next) {
  const token = req.cookies && req.cookies[COOKIE_NAME];
  if (!token) return next();
  try {
    const verified = await verifySessionToken(token);
    if (verified) req.user = verified;
  } catch (_) {}
  return next();
}

async function requireAuth(req, res, next) {
  res.setHeader("Cache-Control", "private, no-store");
  const token = req.cookies && req.cookies[COOKIE_NAME];
  if (!token) return res.status(401).json({ error: "Authentication required" });

  try {
    const verified = await verifySessionToken(token);
    if (!verified) {
      res.clearCookie(COOKIE_NAME, {
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production"
      });
      return res.status(401).json({ error: "Session revoked or expired. Please log in again." });
    }
    req.user = verified;
    return next();
  } catch (_) {
    return res.status(401).json({ error: "Invalid or expired session" });
  }
}

function requireAdmin(req, res, next) {
  return requireAuth(req, res, () => {
    if (!req.user || req.user.role !== "admin") {
      return res.status(403).json({ error: "Admin access required" });
    }
    return next();
  });
}

const USER_FIELDS = "id, name, email, phone, address, city, pin, role, created_at";

router.post("/signup", authLimiter, async (req, res) => {
  const parsed = signupSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  const { name, email, phone, password } = parsed.data;

  try {
    const { data: existing, error: findErr } = await supabase
      .from("users")
      .select("id")
      .eq("email", email)
      .maybeSingle();

    if (findErr) throw findErr;
    if (existing) {
      return res.status(409).json({ error: "An account with this email already exists" });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const { data: user, error: insertErr } = await supabase
      .from("users")
      .insert({
        name,
        email,
        phone: phone || null,
        password_hash: passwordHash,
        role: "customer"
      })
      .select(USER_FIELDS)
      .single();

    if (insertErr) {
      if (insertErr.code === "23505") {
        return res.status(409).json({ error: "An account with this email already exists" });
      }
      throw insertErr;
    }

    res.setHeader("Cache-Control", "private, no-store");
    setAuthCookie(res, user);
    return res.status(201).json({ user });
  } catch (err) {
    console.error("Signup error:", err.message);
    return res.status(500).json({ error: "Unable to create account" });
  }
});

router.post("/login", authLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  const identifier = parsed.data.email.trim();
  const password = parsed.data.password;

  try {
    let user = null;
    if (identifier.includes("@")) {
      const { data, error } = await supabase
        .from("users")
        .select(`${USER_FIELDS}, password_hash, token_version`)
        .eq("email", identifier.toLowerCase())
        .maybeSingle();
      if (error) throw error;
      if (data && (await bcrypt.compare(password, data.password_hash))) {
        user = data;
      }
    } else {
      const targetDigits = normalizePhoneDigits(identifier);
      const { data: candidates, error } = await supabase
        .from("users")
        .select(`${USER_FIELDS}, password_hash, token_version`)
        .limit(500);
      if (error) throw error;
      const matches = (candidates || []).filter(
        (u) => u.phone && (u.phone === identifier || (targetDigits.length >= 8 && normalizePhoneDigits(u.phone) === targetDigits))
      );
      for (const cand of matches) {
        if (await bcrypt.compare(password, cand.password_hash)) {
          user = cand;
          break;
        }
      }
    }

    if (!user) {
      console.warn(`[SECURITY] Failed login attempt for ${identifier} from ${req.ip}`);
      return res.status(401).json({ error: "Invalid email/phone or password." });
    }

    if (user.role === "admin") {
      if (process.env.NODE_ENV === "production" && !isMailConfigured()) {
        console.error("[SECURITY] Admin login blocked: Email OTP service not configured.");
        return res.status(503).json({
          error: "Admin email OTP verification is not configured on the server. Set RESEND_API_KEY or SMTP_USER/SMTP_PASS."
        });
      }
      const otpCode = String(crypto.randomInt(100000, 1000000));
      await sendAdminOtpEmail({
        to: user.email,
        name: user.name,
        code: otpCode,
        ip: req.ip
      });
      await createAdminOtpChallenge(res, user, otpCode);
      console.info(`[SECURITY] Admin Step-1 password verified; email OTP sent to ${user.email} from ${req.ip}`);
      return res.json({
        requiresOtp: true,
        maskedEmail: maskEmail(user.email),
        expiresInMinutes: 5,
        message: `A 6-digit verification code has been sent to ${maskEmail(user.email)}.`
      });
    }
    setAuthCookie(res, user);
    const { password_hash: _omitted, token_version: _tv, ...safeUser } = user;
    return res.json({ user: safeUser });
  } catch (err) {
    console.error("Login error:", err.message);
    return res.status(500).json({ error: "Unable to sign in" });
  }
});

router.post("/admin-verify-otp", adminOtpLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const parsed = adminVerifyOtpSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  const token = req.cookies && req.cookies[ADMIN_OTP_COOKIE];
  if (!token) {
    return res.status(401).json({ error: "Verification session expired. Please sign in with your email and password again." });
  }

  let challenge;
  try {
    challenge = jwt.verify(token, getJwtSecret("admin_2fa"), { algorithms: ["HS256"] });
  } catch (_) {
    clearAdminOtpCookie(res);
    return res.status(401).json({ error: "Verification code expired. Please sign in again to request a new code." });
  }

  if (!challenge || challenge.purpose !== "admin_2fa" || !challenge.sub || !challenge.challengeId) {
    clearAdminOtpCookie(res);
    return res.status(401).json({ error: "Invalid verification session. Please sign in again." });
  }

  try {
    const otpTag = `admin2fa:${String(challenge.email || "").toLowerCase()}`;
    const { data: row, error: rowErr } = await supabase
      .from("password_resets")
      .select("*")
      .eq("id", challenge.challengeId)
      .eq("user_id", challenge.sub)
      .eq("email", otpTag)
      .maybeSingle();

    if (rowErr) throw rowErr;
    if (!row || row.used) {
      clearAdminOtpCookie(res);
      return res.status(401).json({ error: "This verification code has already been used or expired. Please sign in again." });
    }
    if (new Date(row.expires_at).getTime() < Date.now()) {
      await supabase.from("password_resets").update({ used: true }).eq("id", row.id);
      clearAdminOtpCookie(res);
      return res.status(401).json({ error: "Verification code expired. Please sign in again to request a new code." });
    }
    if ((row.attempts || 0) >= ADMIN_OTP_MAX_ATTEMPTS) {
      await supabase.from("password_resets").update({ used: true }).eq("id", row.id);
      clearAdminOtpCookie(res);
      return res.status(429).json({ error: "Too many incorrect verification attempts. Please sign in again for a new code." });
    }

    const matched = await bcrypt.compare(parsed.data.code, row.code_hash);
    if (!matched) {
      const nextAttempts = (row.attempts || 0) + 1;
      const exhausted = nextAttempts >= ADMIN_OTP_MAX_ATTEMPTS;
      await supabase
        .from("password_resets")
        .update({ attempts: nextAttempts, used: exhausted })
        .eq("id", row.id);
      console.warn(`[SECURITY] Invalid admin 2FA OTP attempt (${nextAttempts}/${ADMIN_OTP_MAX_ATTEMPTS}) for ${challenge.email} from ${req.ip}`);
      if (exhausted) {
        clearAdminOtpCookie(res);
        return res.status(429).json({ error: "Too many incorrect verification attempts. Please sign in again for a new code." });
      }
      const left = ADMIN_OTP_MAX_ATTEMPTS - nextAttempts;
      return res.status(400).json({
        error: `Incorrect verification code. ${left} ${left === 1 ? "attempt" : "attempts"} remaining.`
      });
    }

    // Atomically consume single-use OTP challenge so replay is impossible
    const { data: consumed, error: consumeErr } = await supabase
      .from("password_resets")
      .update({ used: true })
      .eq("id", row.id)
      .eq("used", false)
      .gt("expires_at", new Date().toISOString())
      .select("id")
      .maybeSingle();

    if (consumeErr) throw consumeErr;
    if (!consumed) {
      clearAdminOtpCookie(res);
      return res.status(401).json({ error: "This verification code has already been used. Please sign in again." });
    }

    const { data: user, error } = await supabase
      .from("users")
      .select(`${USER_FIELDS}, token_version`)
      .eq("id", challenge.sub)
      .maybeSingle();

    if (error) throw error;
    if (!user || user.role !== "admin" || Number(user.token_version || 0) !== Number(challenge.tv || 0)) {
      clearAdminOtpCookie(res);
      return res.status(401).json({ error: "Admin session is no longer valid. Please sign in again." });
    }

    clearAdminOtpCookie(res);
    setAuthCookie(res, user);
    console.info(`[SECURITY] Admin 2FA OTP verified and logged in: ${user.email} from ${req.ip}`);
    const { token_version: _tv, ...safeUser } = user;
    return res.json({ user: safeUser });
  } catch (err) {
    console.error("Admin OTP verify error:", err.message);
    return res.status(500).json({ error: "Unable to verify code right now. Please try again." });
  }
});

router.post("/admin-resend-otp", adminOtpLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const token = req.cookies && req.cookies[ADMIN_OTP_COOKIE];
  if (!token) {
    return res.status(401).json({ error: "Verification session expired. Please sign in again." });
  }

  let challenge;
  try {
    challenge = jwt.verify(token, getJwtSecret("admin_2fa"), { algorithms: ["HS256"] });
  } catch (_) {
    clearAdminOtpCookie(res);
    return res.status(401).json({ error: "Verification session expired. Please sign in again." });
  }

  if (!challenge || challenge.purpose !== "admin_2fa" || !challenge.sub) {
    clearAdminOtpCookie(res);
    return res.status(401).json({ error: "Invalid verification session. Please sign in again." });
  }

  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const elapsed = nowSec - Number(challenge.sentAt || 0);
    if (elapsed < ADMIN_OTP_COOLDOWN_SEC) {
      const wait = ADMIN_OTP_COOLDOWN_SEC - elapsed;
      return res.status(429).json({ error: `Please wait ${wait} seconds before requesting a new code.` });
    }

    const { data: user, error } = await supabase
      .from("users")
      .select("id, name, email, role, token_version")
      .eq("id", challenge.sub)
      .maybeSingle();

    if (error) throw error;
    if (!user || user.role !== "admin") {
      clearAdminOtpCookie(res);
      return res.status(401).json({ error: "Admin account not found." });
    }

    const otpCode = String(crypto.randomInt(100000, 1000000));
    await sendAdminOtpEmail({
      to: user.email,
      name: user.name,
      code: otpCode,
      ip: req.ip
    });
    await createAdminOtpChallenge(res, user, otpCode);
    console.info(`[SECURITY] Admin 2FA OTP resent to ${user.email} from ${req.ip}`);
    return res.json({
      ok: true,
      maskedEmail: maskEmail(user.email),
      message: `A new 6-digit code has been sent to ${maskEmail(user.email)}.`
    });
  } catch (err) {
    console.error("Admin OTP resend error:", err.message);
    return res.status(500).json({ error: "Unable to resend verification code. Please check email settings." });
  }
});

router.post("/logout", (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  if (req.cookies && req.cookies[COOKIE_NAME]) {
    invalidateSessionCache(req.cookies[COOKIE_NAME]);
  }
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production"
  });
  clearAdminOtpCookie(res);
  return res.json({ ok: true });
});

router.get("/me", requireAuth, async (req, res) => {
  try {
    const { data: user, error } = await supabase
      .from("users")
      .select(USER_FIELDS)
      .eq("id", req.user.sub)
      .maybeSingle();

    if (error) throw error;
    if (!user) return res.status(401).json({ error: "Session user not found" });
    return res.json({ user });
  } catch (err) {
    console.error("/me error:", err.message);
    return res.status(500).json({ error: "Failed to load session" });
  }
});

router.put("/me", requireAuth, async (req, res) => {
  const parsed = updateProfileSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  try {
    const { data: user, error } = await supabase
      .from("users")
      .update(parsed.data)
      .eq("id", req.user.sub)
      .select(USER_FIELDS)
      .single();

    if (error) throw error;
    invalidateSessionCache(null, req.user.sub);
    return res.json({ user });
  } catch (err) {
    console.error("PUT /me error:", err.message);
    return res.status(500).json({ error: "Unable to save profile details" });
  }
});

router.post("/change-password", requireAuth, authLimiter, async (req, res) => {
  const parsed = changePasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  try {
    const { data: user, error } = await supabase
      .from("users")
      .select("id, email, role, password_hash, token_version")
      .eq("id", req.user.sub)
      .maybeSingle();

    if (error) throw error;
    if (!user) return res.status(404).json({ error: "Account not found" });

    const valid = await bcrypt.compare(parsed.data.currentPassword, user.password_hash);
    if (!valid) {
      console.warn(`[SECURITY] Failed password change attempt for user ${user.id} from ${req.ip}`);
      return res.status(401).json({ error: "Current password is incorrect." });
    }

    const nextVersion = Number(user.token_version || 0) + 1;
    const newHash = await bcrypt.hash(parsed.data.newPassword, 12);
    const { error: updErr } = await supabase
      .from("users")
      .update({ password_hash: newHash, token_version: nextVersion })
      .eq("id", user.id);

    if (updErr) throw updErr;
    invalidateSessionCache(null, user.id);
    // Rotate current session cookie with new token_version (immediately revoking all prior sessions)
    setAuthCookie(res, { id: user.id, email: user.email, role: user.role, token_version: nextVersion });
    console.info(`[SECURITY] Password changed & sessions rotated for user ${user.id}`);
    return res.json({ ok: true });
  } catch (err) {
    console.error("POST /change-password error:", err.message);
    return res.status(500).json({ error: "Unable to update password" });
  }
});

const resetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 12,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many password reset requests. Please wait a few minutes." }
});

const forgotPasswordSchema = z
  .object({
    email: z.string().trim().email("Please enter a valid registered email address").toLowerCase()
  })
  .strict();

const verifyResetCodeSchema = z
  .object({
    email: z.string().trim().email("Valid email is required").toLowerCase(),
    code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit verification code from your email")
  })
  .strict();

const resetPasswordSchema = z
  .object({
    resetToken: z.string().min(10).optional(),
    email: z.string().trim().email("Valid email is required").toLowerCase().optional(),
    code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit verification code from your email").optional(),
    newPassword: strongPassword
  })
  .strict();

async function verifyActiveResetCode(email, code) {
  const { data: row, error } = await supabase
    .from("password_resets")
    .select("*")
    .eq("email", email)
    .eq("used", false)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  if (!row) {
    return { ok: false, status: 400, error: "No active verification code found. Please request a new code." };
  }
  if (new Date(row.expires_at).getTime() < Date.now()) {
    await supabase.from("password_resets").update({ used: true }).eq("id", row.id);
    return { ok: false, status: 400, error: "Verification code has expired. Please request a new code." };
  }
  if (row.attempts >= RESET_MAX_ATTEMPTS) {
    await supabase.from("password_resets").update({ used: true }).eq("id", row.id);
    return { ok: false, status: 429, error: "Too many incorrect attempts. Please request a new verification code." };
  }

  const matched = await bcrypt.compare(code, row.code_hash);
  if (!matched) {
    const nextAttempts = (row.attempts || 0) + 1;
    await supabase
      .from("password_resets")
      .update({ attempts: nextAttempts, used: nextAttempts >= RESET_MAX_ATTEMPTS })
      .eq("id", row.id);
    const left = Math.max(0, RESET_MAX_ATTEMPTS - nextAttempts);
    return {
      ok: false,
      status: 400,
      error: left > 0
        ? `Invalid verification code. ${left} ${left === 1 ? "attempt" : "attempts"} remaining.`
        : "Too many incorrect attempts. Please request a new verification code."
    };
  }
  return { ok: true, row };
}

router.post("/forgot-password", resetLimiter, async (req, res) => {
  const parsed = forgotPasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  if (process.env.NODE_ENV === "production" && !isMailConfigured()) {
    return res.status(503).json({
      error: "Email verification is not configured on the server yet. Please contact the showroom at +91 82488 93174."
    });
  }

  const { email } = parsed.data;
  const genericOk = "A 6-digit verification code has been sent to your email.";

  try {
    const { data: user, error: userErr } = await supabase
      .from("users")
      .select("id, name, email")
      .eq("email", email)
      .maybeSingle();

    if (userErr) throw userErr;
    if (!user) {
      return res.status(404).json({
        error: "This email is not registered yet. Please sign up to create an account.",
        notRegistered: true
      });
    }

    const { data: recent } = await supabase
      .from("password_resets")
      .select("id, created_at")
      .eq("email", email)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (recent) {
      const elapsed = Date.now() - new Date(recent.created_at).getTime();
      if (elapsed < RESET_COOLDOWN_MS) {
        // Return identical generic 200 OK to avoid leaking whether an email is registered
        return res.json({ ok: true, message: genericOk, expiresInMinutes: 15 });
      }
    }

    await supabase.from("password_resets").update({ used: true }).eq("user_id", user.id).eq("email", user.email).eq("used", false);

    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + RESET_CODE_TTL_MS).toISOString();

    const { error: insErr } = await supabase.from("password_resets").insert({
      user_id: user.id,
      email: user.email,
      code_hash: codeHash,
      expires_at: expiresAt,
      attempts: 0,
      used: false
    });
    if (insErr) throw insErr;

    const mailRes = await sendPasswordResetEmail({ to: user.email, name: user.name, code });
    return res.json({
      ok: true,
      message: genericOk,
      expiresInMinutes: 15,
      devConsole: mailRes.provider === "dev-console" ? true : undefined
    });
  } catch (err) {
    console.error("POST /forgot-password error:", err.message);
    if (err.code === "MAIL_NOT_CONFIGURED") {
      return res.status(503).json({ error: err.message });
    }
    return res.status(500).json({ error: "Unable to send verification email right now. Please try again." });
  }
});

router.post("/verify-reset-code", resetLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const parsed = verifyResetCodeSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  try {
    const check = await verifyActiveResetCode(parsed.data.email, parsed.data.code);
    if (!check.ok) {
      return res.status(check.status).json({ error: check.error });
    }

    const resetToken = jwt.sign(
      { purpose: "password_reset", sub: check.row.user_id, resetId: check.row.id, email: check.row.email },
      getJwtSecret("password_reset"),
      { algorithm: "HS256", expiresIn: "10m" }
    );
    return res.json({ ok: true, resetToken });
  } catch (err) {
    console.error("POST /verify-reset-code error:", err.message);
    return res.status(500).json({ error: "Unable to verify code" });
  }
});

router.post("/reset-password", resetLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const parsed = resetPasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  const { resetToken, email, code, newPassword } = parsed.data;

  try {
    let userId = null;
    let resetId = null;

    if (resetToken) {
      let decoded;
      try {
        decoded = jwt.verify(resetToken, getJwtSecret("password_reset"), { algorithms: ["HS256"] });
      } catch (_) {
        return res.status(400).json({ error: "Reset session expired. Please verify your email code again." });
      }
      if (!decoded || decoded.purpose !== "password_reset" || !decoded.resetId || !decoded.sub) {
        return res.status(400).json({ error: "Invalid reset session." });
      }
      userId = decoded.sub;
      resetId = decoded.resetId;
    } else if (email && code) {
      const check = await verifyActiveResetCode(email, code);
      if (!check.ok) {
        return res.status(check.status).json({ error: check.error });
      }
      userId = check.row.user_id;
      resetId = check.row.id;
    } else {
      return res.status(400).json({ error: "Email and 6-digit verification code are required." });
    }

    // Atomically mark reset code as used only if still unused and unexpired
    const { data: consumed, error: useErr } = await supabase
      .from("password_resets")
      .update({ used: true })
      .eq("id", resetId)
      .eq("user_id", userId)
      .eq("used", false)
      .gt("expires_at", new Date().toISOString())
      .select("id")
      .maybeSingle();

    if (useErr) throw useErr;
    if (!consumed) {
      return res.status(400).json({ error: "This verification code has already been used or expired. Please request a new code." });
    }

    const { data: targetUser } = await supabase
      .from("users")
      .select("token_version")
      .eq("id", userId)
      .maybeSingle();
    const nextVersion = Number((targetUser && targetUser.token_version) || 0) + 1;

    const newHash = await bcrypt.hash(newPassword, 12);
    const { error: updErr } = await supabase
      .from("users")
      .update({ password_hash: newHash, token_version: nextVersion })
      .eq("id", userId);

    if (updErr) throw updErr;

    invalidateSessionCache(null, userId);
    res.clearCookie(COOKIE_NAME, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production"
    });
    console.info(`[SECURITY] Password reset & all sessions revoked for user ${userId}`);

    return res.json({ ok: true, message: "Password reset successfully. You can now log in with your new password." });
  } catch (err) {
    console.error("POST /reset-password error:", err.message);
    return res.status(500).json({ error: "Unable to reset password right now." });
  }
});

module.exports = { authRouter: router, requireAuth, requireAdmin, optionalAuth };
