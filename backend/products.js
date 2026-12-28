const crypto = require("crypto");
const express = require("express");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const rateLimit = require("express-rate-limit");
const { z } = require("zod");
const { supabase } = require("./db");
const { requireAdmin } = require("./auth");
const { invalidateProductCache, getLiveProducts } = require("./ssr");

const router = express.Router();

const STORAGE_BUCKET = String(process.env.SUPABASE_STORAGE_BUCKET || "product-images").trim() || "product-images";
let bucketEnsured = false;

const ALLOWED_IMAGE_MIMES = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp"
};

function detectImageTypeFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return "image/png";
  }
  // WEBP: RIFF....WEBP
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  return null;
}

async function ensureStorageBucket() {
  if (bucketEnsured || !supabase.storage) return;
  const { data, error } = await supabase.storage.getBucket(STORAGE_BUCKET);
  if (!error && data) {
    bucketEnsured = true;
    return;
  }
  const { error: createErr } = await supabase.storage.createBucket(STORAGE_BUCKET, {
    public: true,
    fileSizeLimit: 5 * 1024 * 1024,
    allowedMimeTypes: Object.keys(ALLOWED_IMAGE_MIMES)
  });
  if (createErr && !/already exists/i.test(String(createErr.message || ""))) {
    throw createErr;
  }
  bucketEnsured = true;
}

function extractStoragePathFromUrl(imageUrl) {
  const marker = `/storage/v1/object/public/${STORAGE_BUCKET}/`;
  const idx = String(imageUrl || "").indexOf(marker);
  if (idx === -1) return null;
  const rel = String(imageUrl).slice(idx + marker.length).split("?")[0].trim();
  return rel && !rel.includes("..") ? decodeURIComponent(rel) : null;
}

const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many file upload requests. Please wait a few minutes." }
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype && Object.prototype.hasOwnProperty.call(ALLOWED_IMAGE_MIMES, file.mimetype)) {
      return cb(null, true);
    }
    return cb(new Error("Only JPEG, PNG, and WebP images are allowed"), false);
  }
});

// Admin: upload product image to Supabase Storage (magic-byte validated, 1-year CDN cache, local offline fallback)
router.post("/upload", requireAdmin, uploadLimiter, (req, res) => {
  upload.single("image")(req, res, async (err) => {
    if (err) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({ error: "Image must be 5 MB or smaller" });
      }
      return res.status(400).json({ error: err.message || "Invalid image upload" });
    }
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: "No image file provided" });
    }

    const detected = detectImageTypeFromBuffer(req.file.buffer);
    if (!detected || detected !== req.file.mimetype) {
      console.warn(`[SECURITY] Rejected spoofed image upload (${req.file.mimetype}) from ${req.ip}`);
      return res.status(400).json({ error: "File content does not match a valid JPEG, PNG, or WebP image" });
    }

    const ext = ALLOWED_IMAGE_MIMES[detected];
    const fileName = `${Date.now()}-${crypto.randomBytes(16).toString("hex")}${ext}`;
    const objectPath = `products/${fileName}`;

    try {
      if (supabase.storage) {
        await ensureStorageBucket();
        const { error: upErr } = await supabase.storage
          .from(STORAGE_BUCKET)
          .upload(objectPath, req.file.buffer, {
            contentType: detected,
            cacheControl: "31536000",
            upsert: false
          });
        if (upErr) throw upErr;
        const { data: pub } = supabase.storage.from(STORAGE_BUCKET).getPublicUrl(objectPath);
        if (!pub || !pub.publicUrl) throw new Error("Unable to resolve public image URL");
        return res.json({ url: pub.publicUrl, storage: "supabase" });
      }
      throw new Error("Supabase Storage client unavailable");
    } catch (storageErr) {
      console.error("Supabase Storage upload error:", storageErr.message);
      // Allow local disk fallback ONLY outside Vercel serverless
      if (!process.env.VERCEL) {
        try {
          const localDir = path.join(__dirname, "..", "assets", "img", "uploads");
          fs.mkdirSync(localDir, { recursive: true });
          fs.writeFileSync(path.join(localDir, fileName), req.file.buffer);
          return res.json({ url: `assets/img/uploads/${fileName}`, storage: "local" });
        } catch (fsErr) {
          console.error("Local upload fallback error:", fsErr.message);
        }
      }
      return res.status(503).json({
        error: "Unable to upload image to Supabase Storage right now. Please try again."
      });
    }
  });
});

const safeImagePath = z
  .string()
  .trim()
  .min(1, "Image path is required")
  .max(400)
  .refine(
    (v) => /^(?:assets\/img\/[a-zA-Z0-9_./-]+\.(?:webp|jpg|jpeg|png)|https:\/\/[^\s"'<>]+)$/i.test(v) && !v.includes(".."),
    "Image must be a valid local assets/img/ path or HTTPS URL"
  );

const variantSchema = z.object({
  label: z.string().trim().min(1).max(80),
  price: z.number().int().min(0).max(10000000).default(0),
  image: safeImagePath.optional(),
  summary: z.string().trim().max(1000).optional(),
  specs: z.record(z.string().trim().max(60), z.string().trim().max(200)).optional()
});

const productSchema = z
  .object({
    id: z.string().trim().min(1, "Product ID is required").max(120).regex(/^[a-z0-9-]+$/i, "Product ID may only contain letters, numbers, and hyphens"),
    name: z.string().trim().min(1, "Product name is required").max(200),
    brand: z.string().trim().min(1, "Brand is required").max(120),
    category: z.string().trim().min(1, "Category is required").max(80),
    price: z.number().int().min(1, "Price must be greater than 0").max(10000000),
    image: safeImagePath,
    badge: z.string().trim().max(60).nullable().optional(),
    featured: z.number().int().min(1).max(99).nullable().optional(),
    sizes: z.array(z.string().trim().max(60)).max(30).default([]),
    variantLabel: z.string().trim().max(60).optional(),
    singleDimension: z.boolean().optional(),
    variants: z.array(variantSchema).max(30).optional(),
    summary: z.string().trim().max(1000).default(""),
    specs: z.record(z.string().trim().max(60), z.string().trim().max(200)).optional().default({}),
    firmness: z.string().trim().max(30).nullable().optional(),
    type: z.string().trim().max(30).nullable().optional(),
    stock: z.number().int().min(0).max(10000).default(10),
    cod_enabled: z.boolean().optional().default(false),
    gst_included: z.boolean().optional().default(true),
    gst_rate: z.number().min(0).max(50).optional().default(18)
  })
  .strict();

const stockSchema = z
  .object({
    stock: z.number().int().min(0, "Stock cannot be negative").max(10000)
  })
  .strict();

const codSchema = z
  .object({
    cod_enabled: z.boolean()
  })
  .strict();

function normalizeProductRow(row) {
  if (!row) return row;
  const specs = row.specs && typeof row.specs === "object" ? { ...row.specs } : {};
  const codEnabled = typeof row.cod_enabled === "boolean" ? row.cod_enabled : Boolean(specs.cod_enabled);
  const gstIncluded = typeof row.gst_included === "boolean"
    ? row.gst_included
    : (typeof specs._gst_included === "boolean" ? specs._gst_included : true);
  const rawGstRate = row.gst_rate != null ? Number(row.gst_rate) : (specs._gst_rate != null ? Number(specs._gst_rate) : 18);
  const gstRate = Number.isFinite(rawGstRate) ? Math.max(0, Math.min(50, rawGstRate)) : 18;
  const rawVariants = Array.isArray(row.variants) ? row.variants : Array.isArray(specs._variants) ? specs._variants : undefined;
  const pricedVariants = Array.isArray(rawVariants) ? rawVariants.filter((v) => Number(v && v.price) > 0) : undefined;
  const variantLabel = row.variantLabel || specs._variantLabel || undefined;
  const singleDimension = typeof row.singleDimension === "boolean" ? row.singleDimension : (typeof specs._singleDimension === "boolean" ? specs._singleDimension : undefined);
  delete specs._variants;
  delete specs._variantLabel;
  delete specs._singleDimension;
  delete specs._gst_included;
  delete specs._gst_rate;
  delete specs.cod_enabled;
  const out = { ...row, specs, cod_enabled: codEnabled, gst_included: gstIncluded, gst_rate: gstRate };
  if (pricedVariants && pricedVariants.length > 1) {
    out.variants = pricedVariants;
    out.price = Math.min(...pricedVariants.map((v) => Number(v.price)));
    if (variantLabel) out.variantLabel = variantLabel;
  } else {
    delete out.variants;
    delete out.variantLabel;
    if (pricedVariants && pricedVariants.length === 1) {
      out.price = Number(pricedVariants[0].price);
    }
  }
  if (typeof singleDimension === "boolean") out.singleDimension = singleDimension;
  return out;
}

function isMissingCodColumn(err) {
  const msg = String((err && (err.message || err.details || err.hint)) || "").toLowerCase();
  return msg.includes("cod_enabled") || msg.includes("variants") || msg.includes("variantlabel") || msg.includes("singledimension");
}

// Public: list products (served from fast in-memory SWR cache + Edge CDN)
router.get("/", async (req, res) => {
  try {
    const cat = req.query.category ? String(req.query.category).trim() : "";
    const brand = req.query.brand ? String(req.query.brand).trim() : "";
    if (cat && !/^[a-z0-9-]{1,60}$/i.test(cat)) {
      return res.status(400).json({ error: "Invalid category filter" });
    }
    if (brand && !/^[a-z0-9 &.-]{1,80}$/i.test(brand)) {
      return res.status(400).json({ error: "Invalid brand filter" });
    }

    const hasAuthCookie = Boolean(req.cookies && req.cookies.pcnf_token);
    if (req.query.fresh === "1") invalidateProductCache();
    let list = await getLiveProducts();
    if (cat) list = list.filter((p) => p.category === cat);
    if (brand) list = list.filter((p) => p.brand === brand);

    res.setHeader(
      "Cache-Control",
      hasAuthCookie ? "private, no-store" : "public, max-age=0, s-maxage=120, stale-while-revalidate=600"
    );
    return res.json({ products: list });
  } catch (err) {
    console.error("GET /api/products error:", err.message);
    return res.status(500).json({ error: "Failed to load products" });
  }
});

// Admin: create product
router.post("/", requireAdmin, async (req, res) => {
  const parsed = productSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  try {
    const { gst_included, gst_rate, ...dbPayload } = parsed.data;
    const specsWithMeta = {
      ...(dbPayload.specs && typeof dbPayload.specs === "object" ? dbPayload.specs : {}),
      _gst_included: gst_included !== false,
      _gst_rate: gst_rate != null ? Number(gst_rate) : 18
    };
    let { data, error } = await supabase
      .from("products")
      .insert({ ...dbPayload, specs: specsWithMeta })
      .select("*")
      .single();

    if (error && isMissingCodColumn(error)) {
      const { cod_enabled, ...rest } = dbPayload;
      const fallback = await supabase
        .from("products")
        .insert({ ...rest, specs: { ...specsWithMeta, cod_enabled: Boolean(cod_enabled) } })
        .select("*")
        .single();
      data = fallback.data;
      error = fallback.error;
    }

    if (error) {
      if (error.code === "23505") {
        return res.status(409).json({ error: "A product with this ID already exists" });
      }
      throw error;
    }
    invalidateProductCache();
    return res.status(201).json({ product: normalizeProductRow(data) });
  } catch (err) {
    console.error("POST /api/products error:", err.message);
    return res.status(500).json({ error: "Failed to create product" });
  }
});

// Admin: update product
router.put("/:id", requireAdmin, async (req, res) => {
  const parsed = productSchema.partial().strict().safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  try {
    const { id: bodyId, gst_included, gst_rate, ...dbPatch } = parsed.data;
    if (bodyId && bodyId !== req.params.id) {
      return res.status(400).json({ error: "Product ID cannot be changed after creation" });
    }
    const { data: existingRow } = await supabase
      .from("products")
      .select("specs")
      .eq("id", req.params.id)
      .maybeSingle();
    const prevSpecs = existingRow && existingRow.specs && typeof existingRow.specs === "object" ? existingRow.specs : {};
    const mergedSpecs = {
      ...(dbPatch.specs && typeof dbPatch.specs === "object" ? dbPatch.specs : prevSpecs)
    };
    // Preserve internal metadata stored in specs unless explicitly updated
    if (prevSpecs._variants && !mergedSpecs._variants) mergedSpecs._variants = prevSpecs._variants;
    if (prevSpecs._variantLabel && !mergedSpecs._variantLabel) mergedSpecs._variantLabel = prevSpecs._variantLabel;
    if (typeof prevSpecs._singleDimension === "boolean" && mergedSpecs._singleDimension === undefined) {
      mergedSpecs._singleDimension = prevSpecs._singleDimension;
    }
    if (typeof gst_included === "boolean") mergedSpecs._gst_included = gst_included;
    else if (typeof prevSpecs._gst_included === "boolean") mergedSpecs._gst_included = prevSpecs._gst_included;
    if (gst_rate != null) mergedSpecs._gst_rate = Number(gst_rate);
    else if (prevSpecs._gst_rate != null) mergedSpecs._gst_rate = prevSpecs._gst_rate;

    let { data, error } = await supabase
      .from("products")
      .update({ ...dbPatch, specs: mergedSpecs, updated_at: new Date().toISOString() })
      .eq("id", req.params.id)
      .select("*")
      .maybeSingle();

    if (error && isMissingCodColumn(error)) {
      const { cod_enabled, ...rest } = dbPatch;
      const nextSpecs = {
        ...mergedSpecs,
        ...(typeof cod_enabled === "boolean" ? { cod_enabled } : {})
      };
      const fallback = await supabase
        .from("products")
        .update({ ...rest, specs: nextSpecs, updated_at: new Date().toISOString() })
        .eq("id", req.params.id)
        .select("*")
        .maybeSingle();
      data = fallback.data;
      error = fallback.error;
    }

    if (error) throw error;
    if (!data) return res.status(404).json({ error: "Product not found" });
    invalidateProductCache();
    return res.json({ product: normalizeProductRow(data) });
  } catch (err) {
    console.error("PUT /api/products error:", err.message);
    return res.status(500).json({ error: "Failed to update product" });
  }
});

// Admin: toggle Pay on Delivery (COD) for a product
router.patch("/:id/cod", requireAdmin, async (req, res) => {
  const parsed = codSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  try {
    let { data, error } = await supabase
      .from("products")
      .update({ cod_enabled: parsed.data.cod_enabled, updated_at: new Date().toISOString() })
      .eq("id", req.params.id)
      .select("*")
      .maybeSingle();

    if (error && isMissingCodColumn(error)) {
      const { data: existing, error: exErr } = await supabase
        .from("products")
        .select("specs")
        .eq("id", req.params.id)
        .maybeSingle();
      if (exErr) throw exErr;
      if (!existing) return res.status(404).json({ error: "Product not found" });
      const nextSpecs = {
        ...(existing.specs && typeof existing.specs === "object" ? existing.specs : {}),
        cod_enabled: parsed.data.cod_enabled
      };
      const fallback = await supabase
        .from("products")
        .update({ specs: nextSpecs, updated_at: new Date().toISOString() })
        .eq("id", req.params.id)
        .select("*")
        .maybeSingle();
      data = fallback.data;
      error = fallback.error;
    }

    if (error) throw error;
    if (!data) return res.status(404).json({ error: "Product not found" });
    invalidateProductCache();
    return res.json({ product: normalizeProductRow(data) });
  } catch (err) {
    console.error("PATCH /api/products/cod error:", err.message);
    return res.status(500).json({ error: "Failed to update Pay on Delivery setting" });
  }
});

// Admin: update stock
router.patch("/:id/stock", requireAdmin, async (req, res) => {
  const parsed = stockSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message });
  }

  try {
    const { data, error } = await supabase
      .from("products")
      .update({ stock: parsed.data.stock, updated_at: new Date().toISOString() })
      .eq("id", req.params.id)
      .select("id, stock")
      .maybeSingle();

    if (error) throw error;
    if (!data) return res.status(404).json({ error: "Product not found" });
    invalidateProductCache();
    return res.json({ product: data });
  } catch (err) {
    console.error("PATCH /api/products/stock error:", err.message);
    return res.status(500).json({ error: "Failed to update stock" });
  }
});

// Admin: delete product (also removes uploaded image from Supabase Storage to save free-tier space)
router.delete("/:id", requireAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("products")
      .delete()
      .eq("id", req.params.id)
      .select("id, image")
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: "Product not found" });
    const storagePath = extractStoragePathFromUrl(data.image);
    if (storagePath && supabase.storage) {
      supabase.storage.from(STORAGE_BUCKET).remove([storagePath]).catch(() => {});
    }
    invalidateProductCache();
    return res.json({ ok: true, id: data.id });
  } catch (err) {
    console.error("DELETE /api/products error:", err.message);
    return res.status(500).json({ error: "Failed to delete product" });
  }
});

module.exports = { productsRouter: router };
