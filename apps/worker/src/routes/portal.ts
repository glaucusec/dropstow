import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import {
  CreateDownloadSessionSchema,
  ErrorCode,
  OtpRequestSchema,
  OtpVerifySchema,
} from "@revsoliq/contracts";
import { renderOtpEmail } from "@revsoliq/email";
import { authorizeDownloadSession, renewDownloadSession } from "../domain/downloads.js";
import { parseTenantPolicy, resolveMaxSessions } from "../domain/orders.js";
import { sendResendEmail } from "../integrations/resend.js";
import {
  constantTimeEqualHex,
  generateOtpCode,
  hmacOtp,
  randomToken,
  sha256Hex,
} from "../security/crypto.js";
import type { AppVariables, Env } from "../types.js";

export const portalRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

const SESSION_COOKIE_NAME = "revsoliq_session";

function setNoStoreHeaders(c: { header: (k: string, v: string) => void }) {
  c.header("Cache-Control", "no-store, no-cache, must-revalidate, private");
  c.header("Referrer-Policy", "no-referrer");
}

function maskEmail(email: string | null): string {
  if (!email) return "***";
  const [local, domain] = email.split("@");
  if (!local || !domain) return "***";
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
}

async function checkRateLimit(db: D1Database, key: string, maxRequests: number, windowSeconds: number): Promise<boolean> {
  const now = new Date();
  const nowIso = now.toISOString();
  const windowExpiresAt = new Date(now.getTime() + windowSeconds * 1000).toISOString();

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
  return (row?.count ?? 0) <= maxRequests;
}

/**
 * Safe landing endpoint: validates portal locator token without side effects
 * (no OTP sent, no download count consumed).
 */
portalRoutes.get("/landing", async (c) => {
  setNoStoreHeaders(c);
  const token = c.req.query("token");
  if (!token || token.length < 16) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Invalid access link", correlationId: c.var.correlationId } },
      400
    );
  }

  const tokenHash = await sha256Hex(token);
  const nowIso = new Date().toISOString();

  const row = await c.env.DB.prepare(
    `SELECT
       pt.tenant_id, pt.order_id, pt.expires_at, pt.revoked_at,
       o.display_number, o.email, o.payment_state,
       t.name AS brand_name, t.support_email
     FROM portal_tokens pt
     JOIN orders o ON o.id = pt.order_id AND o.tenant_id = pt.tenant_id
     JOIN tenants t ON t.id = pt.tenant_id
     WHERE pt.token_hash = ?`
  )
    .bind(tokenHash)
    .first<{
      tenant_id: string;
      order_id: string;
      expires_at: string;
      revoked_at: string | null;
      display_number: string;
      email: string | null;
      payment_state: string;
      brand_name: string;
      support_email: string;
    }>();

  if (!row || row.revoked_at || row.expires_at <= nowIso) {
    return c.json(
      {
        error: {
          code: ErrorCode.NOT_FOUND,
          message: "This download link is invalid or has expired.",
          correlationId: c.var.correlationId,
        },
      },
      404
    );
  }

  // Check if user already has an active verified session cookie for this order
  let hasActiveSession = false;
  const rawSessionCookie = getCookie(c, SESSION_COOKIE_NAME);
  if (rawSessionCookie) {
    const sessHash = await sha256Hex(rawSessionCookie);
    const sess = await c.env.DB.prepare(
      `SELECT id FROM customer_sessions
       WHERE token_hash = ? AND tenant_id = ? AND order_id = ? AND revoked_at IS NULL AND expires_at > ?`
    )
      .bind(sessHash, row.tenant_id, row.order_id, nowIso)
      .first<{ id: string }>();
    hasActiveSession = Boolean(sess);
  }

  return c.json({
    brandName: row.brand_name,
    orderNumber: row.display_number,
    maskedEmail: maskEmail(row.email),
    supportEmail: row.support_email,
    expiresAt: row.expires_at,
    paymentState: row.payment_state,
    hasActiveSession,
  });
});

portalRoutes.post("/otp/request", async (c) => {
  setNoStoreHeaders(c);
  const body = await c.req.json().catch(() => null);
  const parsed = OtpRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Invalid request", correlationId: c.var.correlationId } },
      400
    );
  }

  const clientIp = c.req.header("cf-connecting-ip") ?? "local";
  const ipAllowed = await checkRateLimit(c.env.DB, `otp_ip:${clientIp}`, 15, 600);
  if (!ipAllowed) {
    return c.json(
      { error: { code: ErrorCode.RATE_LIMITED, message: "Too many requests. Please try again later.", correlationId: c.var.correlationId } },
      429
    );
  }

  const tokenHash = await sha256Hex(parsed.data.locator);
  const now = new Date();
  const nowIso = now.toISOString();

  const row = await c.env.DB.prepare(
    `SELECT
       pt.tenant_id, pt.order_id, pt.expires_at, pt.revoked_at,
       o.display_number, o.email,
       t.name AS brand_name, t.sender_email, t.support_email, t.policy_json
     FROM portal_tokens pt
     JOIN orders o ON o.id = pt.order_id AND o.tenant_id = pt.tenant_id
     JOIN tenants t ON t.id = pt.tenant_id
     WHERE pt.token_hash = ?`
  )
    .bind(tokenHash)
    .first<{
      tenant_id: string;
      order_id: string;
      expires_at: string;
      revoked_at: string | null;
      display_number: string;
      email: string | null;
      brand_name: string;
      sender_email: string;
      support_email: string;
      policy_json: string;
    }>();

  // Generic response to prevent token enumeration
  if (!row || row.revoked_at || row.expires_at <= nowIso || !row.email) {
    return c.json({ ok: true, message: "If the link is valid, a verification code has been sent." }, 200);
  }

  const policy = parseTenantPolicy(row.policy_json);

  // Check resend cooldown
  const latestChallenge = await c.env.DB.prepare(
    `SELECT cooldown_until FROM otp_challenges
     WHERE tenant_id = ? AND order_id = ?
     ORDER BY created_at DESC LIMIT 1`
  )
    .bind(row.tenant_id, row.order_id)
    .first<{ cooldown_until: string }>();

  if (latestChallenge && latestChallenge.cooldown_until > nowIso) {
    return c.json(
      {
        error: {
          code: ErrorCode.OTP_COOLDOWN,
          message: "Please wait before requesting another verification code.",
          correlationId: c.var.correlationId,
        },
      },
      429
    );
  }

  const code = generateOtpCode();
  const pepper = c.env.OTP_PEPPER ?? "dev-otp-pepper-replace-in-prod";
  const codeMac = await hmacOtp(pepper, row.order_id, code);
  const challengeId = crypto.randomUUID();
  const otpExpiresAt = new Date(now.getTime() + policy.otpTtlMinutes * 60 * 1000).toISOString();
  const cooldownUntil = new Date(now.getTime() + policy.otpResendCooldownSeconds * 1000).toISOString();

  await c.env.DB.prepare(
    `INSERT INTO otp_challenges (id, tenant_id, order_id, code_mac, expires_at, attempts, cooldown_until, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
  )
    .bind(challengeId, row.tenant_id, row.order_id, codeMac, otpExpiresAt, cooldownUntil, nowIso)
    .run();

  if (c.env.DELIVERY_ENABLED === "true" && c.env.RESEND_API_KEY) {
    const rendered = renderOtpEmail({
      brandName: row.brand_name,
      orderNumber: row.display_number,
      code,
      ttlMinutes: policy.otpTtlMinutes,
      supportEmail: row.support_email,
    });
    await sendResendEmail({
      apiKey: c.env.RESEND_API_KEY,
      from: row.sender_email,
      to: row.email,
      replyTo: row.support_email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      idempotencyKey: `otp:${challengeId}`,
    });
  } else if (c.env.ENVIRONMENT === "development") {
    console.log(`[DEV OTP] order=${row.display_number} code=${code}`);
  }

  return c.json({ ok: true, message: "If the link is valid, a verification code has been sent." }, 200);
});

portalRoutes.post("/otp/verify", async (c) => {
  setNoStoreHeaders(c);
  const body = await c.req.json().catch(() => null);
  const parsed = OtpVerifySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Invalid verification code format", correlationId: c.var.correlationId } },
      400
    );
  }

  const tokenHash = await sha256Hex(parsed.data.locator);
  const now = new Date();
  const nowIso = now.toISOString();

  const tokenRow = await c.env.DB.prepare(
    `SELECT pt.tenant_id, pt.order_id, pt.expires_at, pt.revoked_at, t.policy_json
     FROM portal_tokens pt
     JOIN tenants t ON t.id = pt.tenant_id
     WHERE pt.token_hash = ?`
  )
    .bind(tokenHash)
    .first<{
      tenant_id: string;
      order_id: string;
      expires_at: string;
      revoked_at: string | null;
      policy_json: string;
    }>();

  if (!tokenRow || tokenRow.revoked_at || tokenRow.expires_at <= nowIso) {
    return c.json(
      { error: { code: ErrorCode.OTP_INVALID, message: "Verification failed", correlationId: c.var.correlationId } },
      401
    );
  }

  const policy = parseTenantPolicy(tokenRow.policy_json);

  const challenge = await c.env.DB.prepare(
    `SELECT id, code_mac, expires_at, attempts, consumed_at
     FROM otp_challenges
     WHERE tenant_id = ? AND order_id = ?
     ORDER BY created_at DESC LIMIT 1`
  )
    .bind(tokenRow.tenant_id, tokenRow.order_id)
    .first<{
      id: string;
      code_mac: string;
      expires_at: string;
      attempts: number;
      consumed_at: string | null;
    }>();

  if (!challenge || challenge.consumed_at || challenge.expires_at <= nowIso) {
    return c.json(
      { error: { code: ErrorCode.OTP_EXPIRED, message: "Verification code expired. Request a new code.", correlationId: c.var.correlationId } },
      401
    );
  }

  // Atomically increment attempts before verifying
  const attemptUpdate = await c.env.DB.prepare(
    `UPDATE otp_challenges SET attempts = attempts + 1
     WHERE id = ? AND consumed_at IS NULL AND attempts < ?`
  )
    .bind(challenge.id, policy.otpMaxAttempts)
    .run();

  if ((attemptUpdate.meta?.changes ?? 0) === 0) {
    return c.json(
      { error: { code: ErrorCode.OTP_LOCKED, message: "Too many incorrect attempts. Request a new code.", correlationId: c.var.correlationId } },
      429
    );
  }

  const pepper = c.env.OTP_PEPPER ?? "dev-otp-pepper-replace-in-prod";
  const candidateMac = await hmacOtp(pepper, tokenRow.order_id, parsed.data.code);
  if (!constantTimeEqualHex(candidateMac, challenge.code_mac)) {
    return c.json(
      { error: { code: ErrorCode.OTP_INVALID, message: "Invalid verification code", correlationId: c.var.correlationId } },
      401
    );
  }

  // Atomically consume challenge
  const consumeRes = await c.env.DB.prepare(
    "UPDATE otp_challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL"
  )
    .bind(nowIso, challenge.id)
    .run();

  if ((consumeRes.meta?.changes ?? 0) === 0) {
    return c.json(
      { error: { code: ErrorCode.OTP_INVALID, message: "Verification code already used", correlationId: c.var.correlationId } },
      401
    );
  }

  const rawSessionToken = randomToken(32);
  const sessionHash = await sha256Hex(rawSessionToken);
  const sessionExpiresAt = new Date(
    Math.min(
      now.getTime() + policy.customerSessionTtlHours * 3600 * 1000,
      new Date(tokenRow.expires_at).getTime()
    )
  ).toISOString();

  await c.env.DB.prepare(
    `INSERT INTO customer_sessions (id, tenant_id, order_id, token_hash, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(crypto.randomUUID(), tokenRow.tenant_id, tokenRow.order_id, sessionHash, sessionExpiresAt, nowIso)
    .run();

  const isSecure = c.env.PUBLIC_BASE_URL.startsWith("https://");
  setCookie(c, SESSION_COOKIE_NAME, rawSessionToken, {
    httpOnly: true,
    secure: isSecure,
    sameSite: "Lax",
    path: "/",
    expires: new Date(sessionExpiresAt),
  });

  return c.json({ ok: true, expiresAt: sessionExpiresAt });
});

/**
 * Middleware for authenticated customer portal endpoints.
 */
async function requireCustomerSession(
  c: Context<{ Bindings: Env; Variables: AppVariables }>
): Promise<Response | null> {
  const rawToken = getCookie(c, SESSION_COOKIE_NAME);
  if (!rawToken) {
    return c.json(
      { error: { code: ErrorCode.UNAUTHORIZED, message: "Verification required", correlationId: c.var.correlationId } },
      401
    );
  }

  const tokenHash = await sha256Hex(rawToken);
  const nowIso = new Date().toISOString();
  const sess = await c.env.DB.prepare(
    `SELECT id, tenant_id, order_id FROM customer_sessions
     WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`
  )
    .bind(tokenHash, nowIso)
    .first<{ id: string; tenant_id: string; order_id: string }>();

  if (!sess) {
    return c.json(
      { error: { code: ErrorCode.UNAUTHORIZED, message: "Session expired or revoked", correlationId: c.var.correlationId } },
      401
    );
  }

  c.set("customerSession", {
    sessionId: sess.id,
    tenantId: sess.tenant_id,
    orderId: sess.order_id,
  });
  return null;
}

portalRoutes.get("/order", async (c) => {
  setNoStoreHeaders(c);
  const authErr = await requireCustomerSession(c);
  if (authErr) return authErr;

  const sess = c.var.customerSession!;
  const order = await c.env.DB.prepare(
    `SELECT o.id, o.display_number, o.payment_state, o.created_at, t.name AS brand_name, t.support_email
     FROM orders o
     JOIN tenants t ON t.id = o.tenant_id
     WHERE o.tenant_id = ? AND o.id = ?`
  )
    .bind(sess.tenantId, sess.orderId)
    .first<{
      id: string;
      display_number: string;
      payment_state: string;
      created_at: string;
      brand_name: string;
      support_email: string;
    }>();

  if (!order) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Order not found", correlationId: c.var.correlationId } },
      404
    );
  }

  const entitlementsRows = await c.env.DB.prepare(
    `SELECT
       e.id AS entitlement_id,
       e.state AS entitlement_state,
       e.expires_at AS expires_at,
       e.policy_snapshot AS policy_snapshot,
       ol.title AS line_title,
       a.id AS asset_id,
       a.kind AS asset_kind,
       a.display_name AS asset_name,
       a.version AS asset_version,
       a.bytes AS asset_bytes,
       ea.max_sessions_override AS max_sessions_override
     FROM entitlements e
     JOIN order_lines ol ON ol.id = e.line_id AND ol.tenant_id = e.tenant_id
     JOIN entitlement_assets ea ON ea.entitlement_id = e.id AND ea.tenant_id = e.tenant_id
     JOIN assets a ON a.id = ea.asset_id AND a.tenant_id = e.tenant_id
     WHERE e.tenant_id = ? AND e.order_id = ?
     ORDER BY ol.created_at ASC, a.display_name ASC`
  )
    .bind(sess.tenantId, sess.orderId)
    .all<{
      entitlement_id: string;
      entitlement_state: string;
      expires_at: string;
      policy_snapshot: string;
      line_title: string;
      asset_id: string;
      asset_kind: string;
      asset_name: string;
      asset_version: string;
      asset_bytes: number;
      max_sessions_override: number | null;
    }>();

  const sessionsRows = await c.env.DB.prepare(
    `SELECT id, entitlement_id, asset_id, attempt_number, state, expires_at, created_at
     FROM download_sessions
     WHERE tenant_id = ? AND entitlement_id IN (
       SELECT id FROM entitlements WHERE tenant_id = ? AND order_id = ?
     )
     ORDER BY attempt_number DESC`
  )
    .bind(sess.tenantId, sess.tenantId, sess.orderId)
    .all<{
      id: string;
      entitlement_id: string;
      asset_id: string;
      attempt_number: number;
      state: string;
      expires_at: string;
      created_at: string;
    }>();

  const nowIso = new Date().toISOString();
  const items = entitlementsRows.results.map((r) => {
    const policy = parseTenantPolicy(r.policy_snapshot);
    const maxSessions = resolveMaxSessions(r.max_sessions_override, policy.maxDownloadSessionsPerAsset);
    const assetSessions = sessionsRows.results.filter(
      (s) => s.entitlement_id === r.entitlement_id && s.asset_id === r.asset_id
    );
    const activeSession = assetSessions.find((s) => s.state === "active" && s.expires_at > nowIso) ?? null;
    return {
      entitlementId: r.entitlement_id,
      entitlementState: r.entitlement_state,
      expiresAt: r.expires_at,
      lineTitle: r.line_title,
      assetId: r.asset_id,
      assetKind: r.asset_kind,
      assetName: r.asset_name,
      assetVersion: r.asset_version,
      assetBytes: r.asset_bytes,
      usedSessions: assetSessions.length,
      maxSessions,
      remainingSessions: maxSessions === null ? null : Math.max(0, maxSessions - assetSessions.length),
      activeSession: activeSession
        ? {
            id: activeSession.id,
            expiresAt: activeSession.expires_at,
            attemptNumber: activeSession.attempt_number,
          }
        : null,
    };
  });

  return c.json({
    brandName: order.brand_name,
    orderNumber: order.display_number,
    paymentState: order.payment_state,
    supportEmail: order.support_email,
    items,
  });
});

portalRoutes.post("/assets/:assetId/download-sessions", async (c) => {
  setNoStoreHeaders(c);
  const authErr = await requireCustomerSession(c);
  if (authErr) return authErr;

  if (c.req.header("x-requested-with") !== "fetch") {
    return c.json(
      { error: { code: ErrorCode.FORBIDDEN, message: "Missing CSRF header", correlationId: c.var.correlationId } },
      403
    );
  }

  const body = await c.req.json().catch(() => null);
  const parsed = CreateDownloadSessionSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Invalid idempotencyKey", correlationId: c.var.correlationId } },
      400
    );
  }

  const sess = c.var.customerSession!;
  const result = await authorizeDownloadSession(c.env.DB, c.env, {
    tenantId: sess.tenantId,
    orderId: sess.orderId,
    assetId: c.req.param("assetId"),
    idempotencyKey: parsed.data.idempotencyKey,
  });

  if (!result.ok) {
    return c.json(
      { error: { code: result.code, message: result.message, correlationId: c.var.correlationId } },
      result.status as 403 | 404 | 409
    );
  }

  return c.json(result, 200);
});

portalRoutes.post("/download-sessions/:sessionId/renew", async (c) => {
  setNoStoreHeaders(c);
  const authErr = await requireCustomerSession(c);
  if (authErr) return authErr;

  if (c.req.header("x-requested-with") !== "fetch") {
    return c.json(
      { error: { code: ErrorCode.FORBIDDEN, message: "Missing CSRF header", correlationId: c.var.correlationId } },
      403
    );
  }

  const sess = c.var.customerSession!;
  const result = await renewDownloadSession(c.env.DB, c.env, {
    tenantId: sess.tenantId,
    orderId: sess.orderId,
    sessionId: c.req.param("sessionId"),
  });

  if (!result.ok) {
    return c.json(
      { error: { code: result.code, message: result.message, correlationId: c.var.correlationId } },
      result.status as 403 | 404 | 409
    );
  }

  return c.json(result, 200);
});

portalRoutes.post("/logout", async (c) => {
  setNoStoreHeaders(c);
  const rawToken = getCookie(c, SESSION_COOKIE_NAME);
  if (rawToken) {
    const tokenHash = await sha256Hex(rawToken);
    await c.env.DB.prepare("UPDATE customer_sessions SET revoked_at = ? WHERE token_hash = ?")
      .bind(new Date().toISOString(), tokenHash)
      .run();
  }
  deleteCookie(c, SESSION_COOKIE_NAME, { path: "/" });
  return c.json({ ok: true });
});
