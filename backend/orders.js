const crypto = require("crypto");
const express = require("express");
const rateLimit = require("express-rate-limit");
const { z } = require("zod");
const { supabase } = require("./db");
const { requireAuth, requireAdmin, optionalAuth } = require("./auth");
const { invalidateProductCache } = require("./ssr");
const { loadActiveCoupons } = require("./coupons");

const router = express.Router();

const ORDER_STATUSES = ["Confirmed", "Packed", "Out for Delivery", "Delivered", "Cancelled"];
const VALID_PAYMENT_RE =
  /^(?:Pay on Delivery|Razorpay(?:\s*\([^)]{2,50}\))?|UPI(?:\s*\([^)]{3,60}\))?|Card(?:\s+ending in\s+\d{4})?|Net Banking(?:\s*\([^)]{2,50}\))?)$/i;

function isRazorpayConfigured() {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
}

async function razorpayRequest(apiPath, method = "GET", body = null) {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) {
    throw new Error("Razorpay credentials are not configured on the server.");
  }
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
  const res = await fetch(`https://api.razorpay.com/v1${apiPath}`, {
    method,
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/json"
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data && data.error && data.error.description) || `Razorpay API error (${res.status})`;
    const err = new Error(msg);
    err.statusCode = res.status;
    throw err;
  }
  return data;
}

function verifyRazorpaySignature(orderId, paymentId, signature) {
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret || !orderId || !paymentId || !signature) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
  const expBuf = Buffer.from(expected, "utf8");
  const sigBuf = Buffer.from(String(signature).trim(), "utf8");
  return expBuf.length === sigBuf.length && crypto.timingSafeEqual(expBuf, sigBuf);
}

function extractGstConfig(p) {
  const gstIncluded =
    typeof p.gst_included === "boolean"
      ? p.gst_included
      : (p.specs && typeof p.specs === "object" && typeof p.specs._gst_included === "boolean" ? p.specs._gst_included : true);
  const rawRate =
    p.gst_rate != null ? Number(p.gst_rate) : (p.specs && p.specs._gst_rate != null ? Number(p.specs._gst_rate) : 18);
  const gstRate = Number.isFinite(rawRate) ? Math.max(0, Math.min(50, rawRate)) : 18;
  return { gstIncluded, gstRate };
}

function calculateOrderTotals(resolvedItems, discount = 0) {
  const subtotal = resolvedItems.reduce((s, it) => s + Number(it.price || 0) * Number(it.qty || 0), 0);
  const cleanDisc = Math.min(Math.max(0, Number(discount) || 0), subtotal);
  const discRatio = subtotal > 0 ? Math.max(0, (subtotal - cleanDisc) / subtotal) : 1;
  let baseTotal = 0;
  let gstAmount = 0;
  for (const it of resolvedItems) {
    const lineNet = Number(it.price || 0) * Number(it.qty || 0) * discRatio;
    const rate = Number(it.gst_rate != null ? it.gst_rate : 18);
    if (it.gst_included === false) {
      const b = Math.round(lineNet);
      const g = Math.round((lineNet * rate) / 100);
      baseTotal += b;
      gstAmount += g;
    } else {
      const pTotal = Math.round(lineNet);
      const g = rate > 0 ? Math.round(pTotal - pTotal / (1 + rate / 100)) : 0;
      baseTotal += Math.max(0, pTotal - g);
      gstAmount += g;
    }
  }
  const total = subtotal > 0 ? Math.max(0, baseTotal + gstAmount) : 0;
  return { subtotal, discount: cleanDisc, baseTotal, gstAmount, total };
}

const orderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many order requests. Please wait a few minutes and try again." }
});

async function evaluateCoupon(code, subtotal) {
  const clean = String(code || "").trim().toUpperCase();
  if (!clean) return { valid: false, code: "", discount: 0, msg: "" };
  const activeCoupons = await loadActiveCoupons();
  const c = activeCoupons.find((x) => x.code === clean);
  if (!c) return { valid: false, code: "", discount: 0, msg: "Coupon code not recognised." };
  if (subtotal < (c.min || 0)) {
    return {
      valid: false,
      code: "",
      discount: 0,
      msg: `Minimum order of Rs. ${Number(c.min).toLocaleString("en-IN")} required for ${c.code}.`
    };
  }
  let discount = c.type === "percent" ? Math.round((subtotal * c.value) / 100) : c.value;
  if (c.max) discount = Math.min(discount, c.max);
  discount = Math.min(discount, subtotal);
  return {
    valid: true,
    code: c.code,
    discount,
    msg: `${c.code} applied. You save Rs. ${discount.toLocaleString("en-IN")}.`
  };
}

function serializeOrder(row) {
  const total = Math.round((row.amount_paise || 0) / 100);
  const items = Array.isArray(row.items) ? row.items : [];
  return {
    id: row.id,
    orderId: row.order_ref || `PCN-${String(row.id).padStart(6, "0")}`,
    status: row.status || "Confirmed",
    paymentStatus: row.payment_status || "pending",
    items,
    subtotal: row.subtotal != null ? Number(row.subtotal) : total,
    discount: Number(row.discount || 0),
    coupon: row.coupon_code || "",
    gst: row.gst_amount != null ? Number(row.gst_amount) : Math.round(total - total / 1.18),
    total,
    customer: {
      name: row.customer_name || "",
      phone: row.customer_phone || "",
      email: row.customer_email || "",
      address: row.shipping_address || "",
      city: row.city || "Thoothukudi",
      pin: row.pin || "628002",
      notes: row.notes || "",
      payment: row.payment_method || "Pay on Delivery"
    },
    razorpayOrderId: row.razorpay_order_id || null,
    razorpayPaymentId: row.razorpay_payment_id || null,
    at: row.created_at,
    updatedAt: row.updated_at || row.created_at
  };
}

const orderItemSchema = z
  .object({
    id: z.string().trim().min(1).max(120),
    size: z.string().trim().max(60).default("Standard"),
    qty: z.number().int().min(1).max(20)
  })
  .strict();

const validateCouponSchema = z
  .object({
    code: z.string().trim().max(40).optional().default(""),
    items: z.array(orderItemSchema).max(40).optional().default([]),
    subtotal: z.number().min(0).max(100000000).optional()
  })
  .strict();

const createOrderSchema = z
  .object({
    items: z
      .array(orderItemSchema)
      .min(1, "Your cart is empty")
      .max(40),
    coupon: z.string().trim().max(40).optional().default(""),
    customer: z
      .object({
        name: z.string().trim().min(2, "Full name is required").max(120),
        phone: z
          .string()
          .trim()
          .refine((v) => /^(\+?91[\s-]?)?[6-9]\d{9}$/.test(v.replace(/\s+/g, "")), "Enter a valid 10-digit Indian mobile number"),
        email: z.string().trim().email("Enter a valid email address").or(z.literal("")).optional().default(""),
        address: z.string().trim().min(6, "Complete delivery address is required").max(400),
        city: z.string().trim().min(2, "City is required").max(80),
        pin: z.string().trim().regex(/^[1-9]\d{5}$/, "Enter a valid 6-digit Indian pincode"),
        notes: z.string().trim().max(400).optional().default(""),
        payment: z
          .string()
          .trim()
          .min(2)
          .max(80)
          .refine((v) => VALID_PAYMENT_RE.test(v), "Select a valid payment method (UPI, Card, Net Banking, or Pay on Delivery)")
          .default("UPI")
      })
      .strict()
  })
  .strict();

const razorpayVerifySchema = createOrderSchema
  .extend({
    razorpay_order_id: z.string().trim().min(6, "Missing Razorpay order ID").max(120),
    razorpay_payment_id: z.string().trim().min(6, "Missing Razorpay payment ID").max(120),
    razorpay_signature: z.string().trim().regex(/^[a-f0-9]{64}$/i, "Invalid Razorpay payment signature")
  })
  .strict();

const statusSchema = z
  .object({
    status: z.enum(ORDER_STATUSES),
    paymentStatus: z.enum(["pending", "paid", "refunded"]).optional()
  })
  .strict();

function resolveVariantPrice(product, sizeLabel) {
  if (!product) return 0;
  const variants = Array.isArray(product.variants)
    ? product.variants
    : (product.specs && Array.isArray(product.specs._variants) ? product.specs._variants : null);
  if (variants && variants.length && sizeLabel) {
    const clean = String(sizeLabel).trim();
    const match = variants.find((v) => v.label === clean || clean.startsWith(`${v.label} - `));
    if (match) return Number(match.price) || 0;
  }
  return Number(product.price) || 0;
}

async function resolveAndValidateOrderCart(items, coupon, { isCodPayment }) {
  const ids = [...new Set(items.map((x) => x.id))];
  const { data: dbProducts, error: prodErr } = await supabase
    .from("products")
    .select("*")
    .in("id", ids);

  if (prodErr) throw prodErr;
  const prodMap = new Map((dbProducts || []).map((p) => [p.id, p]));

  const neededById = new Map();
  const resolvedItems = [];
  let subtotal = 0;

  for (const it of items) {
    const p = prodMap.get(it.id);
    if (!p) {
      return { ok: false, status: 400, error: `Product "${it.id}" is no longer available.` };
    }
    const unitPrice = Math.max(0, resolveVariantPrice(p, it.size));
    if (unitPrice <= 0) {
      return { ok: false, status: 400, error: `${p.name} is not available for online checkout.` };
    }
    const codAllowed = typeof p.cod_enabled === "boolean"
      ? p.cod_enabled
      : Boolean(p.specs && typeof p.specs === "object" && p.specs.cod_enabled);
    if (isCodPayment && !codAllowed) {
      return {
        ok: false,
        status: 400,
        error: `Pay on Delivery is not available for ${p.name}. Please complete payment via UPI, Card, or Net Banking.`
      };
    }
    const nextNeed = (neededById.get(it.id) || 0) + it.qty;
    if (Number(p.stock) < nextNeed) {
      return {
        ok: false,
        status: 409,
        error:
          Number(p.stock) === 0
            ? `${p.name} is currently out of stock.`
            : `Only ${p.stock} unit(s) of ${p.name} available in showroom stock.`
      };
    }
    const { gstIncluded, gstRate } = extractGstConfig(p);
    neededById.set(it.id, nextNeed);
    subtotal += unitPrice * it.qty;
    resolvedItems.push({
      id: p.id,
      name: p.name,
      brand: p.brand,
      price: unitPrice,
      size: it.size,
      qty: it.qty,
      gst_included: gstIncluded,
      gst_rate: gstRate
    });
  }

  const couponRes = await evaluateCoupon(coupon, subtotal);
  const discount = couponRes.valid ? couponRes.discount : 0;
  const calc = calculateOrderTotals(resolvedItems, discount);
  const total = Math.max(1, calc.total);

  return {
    ok: true,
    prodMap,
    neededById,
    resolvedItems,
    couponRes,
    subtotal,
    discount,
    baseTotal: calc.baseTotal,
    gstAmount: calc.gstAmount,
    total
  };
}

async function commitStockAndCreateOrder({
  req,
  resolved,
  customer,
  isOnlinePay,
  razorpayOrderId = null,
  razorpayPaymentId = null,
  preferredOrderRef = null
}) {
  const decremented = [];
  async function rollbackStock() {
    for (const entry of decremented) {
      try {
        const { data: cur } = await supabase.from("products").select("stock").eq("id", entry.id).maybeSingle();
        if (cur) {
          await supabase
            .from("products")
            .update({ stock: Number(cur.stock || 0) + entry.qty, updated_at: new Date().toISOString() })
            .eq("id", entry.id);
        }
      } catch (rbErr) {
        console.error(`Stock rollback failed for ${entry.id}:`, rbErr.message);
      }
    }
    if (decremented.length) invalidateProductCache();
  }

  for (const [prodId, qtyUsed] of resolved.neededById.entries()) {
    let currentStock = Number(resolved.prodMap.get(prodId).stock);
    let updatedRow = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (currentStock < qtyUsed) {
        await rollbackStock();
        return {
          ok: false,
          status: 409,
          error:
            currentStock === 0
              ? `${resolved.prodMap.get(prodId).name} just went out of stock.`
              : `Only ${currentStock} unit(s) of ${resolved.prodMap.get(prodId).name} left in stock.`
        };
      }
      const { data: uRow, error: stockErr } = await supabase
        .from("products")
        .update({ stock: currentStock - qtyUsed, updated_at: new Date().toISOString() })
        .eq("id", prodId)
        .eq("stock", currentStock)
        .select("id, stock")
        .maybeSingle();
      if (stockErr) {
        await rollbackStock();
        throw stockErr;
      }
      if (uRow) {
        updatedRow = uRow;
        break;
      }
      const { data: fresh } = await supabase.from("products").select("stock").eq("id", prodId).maybeSingle();
      currentStock = fresh ? Number(fresh.stock || 0) : 0;
    }
    if (!updatedRow) {
      await rollbackStock();
      return { ok: false, status: 409, error: `Stock for ${resolved.prodMap.get(prodId).name} changed. Please try again.` };
    }
    decremented.push({ id: prodId, qty: qtyUsed });
  }
  invalidateProductCache();

  let created = null;
  let insErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const orderRef = attempt === 0 && preferredOrderRef ? preferredOrderRef : `PCN-${crypto.randomInt(100000, 1000000)}`;
    const rowToInsert = {
      order_ref: orderRef,
      user_id: req.user ? req.user.sub : null,
      ...(razorpayOrderId ? { razorpay_order_id: razorpayOrderId } : {}),
      ...(razorpayPaymentId ? { razorpay_payment_id: razorpayPaymentId } : {}),
      items: resolved.resolvedItems,
      subtotal: resolved.subtotal,
      discount: resolved.discount,
      coupon_code: resolved.couponRes.valid ? resolved.couponRes.code : "",
      gst_amount: resolved.gstAmount,
      amount_paise: resolved.total * 100,
      payment_method: customer.payment,
      payment_status: isOnlinePay ? "paid" : "pending",
      customer_name: customer.name,
      customer_phone: customer.phone,
      customer_email: customer.email || (req.user ? req.user.email : ""),
      shipping_address: customer.address,
      city: customer.city,
      pin: customer.pin,
      notes: customer.notes || "",
      status: "Confirmed"
    };
    const resIns = await supabase.from("orders").insert(rowToInsert).select("*").single();
    created = resIns.data;
    insErr = resIns.error;
    if (!insErr || insErr.code !== "23505") break;
  }

  if (insErr) {
    await rollbackStock();
    throw insErr;
  }

  if (req.user && req.user.sub) {
    await supabase
      .from("users")
      .update({
        phone: customer.phone,
        address: customer.address,
        city: customer.city,
        pin: customer.pin
      })
      .eq("id", req.user.sub);
  }

  return { ok: true, order: serializeOrder(created) };
}

// Public: report active payment gateway configuration (never exposes secret key)
router.get("/payment-config", (_req, res) => {
  const enabled = isRazorpayConfigured();
  res.setHeader("Cache-Control", "public, max-age=60, s-maxage=60, stale-while-revalidate=300");
  return res.json({
    razorpayEnabled: enabled,
    keyId: enabled ? process.env.RAZORPAY_KEY_ID : null
  });
});

// Authenticated: create authoritative Razorpay order for online payment
router.post("/razorpay/create-order", orderLimiter, requireAuth, async (req, res) => {
  if (!isRazorpayConfigured()) {
    return res.status(503).json({ error: "Razorpay online payments are not configured on the server yet." });
  }
  const parsed = createOrderSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  const { items, coupon, customer } = parsed.data;
  try {
    const resolved = await resolveAndValidateOrderCart(items, coupon, { isCodPayment: false });
    if (!resolved.ok) {
      return res.status(resolved.status).json({ error: resolved.error });
    }

    const orderRef = `PCN-${crypto.randomInt(100000, 1000000)}`;
    const rzOrder = await razorpayRequest("/orders", "POST", {
      amount: resolved.total * 100,
      currency: "INR",
      receipt: orderRef,
      notes: {
        order_ref: orderRef,
        user_id: String(req.user.sub),
        customer_name: customer.name,
        customer_phone: customer.phone
      }
    });

    return res.status(201).json({
      keyId: process.env.RAZORPAY_KEY_ID,
      razorpayOrderId: rzOrder.id,
      amountPaise: rzOrder.amount,
      currency: rzOrder.currency || "INR",
      orderRef,
      subtotal: resolved.subtotal,
      discount: resolved.discount,
      base: resolved.baseTotal,
      gst: resolved.gstAmount,
      total: resolved.total
    });
  } catch (err) {
    console.error("POST /api/orders/razorpay/create-order error:", err.message);
    return res.status(502).json({ error: err.message || "Unable to initiate Razorpay payment. Please try again." });
  }
});

// Authenticated: verify Razorpay HMAC-SHA256 signature & amount, then commit stock & order
router.post("/razorpay/verify", orderLimiter, requireAuth, async (req, res) => {
  if (!isRazorpayConfigured()) {
    return res.status(503).json({ error: "Razorpay online payments are not configured on the server yet." });
  }
  const parsed = razorpayVerifySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  const { razorpay_order_id, razorpay_payment_id, razorpay_signature, items, coupon, customer } = parsed.data;

  try {
    // Idempotency: if this Razorpay order was already verified & saved for this user, return it cleanly
    const { data: existingOrder } = await supabase
      .from("orders")
      .select("*")
      .eq("razorpay_order_id", razorpay_order_id)
      .maybeSingle();
    if (existingOrder) {
      if (Number(existingOrder.user_id) === Number(req.user.sub) || req.user.role === "admin") {
        return res.status(200).json({ order: serializeOrder(existingOrder), idempotent: true });
      }
      return res.status(409).json({ error: "This Razorpay order has already been processed." });
    }

    // 1. Cryptographic HMAC-SHA256 signature verification
    if (!verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature)) {
      console.warn(`[SECURITY] Invalid Razorpay signature for order ${razorpay_order_id} from ${req.ip}`);
      return res.status(400).json({ error: "Payment signature verification failed. Please contact the showroom if money was debited." });
    }

    // 2. Authoritative cart price, GST, coupon, and stock check
    const resolved = await resolveAndValidateOrderCart(items, coupon, { isCodPayment: false });
    if (!resolved.ok) {
      return res.status(resolved.status).json({ error: resolved.error });
    }

    // 3. Cross-check amount with Razorpay server to prevent cross-order cart swapping
    let preferredOrderRef = null;
    try {
      const rzOrder = await razorpayRequest(`/orders/${encodeURIComponent(razorpay_order_id)}`, "GET");
      if (Number(rzOrder.amount) !== resolved.total * 100) {
        console.warn(`[SECURITY] Razorpay amount mismatch: paid ${rzOrder.amount} vs cart ${resolved.total * 100}`);
        return res.status(400).json({ error: "Paid amount does not match cart total. Please contact the showroom." });
      }
      if (rzOrder.receipt && /^PCN-\d{6}$/.test(String(rzOrder.receipt))) {
        preferredOrderRef = String(rzOrder.receipt);
      }
    } catch (rzErr) {
      console.error("Razorpay order cross-check failed:", rzErr.message);
      return res.status(502).json({ error: "Unable to verify payment status with Razorpay. Please retry." });
    }

    // 4. Commit stock & save verified paid order
    const committed = await commitStockAndCreateOrder({
      req,
      resolved,
      customer: {
        ...customer,
        payment: /^Razorpay/i.test(customer.payment) ? customer.payment : `Razorpay (${customer.payment})`
      },
      isOnlinePay: true,
      razorpayOrderId: razorpay_order_id,
      razorpayPaymentId: razorpay_payment_id,
      preferredOrderRef
    });
    if (!committed.ok) {
      return res.status(committed.status).json({ error: committed.error });
    }
    return res.status(201).json({ order: committed.order });
  } catch (err) {
    console.error("POST /api/orders/razorpay/verify error:", err.message);
    return res.status(500).json({ error: "Unable to finalize verified order. Please contact the showroom with your Payment ID." });
  }
});

// Public: validate coupon server-side against live product prices & GST rules
router.post("/validate-coupon", orderLimiter, async (req, res) => {
  const parsed = validateCouponSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }
  const { code, items } = parsed.data;
  let subtotal = Number(parsed.data.subtotal || 0);

  try {
    if (items.length) {
      const ids = [...new Set(items.map((x) => x.id))];
      const { data: prods, error: prodErr } = await supabase.from("products").select("*").in("id", ids);
      if (prodErr) throw prodErr;
      const prodMap = new Map((prods || []).map((p) => [p.id, p]));
      const resolved = [];
      for (const it of items) {
        const p = prodMap.get(it.id);
        if (!p) continue;
        const unit = Math.max(0, resolveVariantPrice(p, it.size));
        const { gstIncluded, gstRate } = extractGstConfig(p);
        resolved.push({ price: unit, qty: it.qty, gst_included: gstIncluded, gst_rate: gstRate });
      }
      subtotal = resolved.reduce((s, it) => s + it.price * it.qty, 0);
      const result = await evaluateCoupon(code, subtotal);
      const calc = calculateOrderTotals(resolved, result.valid ? result.discount : 0);
      return res.json({
        ...result,
        subtotal: calc.subtotal,
        base: calc.baseTotal,
        gst: calc.gstAmount,
        total: calc.total
      });
    }
    const result = await evaluateCoupon(code, subtotal);
    const total = Math.max(0, subtotal - (result.valid ? result.discount : 0));
    const gst = total > 0 ? Math.round(total - total / 1.18) : 0;
    return res.json({ ...result, subtotal, base: Math.max(0, total - gst), gst, total });
  } catch (err) {
    console.error("POST /api/orders/validate-coupon error:", err.message);
    return res.status(500).json({ error: "Unable to validate coupon" });
  }
});

// Authenticated only: place order / complete payment with authoritative DB pricing, GST, and atomic stock rollback
router.post("/", orderLimiter, requireAuth, async (req, res) => {
  const parsed = createOrderSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  const { items, coupon, customer } = parsed.data;
  const isCodPayment = /delivery|cod|cash/i.test(customer.payment);

  // When Razorpay is configured, online payments MUST go through /razorpay/create-order + /razorpay/verify
  if (!isCodPayment && isRazorpayConfigured()) {
    return res.status(400).json({
      error: "Please complete online payment securely through Razorpay Checkout."
    });
  }

  try {
    const resolved = await resolveAndValidateOrderCart(items, coupon, { isCodPayment });
    if (!resolved.ok) {
      return res.status(resolved.status).json({ error: resolved.error });
    }

    const committed = await commitStockAndCreateOrder({
      req,
      resolved,
      customer,
      isOnlinePay: !isCodPayment
    });
    if (!committed.ok) {
      return res.status(committed.status).json({ error: committed.error });
    }
    return res.status(201).json({ order: committed.order });
  } catch (err) {
    console.error("POST /api/orders error:", err.message);
    return res.status(500).json({ error: "Unable to place order. Please try again." });
  }
});

// Authenticated user: list own orders (never leaks orders belonging to another user_id)
router.get("/mine", requireAuth, async (req, res) => {
  try {
    const uid = Number(req.user.sub);
    if (!Number.isInteger(uid) || uid <= 0) {
      return res.status(401).json({ error: "Invalid session" });
    }
    const safeEmail = String(req.user.email || "").replace(/["(),\\]/g, "").trim().toLowerCase();
    const orExpr = safeEmail
      ? `user_id.eq.${uid},and(user_id.is.null,customer_email.eq."${safeEmail}")`
      : `user_id.eq.${uid}`;
    const { data, error } = await supabase
      .from("orders")
      .select("*")
      .or(orExpr)
      .order("created_at", { ascending: false })
      .limit(50);

    if (error) throw error;
    return res.json({ orders: (data || []).map(serializeOrder) });
  } catch (err) {
    console.error("GET /api/orders/mine error:", err.message);
    return res.status(500).json({ error: "Failed to load your orders" });
  }
});

// Public: look up an order receipt by order reference (rate-limited; masks PII for non-owners)
router.get("/track/:orderRef", orderLimiter, optionalAuth, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const ref = String(req.params.orderRef || "").trim().toUpperCase();
  if (!/^PCN-[A-Z0-9-]{4,24}$/.test(ref)) return res.status(400).json({ error: "Valid Order ID is required" });

  try {
    const { data, error } = await supabase
      .from("orders")
      .select("*")
      .eq("order_ref", ref)
      .maybeSingle();

    if (error) throw error;
    if (!data) return res.status(404).json({ error: "Order not found" });

    const serialized = serializeOrder(data);
    const isOwnerOrAdmin =
      req.user &&
      (req.user.role === "admin" ||
        (data.user_id != null && Number(req.user.sub) === Number(data.user_id)) ||
        (data.user_id == null && data.customer_email && String(req.user.email || "").toLowerCase() === String(data.customer_email).toLowerCase()));

    if (!isOwnerOrAdmin) {
      const first = (serialized.customer.name || "").trim().charAt(0);
      serialized.customer.name = first ? `${first}***` : "Customer";
      serialized.customer.phone = serialized.customer.phone
        ? serialized.customer.phone.replace(/\d(?=\d{4})/g, "*")
        : "";
      serialized.customer.email = "";
      serialized.customer.address = `${serialized.customer.city || "Thoothukudi"}, ${serialized.customer.pin || "628002"}`;
      serialized.customer.notes = "";
    }
    return res.json({ order: serialized });
  } catch (err) {
    console.error("GET /api/orders/track error:", err.message);
    return res.status(500).json({ error: "Unable to load order" });
  }
});

// Admin: list all store orders with revenue metrics
router.get("/", requireAdmin, async (_req, res) => {
  try {
    const { data, error } = await supabase
      .from("orders")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(200);

    if (error) throw error;
    const list = (data || []).map(serializeOrder);
    const revenue = list
      .filter((o) => o.status !== "Cancelled")
      .reduce((sum, o) => sum + o.total, 0);
    return res.json({ orders: list, revenue });
  } catch (err) {
    console.error("GET /api/orders error:", err.message);
    return res.status(500).json({ error: "Failed to load orders" });
  }
});

// Admin: update order status (auto-restores inventory on cancellation)
router.patch("/:id/status", requireAdmin, async (req, res) => {
  const parsed = statusSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  const key = String(req.params.id || "").trim();
  const isRef = /^PCN-[A-Z0-9-]{4,24}$/i.test(key);
  const isNumericId = /^\d+$/.test(key) && Number(key) > 0;
  if (!isRef && !isNumericId) {
    return res.status(400).json({ error: "Invalid order ID" });
  }
  const nextStatus = parsed.data.status;

  try {
    const query = supabase.from("orders").select("*");
    const { data: existing, error: findErr } = isRef
      ? await query.eq("order_ref", key.toUpperCase()).maybeSingle()
      : await query.eq("id", Number(key)).maybeSingle();

    if (findErr) throw findErr;
    if (!existing) return res.status(404).json({ error: "Order not found" });

    // Restore stock if moving into Cancelled, or re-deduct if reactivated from Cancelled
    const prevCancelled = existing.status === "Cancelled";
    const nowCancelled = nextStatus === "Cancelled";
    if (prevCancelled !== nowCancelled && Array.isArray(existing.items)) {
      const deltaSign = nowCancelled ? 1 : -1;
      for (const it of existing.items) {
        if (!it.id) continue;
        const { data: p } = await supabase.from("products").select("stock").eq("id", it.id).maybeSingle();
        if (p) {
          const updatedStock = Math.max(0, Number(p.stock) + deltaSign * (Number(it.qty) || 1));
          await supabase
            .from("products")
            .update({ stock: updatedStock, updated_at: new Date().toISOString() })
            .eq("id", it.id);
        }
      }
    }

    const patch = { status: nextStatus, updated_at: new Date().toISOString() };
    if (parsed.data.paymentStatus) {
      patch.payment_status = parsed.data.paymentStatus;
    } else if (nextStatus === "Delivered") {
      patch.payment_status = "paid";
    } else if (nextStatus === "Cancelled" && existing.payment_status === "paid") {
      patch.payment_status = "refunded";
    } else if (prevCancelled && !nowCancelled && existing.payment_status === "refunded") {
      patch.payment_status = /delivery|cod|cash/i.test(existing.payment_method || "") ? "pending" : "paid";
    }

    const { data: updated, error: updErr } = await supabase
      .from("orders")
      .update(patch)
      .eq("id", existing.id)
      .select("*")
      .single();

    if (updErr) throw updErr;
    if (prevCancelled !== nowCancelled) invalidateProductCache();
    return res.json({ order: serializeOrder(updated) });
  } catch (err) {
    console.error("PATCH /api/orders/status error:", err.message);
    return res.status(500).json({ error: "Failed to update order status" });
  }
});

module.exports = { ordersRouter: router };
