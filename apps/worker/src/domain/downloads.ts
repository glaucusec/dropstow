import { ErrorCode, type ErrorCodeType } from "@dropstow/contracts";
import { createPresignedR2GetUrl } from "../integrations/r2.js";
import type { Env } from "../types.js";
import { parseTenantPolicy, resolveMaxSessions } from "./orders.js";

export interface DownloadAuthorizationResult {
  ok: true;
  sessionId: string;
  signedUrl: string;
  expiresAt: string;
  attemptNumber: number;
  remainingSessions: number | null;
}

export interface DownloadAuthorizationError {
  ok: false;
  status: number;
  code: ErrorCodeType;
  message: string;
}

export async function authorizeDownloadSession(
  db: D1Database,
  env: Env,
  params: {
    tenantId: string;
    orderId: string;
    assetId: string;
    idempotencyKey: string;
  }
): Promise<DownloadAuthorizationResult | DownloadAuthorizationError> {
  const now = new Date();
  const nowIso = now.toISOString();

  // Resolve asset through entitlement belonging to this tenant and order
  const grant = await db
    .prepare(
      `SELECT
         e.id AS entitlement_id,
         e.state AS entitlement_state,
         e.expires_at AS entitlement_expires_at,
         e.policy_snapshot AS policy_snapshot,
         ea.max_sessions_override AS max_sessions_override,
         a.kind AS asset_kind,
         a.object_key AS object_key,
         a.external_url AS external_url,
         a.display_name AS display_name,
         a.state AS asset_state
       FROM entitlements e
       JOIN entitlement_assets ea ON ea.entitlement_id = e.id AND ea.tenant_id = e.tenant_id
       JOIN assets a ON a.id = ea.asset_id AND a.tenant_id = e.tenant_id
       WHERE e.tenant_id = ? AND e.order_id = ? AND ea.asset_id = ?
       LIMIT 1`
    )
    .bind(params.tenantId, params.orderId, params.assetId)
    .first<{
      entitlement_id: string;
      entitlement_state: string;
      entitlement_expires_at: string;
      policy_snapshot: string;
      max_sessions_override: number | null;
      asset_kind: string;
      object_key: string | null;
      external_url: string | null;
      display_name: string;
      asset_state: string;
    }>();

  if (!grant) {
    return { ok: false, status: 404, code: ErrorCode.NOT_FOUND, message: "Asset not found for this order" };
  }
  if (grant.entitlement_state !== "active") {
    return {
      ok: false,
      status: 403,
      code: ErrorCode.ENTITLEMENT_REVOKED,
      message: "Download access has been revoked or suspended",
    };
  }
  if (grant.entitlement_expires_at <= nowIso) {
    return {
      ok: false,
      status: 403,
      code: ErrorCode.ENTITLEMENT_EXPIRED,
      message: "Download access has expired",
    };
  }
  if (grant.asset_state !== "ready") {
    return {
      ok: false,
      status: 409,
      code: ErrorCode.CONFLICT,
      message: "Asset is not currently available",
    };
  }

  const policy = parseTenantPolicy(grant.policy_snapshot);
  const maxSessions = resolveMaxSessions(grant.max_sessions_override, policy.maxDownloadSessionsPerAsset);

  async function resolveUrl(ttlSeconds: number): Promise<string> {
    if (grant!.asset_kind === "external_url" && grant!.external_url) {
      return grant!.external_url;
    }
    if (!grant!.object_key) {
      throw new Error("Asset missing object_key");
    }
    return createPresignedR2GetUrl(env, {
      objectKey: grant!.object_key,
      downloadFilename: grant!.display_name,
      ttlSeconds,
    });
  }

  // 1. Check idempotency key first
  const existingSession = await db
    .prepare(
      `SELECT id, attempt_number, expires_at, state
       FROM download_sessions
       WHERE tenant_id = ? AND entitlement_id = ? AND asset_id = ? AND request_key = ?`
    )
    .bind(params.tenantId, grant.entitlement_id, params.assetId, params.idempotencyKey)
    .first<{ id: string; attempt_number: number; expires_at: string; state: string }>();

  if (existingSession) {
    if (existingSession.state !== "active" || existingSession.expires_at <= nowIso) {
      return {
        ok: false,
        status: 403,
        code: ErrorCode.ENTITLEMENT_EXPIRED,
        message: "This download session has expired or been revoked",
      };
    }

    const usedCountRow = await db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM download_sessions WHERE tenant_id = ? AND entitlement_id = ? AND asset_id = ?"
      )
      .bind(params.tenantId, grant.entitlement_id, params.assetId)
      .first<{ cnt: number }>();

    const remainingMs = Math.min(
      policy.signedUrlTtlSeconds * 1000,
      new Date(existingSession.expires_at).getTime() - now.getTime(),
      new Date(grant.entitlement_expires_at).getTime() - now.getTime()
    );
    const signedUrl = await resolveUrl(Math.max(60, Math.floor(remainingMs / 1000)));

    return {
      ok: true,
      sessionId: existingSession.id,
      signedUrl,
      expiresAt: existingSession.expires_at,
      attemptNumber: existingSession.attempt_number,
      remainingSessions:
        maxSessions === null ? null : Math.max(0, maxSessions - (usedCountRow?.cnt ?? 0)),
    };
  }

  // 2. Atomic conditional INSERT enforcing quota under concurrency
  const sessionId = crypto.randomUUID();
  const sessionWindowMs = policy.downloadSessionWindowHours * 3600 * 1000;
  const sessionExpiresAt = new Date(
    Math.min(now.getTime() + sessionWindowMs, new Date(grant.entitlement_expires_at).getTime())
  ).toISOString();

  const insertResult =
    maxSessions === null
      ? await db
          .prepare(
            `INSERT INTO download_sessions (id, tenant_id, entitlement_id, asset_id, attempt_number, request_key, state, created_at, expires_at)
             SELECT
               ?, ?, ?, ?,
               (SELECT COUNT(*) + 1 FROM download_sessions WHERE tenant_id = ? AND entitlement_id = ? AND asset_id = ?),
               ?, 'active', ?, ?`
          )
          .bind(
            sessionId,
            params.tenantId,
            grant.entitlement_id,
            params.assetId,
            params.tenantId,
            grant.entitlement_id,
            params.assetId,
            params.idempotencyKey,
            nowIso,
            sessionExpiresAt
          )
          .run()
      : await db
          .prepare(
            `INSERT INTO download_sessions (id, tenant_id, entitlement_id, asset_id, attempt_number, request_key, state, created_at, expires_at)
             SELECT
               ?, ?, ?, ?,
               (SELECT COUNT(*) + 1 FROM download_sessions WHERE tenant_id = ? AND entitlement_id = ? AND asset_id = ?),
               ?, 'active', ?, ?
             WHERE (SELECT COUNT(*) FROM download_sessions WHERE tenant_id = ? AND entitlement_id = ? AND asset_id = ?) < ?`
          )
          .bind(
            sessionId,
            params.tenantId,
            grant.entitlement_id,
            params.assetId,
            params.tenantId,
            grant.entitlement_id,
            params.assetId,
            params.idempotencyKey,
            nowIso,
            sessionExpiresAt,
            params.tenantId,
            grant.entitlement_id,
            params.assetId,
            maxSessions
          )
          .run();

  if ((insertResult.meta?.changes ?? 0) === 0) {
    return {
      ok: false,
      status: 409,
      code: ErrorCode.QUOTA_EXHAUSTED,
      message: "Download session limit reached for this item. Contact support if you need a reset.",
    };
  }

  const created = await db
    .prepare("SELECT attempt_number FROM download_sessions WHERE id = ?")
    .bind(sessionId)
    .first<{ attempt_number: number }>();

  const attemptNumber = created?.attempt_number ?? 1;
  const ttlSeconds = Math.min(
    policy.signedUrlTtlSeconds,
    Math.max(60, Math.floor((new Date(sessionExpiresAt).getTime() - now.getTime()) / 1000))
  );

  const signedUrl = await resolveUrl(ttlSeconds);

  await db
    .prepare(
      `INSERT INTO audit_events (id, tenant_id, actor_type, actor_id, action, target_type, target_id, safe_metadata, created_at)
       VALUES (?, ?, 'customer', ?, 'download.authorization_issued', 'download_session', ?, ?, ?)`
    )
    .bind(
      crypto.randomUUID(),
      params.tenantId,
      params.orderId,
      sessionId,
      JSON.stringify({ assetId: params.assetId, attemptNumber }),
      nowIso
    )
    .run();

  return {
    ok: true,
    sessionId,
    signedUrl,
    expiresAt: sessionExpiresAt,
    attemptNumber,
    remainingSessions: maxSessions === null ? null : Math.max(0, maxSessions - attemptNumber),
  };
}

export async function renewDownloadSession(
  db: D1Database,
  env: Env,
  params: {
    tenantId: string;
    orderId: string;
    sessionId: string;
  }
): Promise<DownloadAuthorizationResult | DownloadAuthorizationError> {
  const now = new Date();
  const nowIso = now.toISOString();

  const row = await db
    .prepare(
      `SELECT
         ds.id AS session_id,
         ds.state AS session_state,
         ds.expires_at AS session_expires_at,
         ds.attempt_number AS attempt_number,
         ds.asset_id AS asset_id,
         ds.entitlement_id AS entitlement_id,
         e.state AS entitlement_state,
         e.expires_at AS entitlement_expires_at,
         e.policy_snapshot AS policy_snapshot,
         ea.max_sessions_override AS max_sessions_override,
         a.kind AS asset_kind,
         a.object_key AS object_key,
         a.external_url AS external_url,
         a.display_name AS display_name,
         a.state AS asset_state
       FROM download_sessions ds
       JOIN entitlements e ON e.id = ds.entitlement_id AND e.tenant_id = ds.tenant_id
       JOIN entitlement_assets ea ON ea.entitlement_id = e.id AND ea.asset_id = ds.asset_id AND ea.tenant_id = ds.tenant_id
       JOIN assets a ON a.id = ds.asset_id AND a.tenant_id = ds.tenant_id
       WHERE ds.tenant_id = ? AND ds.id = ? AND e.order_id = ?`
    )
    .bind(params.tenantId, params.sessionId, params.orderId)
    .first<{
      session_id: string;
      session_state: string;
      session_expires_at: string;
      attempt_number: number;
      asset_id: string;
      entitlement_id: string;
      entitlement_state: string;
      entitlement_expires_at: string;
      policy_snapshot: string;
      max_sessions_override: number | null;
      asset_kind: string;
      object_key: string | null;
      external_url: string | null;
      display_name: string;
      asset_state: string;
    }>();

  if (!row) {
    return { ok: false, status: 404, code: ErrorCode.NOT_FOUND, message: "Download session not found" };
  }
  if (row.entitlement_state !== "active" || row.session_state !== "active") {
    return { ok: false, status: 403, code: ErrorCode.ENTITLEMENT_REVOKED, message: "Download session is revoked" };
  }
  if (row.entitlement_expires_at <= nowIso || row.session_expires_at <= nowIso) {
    return { ok: false, status: 403, code: ErrorCode.ENTITLEMENT_EXPIRED, message: "Download session has expired" };
  }
  if (row.asset_state !== "ready") {
    return { ok: false, status: 409, code: ErrorCode.CONFLICT, message: "Asset is unavailable" };
  }

  const policy = parseTenantPolicy(row.policy_snapshot);
  const maxSessions = resolveMaxSessions(row.max_sessions_override, policy.maxDownloadSessionsPerAsset);

  const ttlSeconds = Math.min(
    policy.signedUrlTtlSeconds,
    Math.max(
      60,
      Math.floor(
        (Math.min(new Date(row.session_expires_at).getTime(), new Date(row.entitlement_expires_at).getTime()) -
          now.getTime()) /
          1000
      )
    )
  );

  const signedUrl =
    row.asset_kind === "external_url" && row.external_url
      ? row.external_url
      : await createPresignedR2GetUrl(env, {
          objectKey: row.object_key ?? "",
          downloadFilename: row.display_name,
          ttlSeconds,
        });

  const usedCountRow = await db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM download_sessions WHERE tenant_id = ? AND entitlement_id = ? AND asset_id = ?"
    )
    .bind(params.tenantId, row.entitlement_id, row.asset_id)
    .first<{ cnt: number }>();

  await db.batch([
    db
      .prepare("UPDATE download_sessions SET last_renewed_at = ? WHERE id = ?")
      .bind(nowIso, row.session_id),
    db
      .prepare(
        `INSERT INTO audit_events (id, tenant_id, actor_type, actor_id, action, target_type, target_id, safe_metadata, created_at)
         VALUES (?, ?, 'customer', ?, 'download.url_refreshed', 'download_session', ?, ?, ?)`
      )
      .bind(
        crypto.randomUUID(),
        params.tenantId,
        params.orderId,
        row.session_id,
        JSON.stringify({ assetId: row.asset_id, attemptNumber: row.attempt_number }),
        nowIso
      ),
  ]);

  return {
    ok: true,
    sessionId: row.session_id,
    signedUrl,
    expiresAt: row.session_expires_at,
    attemptNumber: row.attempt_number,
    remainingSessions:
      maxSessions === null ? null : Math.max(0, maxSessions - (usedCountRow?.cnt ?? row.attempt_number)),
  };
}
