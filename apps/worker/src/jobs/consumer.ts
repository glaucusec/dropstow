import {
  EmailTemplateSchema,
  type NormalizedCancel,
  type NormalizedPaidOrder,
  type NormalizedRefund,
  type QueueMessage,
} from "@revsoliq/contracts";
import { renderDeliveryEmail } from "@revsoliq/email";
import {
  processCancelEvent,
  processPaidOrderEvent,
  processRefundEvent,
  type TenantRow,
} from "../domain/orders.js";
import { sendResendEmail } from "../integrations/resend.js";
import { decryptText } from "../security/crypto.js";
import type { Env } from "../types.js";

const LEASE_MS = 60_000;
const MAX_ATTEMPTS = 5;

async function handleProcessInbox(env: Env, inboxId: string, tenantId: string): Promise<void> {
  const now = new Date();
  const nowIso = now.toISOString();
  const leaseUntil = new Date(now.getTime() + LEASE_MS).toISOString();

  // Atomically claim inbox row
  const claim = await env.DB.prepare(
    `UPDATE webhook_inbox
     SET state = 'processing', attempts = attempts + 1, lease_until = ?
     WHERE id = ? AND tenant_id = ? AND (state = 'pending' OR (state = 'processing' AND lease_until <= ?))`
  )
    .bind(leaseUntil, inboxId, tenantId, nowIso)
    .run();

  if ((claim.meta?.changes ?? 0) === 0) {
    return; // Already claimed or processed
  }

  const row = await env.DB.prepare(
    "SELECT id, topic, normalized_payload, attempts FROM webhook_inbox WHERE id = ? AND tenant_id = ?"
  )
    .bind(inboxId, tenantId)
    .first<{ id: string; topic: string; normalized_payload: string; attempts: number }>();

  const tenant = await env.DB.prepare("SELECT * FROM tenants WHERE id = ?")
    .bind(tenantId)
    .first<TenantRow>();

  if (!row || !tenant) return;

  try {
    const payload = JSON.parse(row.normalized_payload);

    if (row.topic === "orders/paid") {
      const { outboxId } = await processPaidOrderEvent(
        env.DB,
        env,
        tenant,
        payload as NormalizedPaidOrder
      );
      if (outboxId) {
        await env.EVENT_QUEUE.send({ type: "send_email", outboxId, tenantId }).catch(() => {});
      }
    } else if (row.topic === "refunds/create") {
      await processRefundEvent(env.DB, tenant, payload as NormalizedRefund);
    } else if (row.topic === "orders/cancelled") {
      await processCancelEvent(env.DB, tenant, payload as NormalizedCancel);
    } else if (row.topic === "app/uninstalled") {
      await env.DB.batch([
        env.DB.prepare("UPDATE tenants SET state = 'uninstalled', updated_at = ? WHERE id = ?").bind(
          nowIso,
          tenantId
        ),
        env.DB.prepare(
          "UPDATE shopify_app_installations SET uninstalled_at = ? WHERE tenant_id = ?"
        ).bind(nowIso, tenantId),
      ]);
    }

    await env.DB.prepare(
      "UPDATE webhook_inbox SET state = 'processed', lease_until = NULL, processed_at = ? WHERE id = ?"
    )
      .bind(new Date().toISOString(), row.id)
      .run();
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown processing error";
    const nextState = row.attempts >= MAX_ATTEMPTS ? "dlq" : "failed";
    await env.DB.prepare(
      "UPDATE webhook_inbox SET state = ?, lease_until = NULL, last_error = ? WHERE id = ?"
    )
      .bind(nextState, msg.slice(0, 500), row.id)
      .run();
    throw err;
  }
}

async function handleSendEmail(env: Env, outboxId: string, tenantId: string): Promise<void> {
  const now = new Date();
  const nowIso = now.toISOString();
  const leaseUntil = new Date(now.getTime() + LEASE_MS).toISOString();

  const claim = await env.DB.prepare(
    `UPDATE email_outbox
     SET state = 'sending', attempts = attempts + 1, lease_until = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ? AND (state = 'pending' OR (state = 'sending' AND lease_until <= ?))`
  )
    .bind(leaseUntil, nowIso, outboxId, tenantId, nowIso)
    .run();

  if ((claim.meta?.changes ?? 0) === 0) return;

  const outbox = await env.DB.prepare(
    `SELECT eo.id, eo.order_id, eo.attempts, eo.encrypted_payload,
            o.display_number, o.email, o.payment_state,
            t.name AS brand_name, t.sender_email, t.support_email, t.email_template_json
     FROM email_outbox eo
     JOIN orders o ON o.id = eo.order_id AND o.tenant_id = eo.tenant_id
     JOIN tenants t ON t.id = eo.tenant_id
     WHERE eo.id = ? AND eo.tenant_id = ?`
  )
    .bind(outboxId, tenantId)
    .first<{
      id: string;
      order_id: string;
      attempts: number;
      encrypted_payload: string | null;
      display_number: string;
      email: string | null;
      payment_state: string;
      brand_name: string;
      sender_email: string;
      support_email: string;
      email_template_json: string | null;
    }>();

  if (!outbox) return;

  if (!outbox.email || outbox.payment_state === "cancelled" || outbox.payment_state === "refunded") {
    await env.DB.prepare(
      "UPDATE email_outbox SET state = 'suppressed', encrypted_payload = NULL, lease_until = NULL, updated_at = ? WHERE id = ?"
    )
      .bind(nowIso, outbox.id)
      .run();
    return;
  }

  // Shadow mode guard: DELIVERY_ENABLED !== 'true' suppresses external send without erroring
  if (env.DELIVERY_ENABLED !== "true") {
    await env.DB.prepare(
      "UPDATE email_outbox SET state = 'suppressed', encrypted_payload = NULL, lease_until = NULL, last_error = 'shadow_mode_delivery_disabled', updated_at = ? WHERE id = ?"
    )
      .bind(nowIso, outbox.id)
      .run();
    return;
  }

  if (!env.RESEND_API_KEY || !outbox.encrypted_payload) {
    await env.DB.prepare(
      "UPDATE email_outbox SET state = 'failed', lease_until = NULL, last_error = 'Missing Resend key or payload', updated_at = ? WHERE id = ?"
    )
      .bind(nowIso, outbox.id)
      .run();
    return;
  }

  try {
    const encKey = env.TOKEN_ENCRYPTION_KEY ?? "dev-insecure-key-replace-in-prod";
    const decrypted = JSON.parse(await decryptText(encKey, outbox.encrypted_payload)) as {
      portalToken: string;
    };

    const entitlements = await env.DB.prepare(
      `SELECT e.expires_at, ol.title AS line_title, a.display_name AS asset_name
       FROM entitlements e
       JOIN order_lines ol ON ol.id = e.line_id AND ol.tenant_id = e.tenant_id
       JOIN entitlement_assets ea ON ea.entitlement_id = e.id AND ea.tenant_id = e.tenant_id
       JOIN assets a ON a.id = ea.asset_id AND a.tenant_id = e.tenant_id
       WHERE e.tenant_id = ? AND e.order_id = ? AND e.state = 'active'`
    )
      .bind(tenantId, outbox.order_id)
      .all<{ expires_at: string; line_title: string; asset_name: string }>();

    if (entitlements.results.length === 0) {
      await env.DB.prepare(
        "UPDATE email_outbox SET state = 'suppressed', encrypted_payload = NULL, lease_until = NULL, updated_at = ? WHERE id = ?"
      )
        .bind(nowIso, outbox.id)
        .run();
      return;
    }

    const itemMap = new Map<string, string[]>();
    let latestExpiry = entitlements.results[0]!.expires_at;
    for (const row of entitlements.results) {
      if (row.expires_at > latestExpiry) latestExpiry = row.expires_at;
      const list = itemMap.get(row.line_title) ?? [];
      list.push(row.asset_name);
      itemMap.set(row.line_title, list);
    }

    let customTemplate = null;
    if (outbox.email_template_json) {
      try {
        const parsedTpl = EmailTemplateSchema.safeParse(JSON.parse(outbox.email_template_json));
        if (parsedTpl.success) customTemplate = parsedTpl.data;
      } catch {
        // Fall back to default template
      }
    }

    const portalUrl = `${env.PUBLIC_BASE_URL}/access/${encodeURIComponent(decrypted.portalToken)}`;
    const rendered = renderDeliveryEmail({
      brandName: outbox.brand_name,
      orderNumber: outbox.display_number,
      portalUrl,
      expiresAtIso: latestExpiry,
      supportEmail: outbox.support_email,
      items: Array.from(itemMap.entries()).map(([title, assetNames]) => ({ title, assetNames })),
      customTemplate,
    });

    const result = await sendResendEmail({
      apiKey: env.RESEND_API_KEY,
      from: outbox.sender_email,
      to: outbox.email,
      replyTo: outbox.support_email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      idempotencyKey: `outbox:${outbox.id}`,
    });

    // Erase transient encrypted payload once send succeeds
    await env.DB.prepare(
      `UPDATE email_outbox
       SET state = 'sent', provider_id = ?, encrypted_payload = NULL, lease_until = NULL, updated_at = ?
       WHERE id = ?`
    )
      .bind(result.providerId, new Date().toISOString(), outbox.id)
      .run();
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Email send failed";
    const backoffSec = Math.min(3600, Math.pow(2, outbox.attempts) * 30);
    const nextAttemptAt = new Date(Date.now() + backoffSec * 1000).toISOString();
    const nextState = outbox.attempts >= MAX_ATTEMPTS ? "failed" : "pending";

    await env.DB.prepare(
      `UPDATE email_outbox
       SET state = ?, lease_until = NULL, next_attempt_at = ?, last_error = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(nextState, nextAttemptAt, msg.slice(0, 500), new Date().toISOString(), outbox.id)
      .run();
    throw err;
  }
}

export async function handleQueueBatch(
  batch: MessageBatch<QueueMessage>,
  env: Env
): Promise<void> {
  for (const msg of batch.messages) {
    try {
      if (msg.body.type === "process_inbox") {
        await handleProcessInbox(env, msg.body.inboxId, msg.body.tenantId);
      } else if (msg.body.type === "send_email") {
        await handleSendEmail(env, msg.body.outboxId, msg.body.tenantId);
      }
      msg.ack();
    } catch {
      msg.retry();
    }
  }
}
