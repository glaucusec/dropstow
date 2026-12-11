import { Hono } from "hono";
import {
  CompleteUploadSchema,
  CreateExternalAssetSchema,
  CreateProductMappingSchema,
  ErrorCode,
  InitUploadSchema,
  ReplaceAssetSchema,
  SignUploadPartSchema,
} from "@dropstow/contracts";
import { createPresignedR2UploadPartUrl } from "../integrations/r2.js";
import type { AppVariables, Env } from "../types.js";

export const catalogRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

catalogRoutes.get("/products", async (c) => {
  const tenantId = c.var.tenantId!;
  const productsRows = await c.env.DB.prepare(
    "SELECT * FROM products WHERE tenant_id = ? ORDER BY created_at DESC"
  )
    .bind(tenantId)
    .all();

  const mappingsRows = await c.env.DB.prepare(
    `SELECT pa.product_id, a.id AS asset_id, a.display_name, a.version, a.bytes, a.state
     FROM product_assets pa
     JOIN assets a ON a.id = pa.asset_id AND a.tenant_id = pa.tenant_id
     WHERE pa.tenant_id = ?
     ORDER BY pa.sort_order ASC`
  )
    .bind(tenantId)
    .all();

  return c.json({
    products: productsRows.results,
    mappings: mappingsRows.results,
  });
});

catalogRoutes.post("/products", async (c) => {
  const tenantId = c.var.tenantId!;
  const body = await c.req.json().catch(() => null);
  const parsed = CreateProductMappingSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Invalid product mapping", correlationId: c.var.correlationId } },
      400
    );
  }

  const nowIso = new Date().toISOString();
  const productId = crypto.randomUUID();

  await c.env.DB.prepare(
    `INSERT INTO products (id, tenant_id, external_variant_id, external_product_id, title, active, delivery_mode, access_limit, expiry_days_override, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, external_variant_id) DO UPDATE SET
       title = excluded.title,
       external_product_id = COALESCE(excluded.external_product_id, products.external_product_id),
       active = excluded.active,
       delivery_mode = excluded.delivery_mode,
       access_limit = excluded.access_limit,
       expiry_days_override = excluded.expiry_days_override,
       updated_at = excluded.updated_at`
  )
    .bind(
      productId,
      tenantId,
      parsed.data.externalVariantId,
      parsed.data.externalProductId ?? null,
      parsed.data.title,
      parsed.data.active ? 1 : 0,
      parsed.data.deliveryMode,
      parsed.data.accessLimit,
      parsed.data.expiryDaysOverride,
      nowIso,
      nowIso
    )
    .run();

  const savedProduct = await c.env.DB.prepare(
    "SELECT id FROM products WHERE tenant_id = ? AND external_variant_id = ?"
  )
    .bind(tenantId, parsed.data.externalVariantId)
    .first<{ id: string }>();

  if (savedProduct && parsed.data.assetIds.length > 0) {
    const stmts: D1PreparedStatement[] = [
      c.env.DB.prepare("DELETE FROM product_assets WHERE tenant_id = ? AND product_id = ?").bind(
        tenantId,
        savedProduct.id
      ),
    ];
    parsed.data.assetIds.forEach((assetId, idx) => {
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO product_assets (id, tenant_id, product_id, asset_id, sort_order)
           SELECT ?, ?, ?, id, ? FROM assets WHERE tenant_id = ? AND id = ?`
        ).bind(crypto.randomUUID(), tenantId, savedProduct.id, idx, tenantId, assetId)
      );
    });
    await c.env.DB.batch(stmts);
  }

  return c.json({ ok: true, productId: savedProduct?.id ?? productId }, 201);
});

catalogRoutes.get("/assets", async (c) => {
  const tenantId = c.var.tenantId!;
  const rows = await c.env.DB.prepare(
    "SELECT * FROM assets WHERE tenant_id = ? ORDER BY created_at DESC"
  )
    .bind(tenantId)
    .all();
  return c.json({ assets: rows.results });
});

catalogRoutes.post("/assets/external", async (c) => {
  const tenantId = c.var.tenantId!;
  const body = await c.req.json().catch(() => null);
  const parsed = CreateExternalAssetSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Invalid external asset payload (must use https://)", correlationId: c.var.correlationId } },
      400
    );
  }

  const assetId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO assets (id, tenant_id, kind, display_name, version, object_key, external_url, bytes, content_type, state, created_at)
     VALUES (?, ?, 'external_url', ?, ?, NULL, ?, 0, 'text/uri-list', 'ready', ?)`
  )
    .bind(assetId, tenantId, parsed.data.displayName, parsed.data.version, parsed.data.externalUrl, nowIso)
    .run();

  return c.json({ ok: true, assetId }, 201);
});

catalogRoutes.post("/assets/:id/replace", async (c) => {
  const tenantId = c.var.tenantId!;
  const oldAssetId = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = ReplaceAssetSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Invalid replace payload", correlationId: c.var.correlationId } },
      400
    );
  }

  const [oldAsset, newAsset] = await Promise.all([
    c.env.DB.prepare("SELECT id FROM assets WHERE tenant_id = ? AND id = ?")
      .bind(tenantId, oldAssetId)
      .first<{ id: string }>(),
    c.env.DB.prepare("SELECT id, state FROM assets WHERE tenant_id = ? AND id = ?")
      .bind(tenantId, parsed.data.newAssetId)
      .first<{ id: string; state: string }>(),
  ]);

  if (!oldAsset || !newAsset || newAsset.state !== "ready") {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Source or replacement ready asset not found", correlationId: c.var.correlationId } },
      404
    );
  }

  const nowIso = new Date().toISOString();
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      "UPDATE product_assets SET asset_id = ? WHERE tenant_id = ? AND asset_id = ?"
    ).bind(newAsset.id, tenantId, oldAssetId),
    c.env.DB.prepare(
      "UPDATE assets SET state = 'archived' WHERE tenant_id = ? AND id = ?"
    ).bind(tenantId, oldAssetId),
    c.env.DB.prepare(
      `INSERT INTO audit_events (id, tenant_id, actor_type, actor_id, action, target_type, target_id, safe_metadata, created_at)
       VALUES (?, ?, 'admin', ?, 'asset.replaced', 'asset', ?, ?, ?)`
    ).bind(
      crypto.randomUUID(),
      tenantId,
      c.var.adminIdentity!,
      oldAssetId,
      JSON.stringify({ newAssetId: newAsset.id, applyToExistingOrders: parsed.data.applyToExistingOrders }),
      nowIso
    ),
  ];

  if (parsed.data.applyToExistingOrders) {
    stmts.push(
      c.env.DB.prepare(
        `UPDATE entitlement_assets SET asset_id = ?
         WHERE tenant_id = ? AND asset_id = ? AND entitlement_id IN (
           SELECT id FROM entitlements WHERE tenant_id = ? AND state IN ('active', 'pending_manual')
         )`
      ).bind(newAsset.id, tenantId, oldAssetId, tenantId)
    );
  }

  await c.env.DB.batch(stmts);
  return c.json({ ok: true, newAssetId: newAsset.id });
});

catalogRoutes.post("/uploads/init", async (c) => {
  const tenantId = c.var.tenantId!;
  const body = await c.req.json().catch(() => null);
  const parsed = InitUploadSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Invalid upload init payload", correlationId: c.var.correlationId } },
      400
    );
  }

  const [tenantRow, usageRow] = await Promise.all([
    c.env.DB.prepare("SELECT storage_quota_bytes FROM tenants WHERE id = ?")
      .bind(tenantId)
      .first<{ storage_quota_bytes: number }>(),
    c.env.DB.prepare(
      "SELECT COALESCE(SUM(bytes), 0) AS used_bytes FROM assets WHERE tenant_id = ? AND state IN ('ready', 'pending')"
    )
      .bind(tenantId)
      .first<{ used_bytes: number }>(),
  ]);

  const quota = tenantRow?.storage_quota_bytes ?? 0;
  const used = usageRow?.used_bytes ?? 0;
  if (used + parsed.data.expectedSize > quota) {
    return c.json(
      { error: { code: ErrorCode.CONFLICT, message: "Tenant storage quota exceeded", correlationId: c.var.correlationId } },
      409
    );
  }

  const assetId = crypto.randomUUID();
  const uploadId = crypto.randomUUID();
  const safeSlug = parsed.data.displayName.replace(/[^\w.\-]/g, "_").slice(0, 80);
  const objectKey = `tenants/${tenantId}/assets/${assetId}/${safeSlug}`;
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + 24 * 3600 * 1000).toISOString();

  const multipart = await c.env.ASSETS.createMultipartUpload(objectKey, {
    httpMetadata: {
      contentType: parsed.data.contentType,
      contentDisposition: `attachment; filename="${safeSlug}"`,
    },
  });

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO assets (id, tenant_id, display_name, version, object_key, bytes, sha256, content_type, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    ).bind(
      assetId,
      tenantId,
      parsed.data.displayName,
      parsed.data.version,
      objectKey,
      parsed.data.expectedSize,
      parsed.data.sha256 ?? null,
      parsed.data.contentType,
      nowIso
    ),
    c.env.DB.prepare(
      `INSERT INTO uploads (id, tenant_id, asset_id, r2_upload_id, expected_size, part_size, state, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'initiated', ?, ?, ?)`
    ).bind(
      uploadId,
      tenantId,
      assetId,
      multipart.uploadId,
      parsed.data.expectedSize,
      parsed.data.partSize,
      expiresAt,
      nowIso,
      nowIso
    ),
  ]);

  return c.json({
    uploadId,
    assetId,
    partSize: parsed.data.partSize,
    expiresAt,
  });
});

catalogRoutes.post("/uploads/:id/parts", async (c) => {
  const tenantId = c.var.tenantId!;
  const uploadId = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = SignUploadPartSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Invalid partNumber", correlationId: c.var.correlationId } },
      400
    );
  }

  const upload = await c.env.DB.prepare(
    `SELECT u.r2_upload_id, u.state, u.expires_at, a.object_key
     FROM uploads u
     JOIN assets a ON a.id = u.asset_id AND a.tenant_id = u.tenant_id
     WHERE u.tenant_id = ? AND u.id = ?`
  )
    .bind(tenantId, uploadId)
    .first<{ r2_upload_id: string; state: string; expires_at: string; object_key: string }>();

  if (!upload || upload.state !== "initiated" || upload.expires_at <= new Date().toISOString()) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Active upload not found", correlationId: c.var.correlationId } },
      404
    );
  }

  const signedUrl = await createPresignedR2UploadPartUrl(c.env, {
    objectKey: upload.object_key,
    uploadId: upload.r2_upload_id,
    partNumber: parsed.data.partNumber,
  });

  return c.json({ signedUrl, partNumber: parsed.data.partNumber });
});

catalogRoutes.post("/uploads/:id/complete", async (c) => {
  const tenantId = c.var.tenantId!;
  const uploadId = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = CompleteUploadSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Invalid parts list", correlationId: c.var.correlationId } },
      400
    );
  }

  const upload = await c.env.DB.prepare(
    `SELECT u.id, u.asset_id, u.r2_upload_id, u.expected_size, u.state, a.object_key
     FROM uploads u
     JOIN assets a ON a.id = u.asset_id AND a.tenant_id = u.tenant_id
     WHERE u.tenant_id = ? AND u.id = ?`
  )
    .bind(tenantId, uploadId)
    .first<{
      id: string;
      asset_id: string;
      r2_upload_id: string;
      expected_size: number;
      state: string;
      object_key: string;
    }>();

  if (!upload || upload.state !== "initiated") {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Upload not found or already finalized", correlationId: c.var.correlationId } },
      404
    );
  }

  const multipart = c.env.ASSETS.resumeMultipartUpload(upload.object_key, upload.r2_upload_id);
  const sortedParts = [...parsed.data.parts].sort((a, b) => a.partNumber - b.partNumber);
  const obj = await multipart.complete(sortedParts);

  const nowIso = new Date().toISOString();
  if (obj.size !== upload.expected_size) {
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE uploads SET state = 'failed', updated_at = ? WHERE id = ?").bind(nowIso, upload.id),
      c.env.DB.prepare("UPDATE assets SET state = 'quarantined' WHERE id = ?").bind(upload.asset_id),
    ]);
    return c.json(
      { error: { code: ErrorCode.CONFLICT, message: "Uploaded byte count mismatch; asset quarantined", correlationId: c.var.correlationId } },
      409
    );
  }

  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE uploads SET state = 'completed', updated_at = ? WHERE id = ?").bind(nowIso, upload.id),
    c.env.DB.prepare("UPDATE assets SET state = 'ready', bytes = ? WHERE id = ?").bind(obj.size, upload.asset_id),
  ]);

  return c.json({ ok: true, assetId: upload.asset_id, bytes: obj.size });
});

catalogRoutes.post("/uploads/:id/abort", async (c) => {
  const tenantId = c.var.tenantId!;
  const uploadId = c.req.param("id");
  const upload = await c.env.DB.prepare(
    `SELECT u.id, u.asset_id, u.r2_upload_id, u.state, a.object_key
     FROM uploads u
     JOIN assets a ON a.id = u.asset_id AND a.tenant_id = u.tenant_id
     WHERE u.tenant_id = ? AND u.id = ?`
  )
    .bind(tenantId, uploadId)
    .first<{ id: string; asset_id: string; r2_upload_id: string; state: string; object_key: string }>();

  if (!upload || upload.state !== "initiated") {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Active upload not found", correlationId: c.var.correlationId } },
      404
    );
  }

  const multipart = c.env.ASSETS.resumeMultipartUpload(upload.object_key, upload.r2_upload_id);
  await multipart.abort().catch(() => {});

  const nowIso = new Date().toISOString();
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE uploads SET state = 'aborted', updated_at = ? WHERE id = ?").bind(nowIso, upload.id),
    c.env.DB.prepare("UPDATE assets SET state = 'archived' WHERE id = ?").bind(upload.asset_id),
  ]);

  return c.json({ ok: true });
});
