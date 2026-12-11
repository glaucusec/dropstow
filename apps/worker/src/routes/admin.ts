import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import {
  CompleteUploadSchema,
  CreateExternalAssetSchema,
  CreateProductMappingSchema,
  EmailTemplateSchema,
  ErrorCode,
  ExtendEntitlementSchema,
  InitUploadSchema,
  ReplaceAssetSchema,
  ResetEntitlementSchema,
  RevokeEntitlementSchema,
  SignUploadPartSchema,
  TenantPolicySchema,
} from "@revsoliq/contracts";
import { createPresignedR2UploadPartUrl } from "../integrations/r2.js";
import { verifyCloudflareAccessJwt } from "../security/access.js";
import { encryptText, randomToken, sha256Hex } from "../security/crypto.js";
import type { AppVariables, Env } from "../types.js";

export const adminRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

// Cloudflare Access JWT + Tenant Membership middleware
adminRoutes.use("*", async (c, next) => {
  const jwt =
    c.req.header("cf-access-jwt-assertion") ?? getCookie(c, "CF_Authorization");
  const claims = await verifyCloudflareAccessJwt(jwt, c.env);

  if (!claims) {
    return c.json(
      { error: { code: ErrorCode.UNAUTHORIZED, message: "Cloudflare Access authentication required", correlationId: c.var.correlationId } },
      401
    );
  }

  const requestedTenantId = c.req.header("x-tenant-id");
  const membership = requestedTenantId
    ? await c.env.DB.prepare(
        "SELECT tenant_id, role FROM memberships WHERE verified_identity = ? AND tenant_id = ?"
      )
        .bind(claims.email, requestedTenantId)
        .first<{ tenant_id: string; role: "owner" | "operator" | "viewer" }>()
    : await c.env.DB.prepare(
        "SELECT tenant_id, role FROM memberships WHERE verified_identity = ? ORDER BY created_at ASC LIMIT 1"
      )
        .bind(claims.email)
        .first<{ tenant_id: string; role: "owner" | "operator" | "viewer" }>();

  if (!membership) {
    return c.json(
      { error: { code: ErrorCode.FORBIDDEN, message: "No tenant membership found", correlationId: c.var.correlationId } },
      403
    );
  }

  // CSRF check for all state-changing admin calls
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    if (c.req.header("x-requested-with") !== "fetch") {
      return c.json(
        { error: { code: ErrorCode.FORBIDDEN, message: "Missing CSRF header", correlationId: c.var.correlationId } },
        403
      );
    }
    if (membership.role === "viewer") {
      return c.json(
        { error: { code: ErrorCode.FORBIDDEN, message: "Operator role required", correlationId: c.var.correlationId } },
        403
      );
    }
  }

  c.set("adminIdentity", claims.email);
  c.set("tenantId", membership.tenant_id);
  c.set("tenantRole", membership.role);
  await next();
});

adminRoutes.get("/me", async (c) => {
  const tenantId = c.var.tenantId!;
  const tenant = await c.env.DB.prepare(
    "SELECT id, slug, name, shop_domain, state, sender_email, support_email, storage_quota_bytes FROM tenants WHERE id = ?"
  )
    .bind(tenantId)
    .first();

  return c.json({
    identity: c.var.adminIdentity,
    role: c.var.tenantRole,
    deliveryEnabled: c.env.DELIVERY_ENABLED === "true",
    tenant,
  });
});

adminRoutes.get("/overview", async (c) => {
  const tenantId = c.var.tenantId!;

  const firstDay = new Date();
  firstDay.setUTCHours(0, 0, 0, 0);
  firstDay.setUTCDate(firstDay.getUTCDate() - 29);
  const endDay = new Date(firstDay);
  endDay.setUTCDate(endDay.getUTCDate() + 30);

  const [ordersCount, inboxPending, outboxCounts, storageUsed, exceptions, activity] = await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) AS cnt, COUNT(CASE WHEN payment_state = 'review' THEN 1 END) AS review_count FROM orders WHERE tenant_id = ?")
      .bind(tenantId)
      .first<{ cnt: number; review_count: number }>(),
    c.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM webhook_inbox WHERE tenant_id = ? AND state IN ('pending', 'processing', 'failed', 'dlq')"
    )
      .bind(tenantId)
      .first<{ cnt: number }>(),
    c.env.DB.prepare(
      `SELECT state, COUNT(*) AS cnt FROM email_outbox WHERE tenant_id = ? GROUP BY state`
    )
      .bind(tenantId)
      .all<{ state: string; cnt: number }>(),
    c.env.DB.prepare(
      "SELECT COALESCE(SUM(bytes), 0) AS total_bytes FROM assets WHERE tenant_id = ? AND state IN ('ready', 'pending')"
    )
      .bind(tenantId)
      .first<{ total_bytes: number }>(),
    c.env.DB.prepare(
      `SELECT id, display_number, email, payment_state, created_at
       FROM orders WHERE tenant_id = ? AND payment_state = 'review'
       ORDER BY created_at DESC LIMIT 20`
    )
      .bind(tenantId)
      .all(),
    c.env.DB.prepare(
      `SELECT SUBSTR(created_at, 1, 10) AS day, COUNT(*) AS orders,
              SUM(CASE WHEN payment_state = 'review' THEN 1 ELSE 0 END) AS review
       FROM orders
       WHERE tenant_id = ? AND created_at >= ? AND created_at < ?
       GROUP BY day`
    )
      .bind(tenantId, firstDay.toISOString(), endDay.toISOString())
      .all<{ day: string; orders: number; review: number }>(),
  ]);

  const activityByDay = new Map(activity.results.map((row) => [row.day, row]));
  const orderActivity = Array.from({ length: 30 }, (_, index) => {
    const date = new Date(firstDay);
    date.setUTCDate(date.getUTCDate() + index);
    const day = date.toISOString().slice(0, 10);
    return activityByDay.get(day) ?? { day, orders: 0, review: 0 };
  });

  return c.json({
    totalOrders: ordersCount?.cnt ?? 0,
    reviewCount: ordersCount?.review_count ?? 0,
    pendingInbox: inboxPending?.cnt ?? 0,
    outboxByState: Object.fromEntries(outboxCounts.results.map((r) => [r.state, r.cnt])),
    storageUsedBytes: storageUsed?.total_bytes ?? 0,
    reviewOrders: exceptions.results,
    orderActivity,
  });
});

adminRoutes.get("/orders", async (c) => {
  const tenantId = c.var.tenantId!;
  const state = c.req.query("state");
  const q = c.req.query("q");
  const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") ?? "50")));

  let sql = `SELECT id, shopify_order_id, display_number, email, currency, payment_state, is_test, created_at, updated_at
             FROM orders WHERE tenant_id = ?`;
  const binds: unknown[] = [tenantId];

  if (state) {
    sql += " AND payment_state = ?";
    binds.push(state);
  }
  if (q) {
    sql += " AND (display_number LIKE ? OR email LIKE ? OR shopify_order_id LIKE ?)";
    binds.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  sql += " ORDER BY created_at DESC LIMIT ?";
  binds.push(limit);

  const rows = await c.env.DB.prepare(sql).bind(...binds).all();
  return c.json({ orders: rows.results });
});

adminRoutes.get("/orders/:id", async (c) => {
  const tenantId = c.var.tenantId!;
  const orderId = c.req.param("id");

  const order = await c.env.DB.prepare("SELECT * FROM orders WHERE tenant_id = ? AND id = ?")
    .bind(tenantId, orderId)
    .first();

  if (!order) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Order not found", correlationId: c.var.correlationId } },
      404
    );
  }

  const [lines, entitlements, emails, audit] = await Promise.all([
    c.env.DB.prepare("SELECT * FROM order_lines WHERE tenant_id = ? AND order_id = ?")
      .bind(tenantId, orderId)
      .all(),
    c.env.DB.prepare(
      `SELECT e.*, ea.asset_id, a.display_name AS asset_name, a.bytes AS asset_bytes
       FROM entitlements e
       LEFT JOIN entitlement_assets ea ON ea.entitlement_id = e.id AND ea.tenant_id = e.tenant_id
       LEFT JOIN assets a ON a.id = ea.asset_id AND a.tenant_id = e.tenant_id
       WHERE e.tenant_id = ? AND e.order_id = ?`
    )
      .bind(tenantId, orderId)
      .all(),
    c.env.DB.prepare(
      `SELECT id, kind, generation, state, attempts, provider_id, last_error, created_at, updated_at
       FROM email_outbox WHERE tenant_id = ? AND order_id = ? ORDER BY generation DESC`
    )
      .bind(tenantId, orderId)
      .all(),
    c.env.DB.prepare(
      `SELECT id, actor_type, actor_id, action, target_type, target_id, safe_metadata, created_at
       FROM audit_events WHERE tenant_id = ? AND target_id = ? ORDER BY created_at DESC LIMIT 50`
    )
      .bind(tenantId, orderId)
      .all(),
  ]);

  return c.json({
    order,
    lines: lines.results,
    entitlements: entitlements.results,
    emails: emails.results,
    audit: audit.results,
  });
});

adminRoutes.post("/orders/:id/resend", async (c) => {
  const tenantId = c.var.tenantId!;
  const orderId = c.req.param("id");
  const nowIso = new Date().toISOString();

  const order = await c.env.DB.prepare(
    "SELECT id, email, payment_state FROM orders WHERE tenant_id = ? AND id = ?"
  )
    .bind(tenantId, orderId)
    .first<{ id: string; email: string | null; payment_state: string }>();

  if (!order) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Order not found", correlationId: c.var.correlationId } },
      404
    );
  }
  if (!order.email || order.payment_state === "cancelled" || order.payment_state === "refunded") {
    return c.json(
      { error: { code: ErrorCode.CONFLICT, message: "Order is not eligible for email delivery", correlationId: c.var.correlationId } },
      409
    );
  }

  const maxGenRow = await c.env.DB.prepare(
    "SELECT COALESCE(MAX(generation), 0) AS max_gen FROM email_outbox WHERE tenant_id = ? AND order_id = ?"
  )
    .bind(tenantId, orderId)
    .first<{ max_gen: number }>();

  const nextGen = (maxGenRow?.max_gen ?? 0) + 1;
  const rawPortalToken = randomToken(32);
  const tokenHash = await sha256Hex(rawPortalToken);
  const ent = await c.env.DB.prepare(
    "SELECT expires_at FROM entitlements WHERE tenant_id = ? AND order_id = ? AND state = 'active' ORDER BY expires_at DESC LIMIT 1"
  )
    .bind(tenantId, orderId)
    .first<{ expires_at: string }>();

  if (!ent) {
    return c.json(
      { error: { code: ErrorCode.CONFLICT, message: "No active entitlements to resend", correlationId: c.var.correlationId } },
      409
    );
  }

  const encKey = c.env.TOKEN_ENCRYPTION_KEY ?? "dev-insecure-key-replace-in-prod";
  const encryptedPayload = await encryptText(encKey, JSON.stringify({ portalToken: rawPortalToken }));
  const outboxId = crypto.randomUUID();

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO portal_tokens (id, tenant_id, order_id, token_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(crypto.randomUUID(), tenantId, orderId, tokenHash, ent.expires_at, nowIso),
    c.env.DB.prepare(
      `INSERT INTO email_outbox (id, tenant_id, order_id, kind, generation, state, attempts, encrypted_payload, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, ?, 'resend', ?, 'pending', 0, ?, ?, ?, ?)`
    ).bind(outboxId, tenantId, orderId, nextGen, encryptedPayload, nowIso, nowIso, nowIso),
    c.env.DB.prepare(
      `INSERT INTO audit_events (id, tenant_id, actor_type, actor_id, action, target_type, target_id, safe_metadata, created_at)
       VALUES (?, ?, 'admin', ?, 'order.email_resent', 'order', ?, ?, ?)`
    ).bind(
      crypto.randomUUID(),
      tenantId,
      c.var.adminIdentity!,
      orderId,
      JSON.stringify({ generation: nextGen }),
      nowIso
    ),
  ]);

  try {
    await c.env.EVENT_QUEUE.send({ type: "send_email", outboxId, tenantId });
  } catch {
    // Cron recovery will pick up pending outbox row
  }

  return c.json({ ok: true, outboxId, generation: nextGen });
});

/**
 * Releases `pending_manual` entitlements on an order, creates a portal token, and queues delivery email.
 */
adminRoutes.post("/orders/:id/release", async (c) => {
  const tenantId = c.var.tenantId!;
  const orderId = c.req.param("id");
  const nowIso = new Date().toISOString();

  const order = await c.env.DB.prepare(
    "SELECT id, email, payment_state FROM orders WHERE tenant_id = ? AND id = ?"
  )
    .bind(tenantId, orderId)
    .first<{ id: string; email: string | null; payment_state: string }>();

  if (!order) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Order not found", correlationId: c.var.correlationId } },
      404
    );
  }
  if (order.payment_state === "cancelled" || order.payment_state === "refunded") {
    return c.json(
      { error: { code: ErrorCode.CONFLICT, message: "Cannot release refunded or cancelled order", correlationId: c.var.correlationId } },
      409
    );
  }

  const pending = await c.env.DB.prepare(
    "SELECT id, expires_at FROM entitlements WHERE tenant_id = ? AND order_id = ? AND state = 'pending_manual'"
  )
    .bind(tenantId, orderId)
    .all<{ id: string; expires_at: string }>();

  if (pending.results.length === 0) {
    return c.json(
      { error: { code: ErrorCode.CONFLICT, message: "No pending manual entitlements to release", correlationId: c.var.correlationId } },
      409
    );
  }

  const latestExpiry = pending.results.reduce(
    (max, r) => (r.expires_at > max ? r.expires_at : max),
    pending.results[0]!.expires_at
  );

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      "UPDATE entitlements SET state = 'active', updated_at = ? WHERE tenant_id = ? AND order_id = ? AND state = 'pending_manual'"
    ).bind(nowIso, tenantId, orderId),
    c.env.DB.prepare(
      `INSERT INTO audit_events (id, tenant_id, actor_type, actor_id, action, target_type, target_id, safe_metadata, created_at)
       VALUES (?, ?, 'admin', ?, 'order.manual_released', 'order', ?, ?, ?)`
    ).bind(
      crypto.randomUUID(),
      tenantId,
      c.var.adminIdentity!,
      orderId,
      JSON.stringify({ releasedCount: pending.results.length }),
      nowIso
    ),
  ];

  let outboxId: string | null = null;
  if (order.email) {
    const maxGenRow = await c.env.DB.prepare(
      "SELECT COALESCE(MAX(generation), 0) AS max_gen FROM email_outbox WHERE tenant_id = ? AND order_id = ?"
    )
      .bind(tenantId, orderId)
      .first<{ max_gen: number }>();
    const nextGen = (maxGenRow?.max_gen ?? 0) + 1;
    const rawPortalToken = randomToken(32);
    const tokenHash = await sha256Hex(rawPortalToken);
    const encKey = c.env.TOKEN_ENCRYPTION_KEY ?? "dev-insecure-key-replace-in-prod";
    const encryptedPayload = await encryptText(encKey, JSON.stringify({ portalToken: rawPortalToken }));
    outboxId = crypto.randomUUID();

    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO portal_tokens (id, tenant_id, order_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(crypto.randomUUID(), tenantId, orderId, tokenHash, latestExpiry, nowIso),
      c.env.DB.prepare(
        `INSERT INTO email_outbox (id, tenant_id, order_id, kind, generation, state, attempts, encrypted_payload, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, ?, 'delivery', ?, 'pending', 0, ?, ?, ?, ?)`
      ).bind(outboxId, tenantId, orderId, nextGen, encryptedPayload, nowIso, nowIso, nowIso)
    );
  }

  await c.env.DB.batch(stmts);

  if (outboxId) {
    await c.env.EVENT_QUEUE.send({ type: "send_email", outboxId, tenantId }).catch(() => {});
  }

  return c.json({ ok: true, releasedCount: pending.results.length, outboxId });
});

adminRoutes.post("/entitlements/:id/extend", async (c) => {
  const tenantId = c.var.tenantId!;
  const entitlementId = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = ExtendEntitlementSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Invalid expiry or reason", correlationId: c.var.correlationId } },
      400
    );
  }

  const nowIso = new Date().toISOString();
  const res = await c.env.DB.prepare(
    `UPDATE entitlements SET expires_at = ?, state = 'active', updated_at = ?
     WHERE tenant_id = ? AND id = ?`
  )
    .bind(parsed.data.expiresAt, nowIso, tenantId, entitlementId)
    .run();

  if ((res.meta?.changes ?? 0) === 0) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Entitlement not found", correlationId: c.var.correlationId } },
      404
    );
  }

  await c.env.DB.prepare(
    `INSERT INTO audit_events (id, tenant_id, actor_type, actor_id, action, target_type, target_id, safe_metadata, created_at)
     VALUES (?, ?, 'admin', ?, 'entitlement.extended', 'entitlement', ?, ?, ?)`
  )
    .bind(
      crypto.randomUUID(),
      tenantId,
      c.var.adminIdentity!,
      entitlementId,
      JSON.stringify({ expiresAt: parsed.data.expiresAt, reason: parsed.data.reason }),
      nowIso
    )
    .run();

  return c.json({ ok: true });
});

adminRoutes.post("/entitlements/:id/reset", async (c) => {
  const tenantId = c.var.tenantId!;
  const entitlementId = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = ResetEntitlementSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Reason is required", correlationId: c.var.correlationId } },
      400
    );
  }

  const existing = await c.env.DB.prepare(
    "SELECT id FROM entitlements WHERE tenant_id = ? AND id = ?"
  )
    .bind(tenantId, entitlementId)
    .first<{ id: string }>();

  if (!existing) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Entitlement not found", correlationId: c.var.correlationId } },
      404
    );
  }

  const nowIso = new Date().toISOString();
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      "DELETE FROM download_sessions WHERE tenant_id = ? AND entitlement_id = ?"
    ).bind(tenantId, entitlementId),
    c.env.DB.prepare(
      `INSERT INTO audit_events (id, tenant_id, actor_type, actor_id, action, target_type, target_id, safe_metadata, created_at)
       VALUES (?, ?, 'admin', ?, 'entitlement.quota_reset', 'entitlement', ?, ?, ?)`
    ).bind(
      crypto.randomUUID(),
      tenantId,
      c.var.adminIdentity!,
      entitlementId,
      JSON.stringify({ reason: parsed.data.reason }),
      nowIso
    ),
  ];

  if (parsed.data.maxDownloadSessionsPerAsset) {
    stmts.push(
      c.env.DB.prepare(
        "UPDATE entitlement_assets SET max_sessions_override = ? WHERE tenant_id = ? AND entitlement_id = ?"
      ).bind(parsed.data.maxDownloadSessionsPerAsset, tenantId, entitlementId)
    );
  }

  await c.env.DB.batch(stmts);
  return c.json({ ok: true });
});

adminRoutes.post("/entitlements/:id/revoke", async (c) => {
  const tenantId = c.var.tenantId!;
  const entitlementId = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = RevokeEntitlementSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Reason is required", correlationId: c.var.correlationId } },
      400
    );
  }

  const nowIso = new Date().toISOString();
  const res = await c.env.DB.prepare(
    `UPDATE entitlements SET state = 'revoked', revoked_reason = ?, updated_at = ?
     WHERE tenant_id = ? AND id = ?`
  )
    .bind(parsed.data.reason, nowIso, tenantId, entitlementId)
    .run();

  if ((res.meta?.changes ?? 0) === 0) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Entitlement not found", correlationId: c.var.correlationId } },
      404
    );
  }

  await c.env.DB.batch([
    c.env.DB.prepare(
      "UPDATE download_sessions SET state = 'revoked' WHERE tenant_id = ? AND entitlement_id = ? AND state = 'active'"
    ).bind(tenantId, entitlementId),
    c.env.DB.prepare(
      `INSERT INTO audit_events (id, tenant_id, actor_type, actor_id, action, target_type, target_id, safe_metadata, created_at)
       VALUES (?, ?, 'admin', ?, 'entitlement.revoked', 'entitlement', ?, ?, ?)`
    ).bind(
      crypto.randomUUID(),
      tenantId,
      c.var.adminIdentity!,
      entitlementId,
      JSON.stringify({ reason: parsed.data.reason }),
      nowIso
    ),
  ]);

  return c.json({ ok: true });
});

adminRoutes.post("/entitlements/:id/reactivate", async (c) => {
  const tenantId = c.var.tenantId!;
  const entitlementId = c.req.param("id");
  const nowIso = new Date().toISOString();

  const res = await c.env.DB.prepare(
    `UPDATE entitlements SET state = 'active', revoked_reason = NULL, updated_at = ?
     WHERE tenant_id = ? AND id = ? AND state = 'revoked'`
  )
    .bind(nowIso, tenantId, entitlementId)
    .run();

  if ((res.meta?.changes ?? 0) === 0) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Revoked entitlement not found", correlationId: c.var.correlationId } },
      404
    );
  }

  await c.env.DB.prepare(
    `INSERT INTO audit_events (id, tenant_id, actor_type, actor_id, action, target_type, target_id, safe_metadata, created_at)
     VALUES (?, ?, 'admin', ?, 'entitlement.reactivated', 'entitlement', ?, '{}', ?)`
  )
    .bind(crypto.randomUUID(), tenantId, c.var.adminIdentity!, entitlementId, nowIso)
    .run();

  return c.json({ ok: true });
});

adminRoutes.get("/products", async (c) => {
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

adminRoutes.post("/products", async (c) => {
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

adminRoutes.get("/assets", async (c) => {
  const tenantId = c.var.tenantId!;
  const rows = await c.env.DB.prepare(
    "SELECT * FROM assets WHERE tenant_id = ? ORDER BY created_at DESC"
  )
    .bind(tenantId)
    .all();
  return c.json({ assets: rows.results });
});

adminRoutes.post("/assets/external", async (c) => {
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

adminRoutes.post("/assets/:id/replace", async (c) => {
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

adminRoutes.get("/settings/email-template", async (c) => {
  const tenantId = c.var.tenantId!;
  const row = await c.env.DB.prepare("SELECT email_template_json FROM tenants WHERE id = ?")
    .bind(tenantId)
    .first<{ email_template_json: string | null }>();

  let template = {
    subject: "Your {{shop_name}} digital download ({{order_number}})",
    heading: "Your digital files are ready",
    bodyText:
      "Thank you for order {{order_number}}. Use the secure download portal below to verify your email and access your files.",
    buttonText: "Open Download Portal",
  };

  if (row?.email_template_json) {
    try {
      const parsed = EmailTemplateSchema.safeParse(JSON.parse(row.email_template_json));
      if (parsed.success) template = parsed.data;
    } catch {
      // keep default
    }
  }

  return c.json({ template });
});

adminRoutes.put("/settings/email-template", async (c) => {
  const tenantId = c.var.tenantId!;
  const body = await c.req.json().catch(() => null);
  const parsed = EmailTemplateSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Invalid email template", correlationId: c.var.correlationId } },
      400
    );
  }

  const nowIso = new Date().toISOString();
  await c.env.DB.prepare(
    "UPDATE tenants SET email_template_json = ?, updated_at = ? WHERE id = ?"
  )
    .bind(JSON.stringify(parsed.data), nowIso, tenantId)
    .run();

  return c.json({ ok: true, template: parsed.data });
});

adminRoutes.get("/settings/policy", async (c) => {
  const tenantId = c.var.tenantId!;
  const row = await c.env.DB.prepare("SELECT policy_json FROM tenants WHERE id = ?")
    .bind(tenantId)
    .first<{ policy_json: string }>();

  const policy = TenantPolicySchema.parse(
    row?.policy_json ? JSON.parse(row.policy_json) : {}
  );
  return c.json({ policy });
});

adminRoutes.put("/settings/policy", async (c) => {
  const tenantId = c.var.tenantId!;
  const body = await c.req.json().catch(() => null);
  const parsed = TenantPolicySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Invalid policy settings", correlationId: c.var.correlationId } },
      400
    );
  }

  const nowIso = new Date().toISOString();
  await c.env.DB.prepare("UPDATE tenants SET policy_json = ?, updated_at = ? WHERE id = ?")
    .bind(JSON.stringify(parsed.data), nowIso, tenantId)
    .run();

  return c.json({ ok: true, policy: parsed.data });
});

adminRoutes.get("/inbox", async (c) => {
  const tenantId = c.var.tenantId!;
  const rows = await c.env.DB.prepare(
    `SELECT id, topic, event_key, state, attempts, last_error, received_at, processed_at
     FROM webhook_inbox
     WHERE tenant_id = ?
     ORDER BY received_at DESC LIMIT 50`
  )
    .bind(tenantId)
    .all();
  return c.json({ inbox: rows.results });
});

adminRoutes.post("/inbox/:id/retry", async (c) => {
  const tenantId = c.var.tenantId!;
  const inboxId = c.req.param("id");
  const res = await c.env.DB.prepare(
    `UPDATE webhook_inbox SET state = 'pending', lease_until = NULL, last_error = NULL
     WHERE tenant_id = ? AND id = ? AND state IN ('failed', 'dlq')`
  )
    .bind(tenantId, inboxId)
    .run();

  if ((res.meta?.changes ?? 0) === 0) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Failed or DLQ inbox event not found", correlationId: c.var.correlationId } },
      404
    );
  }

  await c.env.EVENT_QUEUE.send({ type: "process_inbox", inboxId, tenantId }).catch(() => {});
  return c.json({ ok: true });
});

adminRoutes.post("/uploads/init", async (c) => {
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

adminRoutes.post("/uploads/:id/parts", async (c) => {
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

adminRoutes.post("/uploads/:id/complete", async (c) => {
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

adminRoutes.post("/uploads/:id/abort", async (c) => {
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
