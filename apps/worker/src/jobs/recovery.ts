import type { Env } from "../types.js";

/**
 * Scheduled recovery Worker (runs every 5 minutes via Cron):
 * 1. Re-enqueues pending or lease-expired webhook_inbox rows.
 * 2. Re-enqueues due email_outbox rows.
 * 3. Aborts expired multipart uploads and marks stale entitlements expired.
 */
export async function runScheduledRecovery(env: Env): Promise<void> {
  const nowIso = new Date().toISOString();

  // 1. Recover pending or lease-expired inbox rows
  const stuckInbox = await env.DB.prepare(
    `SELECT id, tenant_id FROM webhook_inbox
     WHERE (state = 'pending' OR (state = 'processing' AND lease_until <= ?))
     ORDER BY received_at ASC LIMIT 25`
  )
    .bind(nowIso)
    .all<{ id: string; tenant_id: string }>();

  for (const row of stuckInbox.results) {
    await env.EVENT_QUEUE.send({
      type: "process_inbox",
      inboxId: row.id,
      tenantId: row.tenant_id,
    }).catch(() => {});
  }

  // 2. Recover due outbox emails
  const dueOutbox = await env.DB.prepare(
    `SELECT id, tenant_id FROM email_outbox
     WHERE ((state = 'pending' AND next_attempt_at <= ?) OR (state = 'sending' AND lease_until <= ?))
     ORDER BY next_attempt_at ASC LIMIT 25`
  )
    .bind(nowIso, nowIso)
    .all<{ id: string; tenant_id: string }>();

  for (const row of dueOutbox.results) {
    await env.EVENT_QUEUE.send({
      type: "send_email",
      outboxId: row.id,
      tenantId: row.tenant_id,
    }).catch(() => {});
  }

  // 3. Abort expired multipart uploads
  const expiredUploads = await env.DB.prepare(
    `SELECT u.id, u.asset_id, u.r2_upload_id, a.object_key
     FROM uploads u
     JOIN assets a ON a.id = u.asset_id
     WHERE u.state = 'initiated' AND u.expires_at <= ?
     LIMIT 20`
  )
    .bind(nowIso)
    .all<{ id: string; asset_id: string; r2_upload_id: string; object_key: string }>();

  for (const u of expiredUploads.results) {
    try {
      await env.ASSETS.resumeMultipartUpload(u.object_key, u.r2_upload_id).abort();
    } catch {
      // Best-effort abort
    }
    await env.DB.batch([
      env.DB.prepare("UPDATE uploads SET state = 'expired', updated_at = ? WHERE id = ?").bind(
        nowIso,
        u.id
      ),
      env.DB.prepare("UPDATE assets SET state = 'archived' WHERE id = ? AND state = 'pending'").bind(
        u.asset_id
      ),
    ]);
  }

  // 4. Mark expired entitlements
  await env.DB.prepare(
    "UPDATE entitlements SET state = 'expired', updated_at = ? WHERE state = 'active' AND expires_at <= ?"
  )
    .bind(nowIso, nowIso)
    .run();
}
