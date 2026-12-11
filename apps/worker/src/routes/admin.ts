import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  AdminLoginSchema,
  EmailTemplateSchema,
  ErrorCode,
  ExtendEntitlementSchema,
  ResetEntitlementSchema,
  RevokeEntitlementSchema,
  TenantPolicySchema,
} from "@dropstow/contracts";
import {
  constantTimeSecretMatch,
  signAdminSessionToken,
  verifyAdminSessionToken,
  verifyCloudflareAccessJwt,
} from "../security/access.js";
import { encryptText, randomToken, sha256Hex } from "../security/crypto.js";
import type { AppVariables, Env } from "../types.js";

import { catalogRoutes } from "./catalog.js";

export const adminRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

const ADMIN_COOKIE_NAME = "dropstow_admin_session";

function isCloudflareAccessMode(env: Env): boolean {
  return Boolean(env.ACCESS_TEAM_DOMAIN?.trim() && env.ACCESS_AUDIENCE?.trim());
}

function getAdminSessionSecret(env: Env): string | null {
  const raw = env.ADMIN_SESSION_SECRET?.trim() || env.TOKEN_ENCRYPTION_KEY?.trim() || "";
  return raw.length > 0 ? raw : null;
}

async function checkAdminLoginRateLimit(db: D1Database, ip: string): Promise<boolean> {
  const now = new Date();
  const nowIso = now.toISOString();
  const windowExpiresAt = new Date(now.getTime() + 600 * 1000).toISOString();
  const key = `admin_login:${ip}`;

  await db
    .prepare(
      `INSERT INTO rate_limits (key, count, window_expires_at) VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN rate_limits.window_expires_at <= ? THEN 1 ELSE rate_limits.count + 1 END,
         window_expires_at = CASE WHEN rate_limits.window_expires_at <= ? THEN ? ELSE rate_limits.window_expires_at END`
    )
    .bind(key, windowExpiresAt, nowIso, nowIso, windowExpiresAt)
    .run();

  const row = await db.prepare("SELECT count FROM rate_limits WHERE key = ?").bind(key).first<{ count: number }>();
  return (row?.count ?? 0) <= 10;
}

adminRoutes.post("/login", async (c) => {
  if (c.req.header("x-requested-with") !== "fetch") {
    return c.json(
      { error: { code: ErrorCode.FORBIDDEN, message: "Missing CSRF header", correlationId: c.var.correlationId } },
      403
    );
  }

  if (isCloudflareAccessMode(c.env)) {
    return c.json(
      { error: { code: ErrorCode.FORBIDDEN, message: "Password login is disabled when Cloudflare Access is active", correlationId: c.var.correlationId } },
      403
    );
  }

  const clientIp = c.req.header("cf-connecting-ip") ?? "local";
  const allowed = await checkAdminLoginRateLimit(c.env.DB, clientIp);
  if (!allowed) {
    return c.json(
      { error: { code: ErrorCode.RATE_LIMITED, message: "Too many login attempts. Try again later.", correlationId: c.var.correlationId } },
      429
    );
  }

  const sessionSecret = getAdminSessionSecret(c.env);
  if (!c.env.ADMIN_EMAIL || !c.env.ADMIN_PASSWORD || !sessionSecret) {
    return c.json(
      { error: { code: ErrorCode.SERVICE_UNAVAILABLE, message: "Admin authentication is not configured", correlationId: c.var.correlationId } },
      503
    );
  }

  const body = await c.req.json().catch(() => null);
  const parsed = AdminLoginSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Valid email and password are required", correlationId: c.var.correlationId } },
      400
    );
  }

  const emailMatch = await constantTimeSecretMatch(
    parsed.data.email.trim().toLowerCase(),
    c.env.ADMIN_EMAIL.trim().toLowerCase()
  );
  const passwordMatch = await constantTimeSecretMatch(parsed.data.password, c.env.ADMIN_PASSWORD);

  if (!emailMatch || !passwordMatch) {
    return c.json(
      { error: { code: ErrorCode.UNAUTHORIZED, message: "Invalid email or password", correlationId: c.var.correlationId } },
      401
    );
  }

  const adminEmail = c.env.ADMIN_EMAIL.trim().toLowerCase();
  const ttlSeconds = 12 * 3600;
  const sessionId = crypto.randomUUID();
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAtIso = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

  await c.env.DB.prepare(
    "INSERT INTO admin_sessions (id, email, expires_at, created_at) VALUES (?, ?, ?, ?)"
  )
    .bind(sessionId, adminEmail, expiresAtIso, nowIso)
    .run();

  const token = await signAdminSessionToken(sessionSecret, adminEmail, sessionId, ttlSeconds);

  setCookie(c, ADMIN_COOKIE_NAME, token, {
    httpOnly: true,
    secure: c.env.PUBLIC_BASE_URL.startsWith("https://"),
    sameSite: "Lax",
    path: "/",
    maxAge: ttlSeconds,
  });

  return c.json({ ok: true, email: adminEmail });
});

adminRoutes.post("/logout", async (c) => {
  if (c.req.header("x-requested-with") !== "fetch") {
    return c.json(
      { error: { code: ErrorCode.FORBIDDEN, message: "Missing CSRF header", correlationId: c.var.correlationId } },
      403
    );
  }

  if (isCloudflareAccessMode(c.env)) {
    deleteCookie(c, ADMIN_COOKIE_NAME, { path: "/" });
    return c.json({
      ok: true,
      redirectUrl: `https://${c.env.ACCESS_TEAM_DOMAIN!.trim()}/cdn-cgi/access/logout`,
    });
  }

  const sessionSecret = getAdminSessionSecret(c.env);
  const sessionCookie = getCookie(c, ADMIN_COOKIE_NAME);
  const claims = await verifyAdminSessionToken(sessionSecret, sessionCookie);
  if (claims) {
    await c.env.DB.prepare(
      "UPDATE admin_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL"
    )
      .bind(new Date().toISOString(), claims.sessionId)
      .run();
  }

  deleteCookie(c, ADMIN_COOKIE_NAME, { path: "/" });
  return c.json({ ok: true });
});

// Mutually exclusive Admin Auth: Cloudflare Access (when configured) OR revocable Dropstow session cookie
adminRoutes.use("*", async (c, next) => {
  let verifiedEmail: string | undefined;

  if (isCloudflareAccessMode(c.env)) {
    const jwt =
      c.req.header("cf-access-jwt-assertion") ?? getCookie(c, "CF_Authorization");
    const accessClaims = await verifyCloudflareAccessJwt(jwt, c.env);
    verifiedEmail = accessClaims?.email;
  } else {
    const sessionSecret = getAdminSessionSecret(c.env);
    const sessionCookie = getCookie(c, ADMIN_COOKIE_NAME);
    const sessionClaims = await verifyAdminSessionToken(sessionSecret, sessionCookie);
    if (sessionClaims) {
      const nowIso = new Date().toISOString();
      const activeSession = await c.env.DB.prepare(
        "SELECT id FROM admin_sessions WHERE id = ? AND email = ? AND revoked_at IS NULL AND expires_at > ?"
      )
        .bind(sessionClaims.sessionId, sessionClaims.email, nowIso)
        .first<{ id: string }>();
      if (activeSession) {
        verifiedEmail = sessionClaims.email;
      }
    }
  }

  if (!verifiedEmail) {
    return c.json(
      { error: { code: ErrorCode.UNAUTHORIZED, message: "Authentication required", correlationId: c.var.correlationId } },
      401
    );
  }

  const requestedTenantId = c.req.header("x-tenant-id");
  const membership = requestedTenantId
    ? await c.env.DB.prepare(
        "SELECT tenant_id, role FROM memberships WHERE verified_identity = ? AND tenant_id = ?"
      )
        .bind(verifiedEmail, requestedTenantId)
        .first<{ tenant_id: string; role: "owner" | "operator" | "viewer" }>()
    : await c.env.DB.prepare(
        "SELECT tenant_id, role FROM memberships WHERE verified_identity = ? ORDER BY created_at ASC LIMIT 1"
      )
        .bind(verifiedEmail)
        .first<{ tenant_id: string; role: "owner" | "operator" | "viewer" }>();

  // If using single static ADMIN_EMAIL without an explicit membership row, grant owner on the first active tenant (unless x-tenant-id was explicitly requested)
  let resolvedMembership = membership;
  if (
    !resolvedMembership &&
    !requestedTenantId &&
    c.env.ADMIN_EMAIL &&
    verifiedEmail === c.env.ADMIN_EMAIL.trim().toLowerCase()
  ) {
    const defaultTenant = await c.env.DB.prepare(
      "SELECT id FROM tenants WHERE state = 'active' ORDER BY created_at ASC LIMIT 1"
    ).first<{ id: string }>();
    if (defaultTenant) {
      resolvedMembership = { tenant_id: defaultTenant.id, role: "owner" };
    }
  }

  if (!resolvedMembership) {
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
    if (resolvedMembership.role === "viewer") {
      return c.json(
        { error: { code: ErrorCode.FORBIDDEN, message: "Operator role required", correlationId: c.var.correlationId } },
        403
      );
    }
  }

  c.set("adminIdentity", verifiedEmail);
  c.set("tenantId", resolvedMembership.tenant_id);
  c.set("tenantRole", resolvedMembership.role);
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

adminRoutes.route("/", catalogRoutes);
