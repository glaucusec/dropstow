import { Hono } from "hono";
import { ErrorCode } from "@revsoliq/contracts";
import {
  normalizeCancelPayload,
  normalizePaidOrderPayload,
  normalizeRefundPayload,
  parseShopifyJsonLossless,
} from "../integrations/shopify.js";
import { verifyResendWebhookSignature } from "../integrations/resend.js";
import { sha256Hex, verifyShopifyHmac } from "../security/crypto.js";
import type { AppVariables, Env } from "../types.js";

const MAX_WEBHOOK_BYTES = 2 * 1024 * 1024; // 2 MiB

export const webhooksRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

function resolveWebhookSecret(env: Env, secretRef: string): string | undefined {
  if (secretRef === "SHOPIFY_WEBHOOK_SECRET_60FRAMES") {
    return env.SHOPIFY_WEBHOOK_SECRET_60FRAMES;
  }
  if (secretRef === "SHOPIFY_API_SECRET") {
    return env.SHOPIFY_API_SECRET;
  }
  const dynamic = (env as unknown as Record<string, unknown>)[secretRef];
  return typeof dynamic === "string" ? dynamic : undefined;
}

async function ingestShopifyWebhook(
  c: {
    env: Env;
    var: AppVariables;
    req: { header: (name: string) => string | undefined; raw: Request };
    json: (data: unknown, status?: number) => Response;
  },
  tenantId: string,
  expectedShopDomain: string,
  allowedTopics: string[],
  secret: string | undefined
): Promise<Response> {
  const correlationId = c.var.correlationId;
  const contentLength = Number(c.req.header("content-length") ?? "0");
  if (contentLength > MAX_WEBHOOK_BYTES) {
    return c.json(
      { error: { code: ErrorCode.PAYLOAD_TOO_LARGE, message: "Payload too large", correlationId } },
      413
    );
  }

  const rawBuffer = await c.req.raw.arrayBuffer();
  if (rawBuffer.byteLength > MAX_WEBHOOK_BYTES) {
    return c.json(
      { error: { code: ErrorCode.PAYLOAD_TOO_LARGE, message: "Payload too large", correlationId } },
      413
    );
  }

  const hmacHeader = c.req.header("x-shopify-hmac-sha256");
  const validHmac = await verifyShopifyHmac(secret ?? "", rawBuffer, hmacHeader);
  if (!validHmac) {
    return c.json(
      { error: { code: ErrorCode.INVALID_SIGNATURE, message: "Invalid webhook signature", correlationId } },
      401
    );
  }

  const topic = c.req.header("x-shopify-topic")?.toLowerCase() ?? "";
  const shopDomain = c.req.header("x-shopify-shop-domain")?.toLowerCase() ?? "";
  const deliveryId = c.req.header("x-shopify-webhook-id") ?? null;
  const eventId = c.req.header("x-shopify-event-id") ?? null;
  const apiVersion = c.req.header("x-shopify-api-version") ?? null;

  if (shopDomain !== expectedShopDomain.toLowerCase()) {
    return c.json(
      { error: { code: ErrorCode.FORBIDDEN, message: "Shop domain mismatch", correlationId } },
      403
    );
  }

  if (!allowedTopics.includes(topic)) {
    return c.json({ ok: true, ignored: true, reason: "unsupported_topic" }, 200);
  }

  const rawText = new TextDecoder().decode(rawBuffer);
  let parsed: Record<string, unknown>;
  try {
    parsed = parseShopifyJsonLossless(rawText);
  } catch {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Invalid JSON payload", correlationId } },
      400
    );
  }

  let normalized: unknown;
  let businessKey: string | null = null;

  if (topic === "orders/paid") {
    const order = normalizePaidOrderPayload(parsed);
    if (!order) {
      return c.json({ error: { code: ErrorCode.UNPROCESSABLE, message: "Invalid order payload", correlationId } }, 422);
    }
    normalized = order;
    businessKey = `order:${order.shopifyOrderId}`;
  } else if (topic === "refunds/create") {
    const refund = normalizeRefundPayload(parsed);
    if (!refund) {
      return c.json({ error: { code: ErrorCode.UNPROCESSABLE, message: "Invalid refund payload", correlationId } }, 422);
    }
    normalized = refund;
    businessKey = `refund:${refund.shopifyRefundId}`;
  } else if (topic === "orders/cancelled") {
    const cancel = normalizeCancelPayload(parsed);
    if (!cancel) {
      return c.json({ error: { code: ErrorCode.UNPROCESSABLE, message: "Invalid cancel payload", correlationId } }, 422);
    }
    normalized = cancel;
    businessKey = `cancel:${cancel.shopifyOrderId}`;
  } else {
    normalized = { shopDomain };
    businessKey = eventId ?? deliveryId ?? `misc:${Date.now()}`;
  }

  const eventKey = eventId ?? businessKey;
  const payloadHash = await sha256Hex(rawBuffer);
  const inboxId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  const insertRes = await c.env.DB.prepare(
    `INSERT OR IGNORE INTO webhook_inbox
     (id, tenant_id, topic, event_key, delivery_id, api_version, payload_hash, normalized_payload, state, attempts, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`
  )
    .bind(
      inboxId,
      tenantId,
      topic,
      eventKey,
      deliveryId,
      apiVersion,
      payloadHash,
      JSON.stringify(normalized),
      nowIso
    )
    .run();

  const inserted = (insertRes.meta?.changes ?? 0) > 0;
  if (inserted) {
    try {
      await c.env.EVENT_QUEUE.send({
        type: "process_inbox",
        inboxId,
        tenantId,
      });
    } catch {
      // Durable DB acceptance succeeded; cron recovery will re-enqueue pending inbox rows.
    }
  }

  return c.json({ ok: true, accepted: true, deduplicated: !inserted }, 200);
}

/**
 * Phase 1: Merchant-configured webhook endpoint (no Shopify App Store OAuth required).
 */
webhooksRoutes.post("/shopify/:endpointId", async (c, next) => {
  const endpointId = c.req.param("endpointId");
  if (endpointId === "app" || endpointId === "compliance") {
    return next();
  }

  const endpoint = await c.env.DB.prepare(
    `SELECT we.tenant_id, we.secret_ref, we.allowed_topics, we.enabled, t.shop_domain, t.state AS tenant_state
     FROM webhook_endpoints we
     JOIN tenants t ON t.id = we.tenant_id
     WHERE we.endpoint_id = ?`
  )
    .bind(endpointId)
    .first<{
      tenant_id: string;
      secret_ref: string;
      allowed_topics: string;
      enabled: number;
      shop_domain: string;
      tenant_state: string;
    }>();

  if (!endpoint || endpoint.enabled !== 1 || endpoint.tenant_state !== "active") {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Webhook endpoint not found", correlationId: c.var.correlationId } },
      404
    );
  }

  let allowedTopics: string[] = [];
  try {
    allowedTopics = JSON.parse(endpoint.allowed_topics) as string[];
  } catch {
    allowedTopics = ["orders/paid", "refunds/create", "orders/cancelled"];
  }

  const secret = resolveWebhookSecret(c.env, endpoint.secret_ref);
  return ingestShopifyWebhook(c, endpoint.tenant_id, endpoint.shop_domain, allowedTopics, secret);
});

/**
 * Public Shopify App Store webhook endpoint (verified with SHOPIFY_API_SECRET).
 */
webhooksRoutes.post("/shopify/app", async (c) => {
  const shopDomain = c.req.header("x-shopify-shop-domain")?.toLowerCase();
  if (!shopDomain) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Missing shop domain", correlationId: c.var.correlationId } },
      400
    );
  }

  const tenant = await c.env.DB.prepare("SELECT id, shop_domain FROM tenants WHERE shop_domain = ?")
    .bind(shopDomain)
    .first<{ id: string; shop_domain: string }>();

  if (!tenant) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Unknown shop", correlationId: c.var.correlationId } },
      404
    );
  }

  return ingestShopifyWebhook(
    c,
    tenant.id,
    tenant.shop_domain,
    ["orders/paid", "refunds/create", "orders/cancelled", "app/uninstalled"],
    c.env.SHOPIFY_API_SECRET
  );
});

/**
 * Mandatory Shopify GDPR / Privacy compliance webhooks for App Store review.
 */
webhooksRoutes.post("/shopify/compliance", async (c) => {
  const rawBuffer = await c.req.raw.arrayBuffer();
  const validHmac = await verifyShopifyHmac(
    c.env.SHOPIFY_API_SECRET ?? "",
    rawBuffer,
    c.req.header("x-shopify-hmac-sha256")
  );
  if (!validHmac) {
    return c.json(
      { error: { code: ErrorCode.INVALID_SIGNATURE, message: "Invalid signature", correlationId: c.var.correlationId } },
      401
    );
  }

  const topic = c.req.header("x-shopify-topic")?.toLowerCase() ?? "";
  const shopDomain = c.req.header("x-shopify-shop-domain")?.toLowerCase() ?? "";
  const nowIso = new Date().toISOString();

  const tenant = await c.env.DB.prepare("SELECT id FROM tenants WHERE shop_domain = ?")
    .bind(shopDomain)
    .first<{ id: string }>();

  if (tenant) {
    if (topic === "shop/redact") {
      await c.env.DB.prepare("UPDATE tenants SET state = 'uninstalled', updated_at = ? WHERE id = ?")
        .bind(nowIso, tenant.id)
        .run();
    }
    await c.env.DB.prepare(
      `INSERT INTO audit_events (id, tenant_id, actor_type, actor_id, action, target_type, target_id, safe_metadata, created_at)
       VALUES (?, ?, 'webhook', ?, ?, 'tenant', ?, '{}', ?)`
    )
      .bind(crypto.randomUUID(), tenant.id, shopDomain, `compliance.${topic}`, tenant.id, nowIso)
      .run();
  }

  return c.json({ ok: true }, 200);
});

/**
 * Resend delivery status webhook (delivered, bounced, complained).
 */
webhooksRoutes.post("/resend", async (c) => {
  const rawBody = await c.req.text();
  const valid = await verifyResendWebhookSignature(
    c.env.RESEND_WEBHOOK_SECRET,
    {
      svixId: c.req.header("svix-id"),
      svixTimestamp: c.req.header("svix-timestamp"),
      svixSignature: c.req.header("svix-signature"),
    },
    rawBody
  );

  if (!valid) {
    return c.json(
      { error: { code: ErrorCode.INVALID_SIGNATURE, message: "Invalid Resend signature", correlationId: c.var.correlationId } },
      401
    );
  }

  let event: { type?: string; data?: { email_id?: string } };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return c.json({ error: { code: ErrorCode.BAD_REQUEST, message: "Invalid JSON", correlationId: c.var.correlationId } }, 400);
  }

  const providerId = event.data?.email_id;
  if (!providerId || !event.type) {
    return c.json({ ok: true, ignored: true }, 200);
  }

  const stateMap: Record<string, string> = {
    "email.delivered": "delivered",
    "email.bounced": "bounced",
    "email.complained": "complained",
    "email.delivery_delayed": "sent",
  };
  const nextState = stateMap[event.type];
  if (nextState) {
    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE email_outbox SET state = ?, updated_at = ? WHERE provider_id = ?`
    )
      .bind(nextState, nowIso, providerId)
      .run();
  }

  return c.json({ ok: true }, 200);
});
