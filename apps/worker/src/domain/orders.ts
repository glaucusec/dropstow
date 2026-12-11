import {
  DEFAULT_TENANT_POLICY,
  TenantPolicySchema,
  type NormalizedCancel,
  type NormalizedPaidOrder,
  type NormalizedRefund,
  type TenantPolicy,
} from "@dropstow/contracts";
import { encryptText, randomToken, sha256Hex } from "../security/crypto.js";
import type { Env } from "../types.js";

export interface TenantRow {
  id: string;
  slug: string;
  name: string;
  shop_domain: string;
  state: string;
  sender_email: string;
  support_email: string;
  policy_json: string;
  email_template_json?: string | null;
}

/**
 * Resolves effective download session cap:
 * - 0 in DB means unlimited (returns null)
 * - positive integer means exact cap
 * - null in DB falls back to tenant policy default
 */
export function resolveMaxSessions(override: number | null, policyDefault: number): number | null {
  if (override === 0) return null;
  if (override !== null && override > 0) return override;
  return policyDefault;
}

export function parseTenantPolicy(policyJson: string): TenantPolicy {
  try {
    return TenantPolicySchema.parse(JSON.parse(policyJson));
  } catch {
    return DEFAULT_TENANT_POLICY;
  }
}

export async function processPaidOrderEvent(
  db: D1Database,
  env: Env,
  tenant: TenantRow,
  payload: NormalizedPaidOrder
): Promise<{ orderId: string; outboxId: string | null }> {
  const now = new Date();
  const nowIso = now.toISOString();
  const policy = parseTenantPolicy(tenant.policy_json);

  // Check if order already exists (idempotent business-level check)
  const existingOrder = await db
    .prepare("SELECT id, payment_state FROM orders WHERE tenant_id = ? AND shopify_order_id = ?")
    .bind(tenant.id, payload.shopifyOrderId)
    .first<{ id: string; payment_state: string }>();

  if (existingOrder) {
    return { orderId: existingOrder.id, outboxId: null };
  }

  // Check if a refund/cancel tombstone arrived before the paid event
  const tombstones = await db
    .prepare(
      "SELECT id, kind, shopify_line_id, qty FROM refund_records WHERE tenant_id = ? AND shopify_order_id = ?"
    )
    .bind(tenant.id, payload.shopifyOrderId)
    .all<{ id: string; kind: string; shopify_line_id: string | null; qty: number }>();

  const hasOrderCancel = tombstones.results.some((t) => t.kind === "cancel" || t.shopify_line_id === null);
  const totalMinor = payload.lines.reduce((acc, l) => acc + l.priceMinor * l.quantity, 0);
  const zeroPriceBlocked = totalMinor === 0 && !policy.allowZeroPriceOrders;
  const isPaidStatus = payload.financialStatus === "paid" || payload.financialStatus === "partially_paid";

  const orderId = crypto.randomUUID();
  const paymentState = hasOrderCancel
    ? "cancelled"
    : !payload.email || zeroPriceBlocked || !isPaidStatus
      ? "review"
      : "paid";

  const statements: D1PreparedStatement[] = [];

  statements.push(
    db
      .prepare(
        `INSERT INTO orders (id, tenant_id, shopify_order_id, display_number, email, currency, payment_state, is_test, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        orderId,
        tenant.id,
        payload.shopifyOrderId,
        payload.displayNumber,
        payload.email,
        payload.currency,
        paymentState,
        payload.test ? 1 : 0,
        nowIso,
        nowIso
      )
  );

  const expiresAt = new Date(now.getTime() + policy.entitlementExpiryDays * 86400 * 1000).toISOString();
  const policySnapshot = JSON.stringify(policy);
  let activeEntitlementCount = 0;

  for (const line of payload.lines) {
    const lineId = crypto.randomUUID();
    const lineTombstones = tombstones.results.filter((t) => t.shopify_line_id === line.shopifyLineId);
    const refundedQty = lineTombstones.reduce((acc, t) => acc + t.qty, 0);
    const lineRevoked = hasOrderCancel || refundedQty >= line.quantity;

    // Look up product mapping for variant
    let mappedProductId: string | null = null;
    let deliveryMode: "auto" | "manual" = "auto";
    let productAccessLimit: number | null = null;
    let expiryDaysOverride: number | null = null;
    let readyAssetIds: string[] = [];

    if (line.variantId) {
      const product = await db
        .prepare(
          "SELECT id, delivery_mode, access_limit, expiry_days_override FROM products WHERE tenant_id = ? AND external_variant_id = ? AND active = 1"
        )
        .bind(tenant.id, line.variantId)
        .first<{
          id: string;
          delivery_mode: "auto" | "manual";
          access_limit: number | null;
          expiry_days_override: number | null;
        }>();

      if (product) {
        mappedProductId = product.id;
        deliveryMode = product.delivery_mode ?? "auto";
        productAccessLimit = product.access_limit ?? null;
        expiryDaysOverride = product.expiry_days_override ?? null;
        const pa = await db
          .prepare(
            `SELECT pa.asset_id FROM product_assets pa
             JOIN assets a ON a.id = pa.asset_id
             WHERE pa.tenant_id = ? AND pa.product_id = ? AND a.state = 'ready'
             ORDER BY pa.sort_order ASC`
          )
          .bind(tenant.id, product.id)
          .all<{ asset_id: string }>();
        readyAssetIds = pa.results.map((r) => r.asset_id);
      }
    }

    const lineState = lineRevoked
      ? "refunded"
      : !mappedProductId || readyAssetIds.length === 0
        ? "unmapped"
        : paymentState === "review"
          ? "review"
          : "active";

    statements.push(
      db
        .prepare(
          `INSERT INTO order_lines (id, tenant_id, order_id, shopify_line_id, variant_id, title, purchased_qty, refunded_qty, price_minor, state, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          lineId,
          tenant.id,
          orderId,
          line.shopifyLineId,
          line.variantId,
          line.title,
          line.quantity,
          refundedQty,
          line.priceMinor,
          lineState,
          nowIso,
          nowIso
        )
    );

    if (mappedProductId && readyAssetIds.length > 0 && paymentState !== "review") {
      const entitlementId = crypto.randomUUID();
      const entState = lineRevoked
        ? "revoked"
        : deliveryMode === "manual"
          ? "pending_manual"
          : "active";
      if (entState === "active") activeEntitlementCount++;

      const lineExpiry = expiryDaysOverride
        ? new Date(now.getTime() + expiryDaysOverride * 86400 * 1000).toISOString()
        : expiresAt;

      statements.push(
        db
          .prepare(
            `INSERT INTO entitlements (id, tenant_id, order_id, line_id, state, expires_at, policy_snapshot, revoked_reason, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            entitlementId,
            tenant.id,
            orderId,
            lineId,
            entState,
            lineExpiry,
            policySnapshot,
            lineRevoked ? "refunded_before_paid" : null,
            nowIso,
            nowIso
          )
      );

      for (const assetId of readyAssetIds) {
        let override: number | null = null;
        if (productAccessLimit === 0) {
          override = 0; // Unlimited
        } else if (productAccessLimit !== null && productAccessLimit > 0) {
          override =
            policy.grantPerQuantity && line.quantity > 1
              ? productAccessLimit * line.quantity
              : productAccessLimit;
        } else if (policy.grantPerQuantity && line.quantity > 1) {
          override = policy.maxDownloadSessionsPerAsset * line.quantity;
        }
        statements.push(
          db
            .prepare(
              `INSERT INTO entitlement_assets (id, tenant_id, entitlement_id, asset_id, max_sessions_override)
               VALUES (?, ?, ?, ?, ?)`
            )
            .bind(crypto.randomUUID(), tenant.id, entitlementId, assetId, override)
        );
      }
    }
  }

  let outboxId: string | null = null;

  if (activeEntitlementCount > 0 && payload.email && paymentState === "paid") {
    const rawPortalToken = randomToken(32);
    const tokenHash = await sha256Hex(rawPortalToken);
    const portalTokenId = crypto.randomUUID();

    statements.push(
      db
        .prepare(
          `INSERT INTO portal_tokens (id, tenant_id, order_id, token_hash, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(portalTokenId, tenant.id, orderId, tokenHash, expiresAt, nowIso)
    );

    const encKey = env.TOKEN_ENCRYPTION_KEY ?? "dev-insecure-key-replace-in-prod";
    const encryptedPayload = await encryptText(
      encKey,
      JSON.stringify({ portalToken: rawPortalToken })
    );

    outboxId = crypto.randomUUID();
    statements.push(
      db
        .prepare(
          `INSERT INTO email_outbox (id, tenant_id, order_id, kind, generation, state, attempts, encrypted_payload, next_attempt_at, created_at, updated_at)
           VALUES (?, ?, ?, 'delivery', 1, 'pending', 0, ?, ?, ?, ?)`
        )
        .bind(outboxId, tenant.id, orderId, encryptedPayload, nowIso, nowIso, nowIso)
    );
  }

  statements.push(
    db
      .prepare(
        `INSERT INTO audit_events (id, tenant_id, actor_type, actor_id, action, target_type, target_id, safe_metadata, created_at)
         VALUES (?, ?, 'webhook', ?, 'order.ingested', 'order', ?, ?, ?)`
      )
      .bind(
        crypto.randomUUID(),
        tenant.id,
        payload.shopifyOrderId,
        orderId,
        JSON.stringify({
          paymentState,
          activeEntitlements: activeEntitlementCount,
          hasEmail: Boolean(payload.email),
        }),
        nowIso
      )
  );

  await db.batch(statements);
  return { orderId, outboxId };
}

export async function processRefundEvent(
  db: D1Database,
  tenant: TenantRow,
  payload: NormalizedRefund
): Promise<void> {
  const nowIso = new Date().toISOString();
  const order = await db
    .prepare("SELECT id, payment_state FROM orders WHERE tenant_id = ? AND shopify_order_id = ?")
    .bind(tenant.id, payload.shopifyOrderId)
    .first<{ id: string; payment_state: string }>();

  const statements: D1PreparedStatement[] = [];

  if (!order) {
    // Out-of-order refund: persist tombstone(s) so late paid event will not grant active access
    if (payload.fullOrderRefund) {
      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO refund_records (id, tenant_id, shopify_order_id, external_refund_id, shopify_line_id, qty, kind, state, created_at)
             VALUES (?, ?, ?, ?, NULL, 0, 'refund', 'tombstone', ?)`
          )
          .bind(crypto.randomUUID(), tenant.id, payload.shopifyOrderId, payload.shopifyRefundId, nowIso)
      );
    } else {
      for (const rl of payload.refundLines) {
        statements.push(
          db
            .prepare(
              `INSERT OR IGNORE INTO refund_records (id, tenant_id, shopify_order_id, external_refund_id, shopify_line_id, qty, kind, state, created_at)
               VALUES (?, ?, ?, ?, ?, ?, 'refund', 'tombstone', ?)`
            )
            .bind(
              crypto.randomUUID(),
              tenant.id,
              payload.shopifyOrderId,
              payload.shopifyRefundId,
              rl.shopifyLineId,
              rl.quantity,
              nowIso
            )
        );
      }
    }
    if (statements.length > 0) await db.batch(statements);
    return;
  }

  if (payload.fullOrderRefund) {
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO refund_records (id, tenant_id, shopify_order_id, external_refund_id, shopify_line_id, qty, kind, state, created_at)
           VALUES (?, ?, ?, ?, NULL, 0, 'refund', 'applied', ?)`
        )
        .bind(crypto.randomUUID(), tenant.id, payload.shopifyOrderId, payload.shopifyRefundId, nowIso),
      db
        .prepare(
          `UPDATE orders SET payment_state = 'refunded', updated_at = ? WHERE tenant_id = ? AND id = ?`
        )
        .bind(nowIso, tenant.id, order.id),
      db
        .prepare(
          `UPDATE entitlements SET state = 'revoked', revoked_reason = 'order_refunded', updated_at = ?
           WHERE tenant_id = ? AND order_id = ? AND state = 'active'`
        )
        .bind(nowIso, tenant.id, order.id),
      db
        .prepare(
          `UPDATE customer_sessions SET revoked_at = ? WHERE tenant_id = ? AND order_id = ? AND revoked_at IS NULL`
        )
        .bind(nowIso, tenant.id, order.id),
      db
        .prepare(
          `UPDATE download_sessions SET state = 'revoked'
           WHERE tenant_id = ? AND state = 'active' AND entitlement_id IN (
             SELECT id FROM entitlements WHERE tenant_id = ? AND order_id = ?
           )`
        )
        .bind(tenant.id, tenant.id, order.id)
    );
  } else {
    for (const rl of payload.refundLines) {
      const existingLine = await db
        .prepare(
          "SELECT id, purchased_qty, refunded_qty FROM order_lines WHERE tenant_id = ? AND order_id = ? AND shopify_line_id = ?"
        )
        .bind(tenant.id, order.id, rl.shopifyLineId)
        .first<{ id: string; purchased_qty: number; refunded_qty: number }>();

      const newRefundedQty = (existingLine?.refunded_qty ?? 0) + rl.quantity;
      const shouldRevoke = !existingLine || newRefundedQty >= existingLine.purchased_qty;

      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO refund_records (id, tenant_id, shopify_order_id, external_refund_id, shopify_line_id, qty, kind, state, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 'refund', ?, ?)`
          )
          .bind(
            crypto.randomUUID(),
            tenant.id,
            payload.shopifyOrderId,
            payload.shopifyRefundId,
            rl.shopifyLineId,
            rl.quantity,
            existingLine ? "applied" : "ambiguous",
            nowIso
          )
      );

      if (existingLine) {
        statements.push(
          db
            .prepare(
              `UPDATE order_lines SET refunded_qty = ?, state = CASE WHEN ? >= purchased_qty THEN 'refunded' ELSE state END, updated_at = ?
               WHERE tenant_id = ? AND id = ?`
            )
            .bind(newRefundedQty, newRefundedQty, nowIso, tenant.id, existingLine.id)
        );
        if (shouldRevoke) {
          statements.push(
            db
              .prepare(
                `UPDATE entitlements SET state = 'revoked', revoked_reason = 'line_refunded', updated_at = ?
                 WHERE tenant_id = ? AND line_id = ? AND state = 'active'`
              )
              .bind(nowIso, tenant.id, existingLine.id),
            db
              .prepare(
                `UPDATE download_sessions SET state = 'revoked'
                 WHERE tenant_id = ? AND state = 'active' AND entitlement_id IN (
                   SELECT id FROM entitlements WHERE tenant_id = ? AND line_id = ?
                 )`
              )
              .bind(tenant.id, tenant.id, existingLine.id)
          );
        }
      }
    }
    statements.push(
      db
        .prepare(
          `UPDATE orders SET payment_state = 'partially_refunded', updated_at = ? WHERE tenant_id = ? AND id = ? AND payment_state = 'paid'`
        )
        .bind(nowIso, tenant.id, order.id)
    );
  }

  statements.push(
    db
      .prepare(
        `INSERT INTO audit_events (id, tenant_id, actor_type, actor_id, action, target_type, target_id, safe_metadata, created_at)
         VALUES (?, ?, 'webhook', ?, 'order.refunded', 'order', ?, ?, ?)`
      )
      .bind(
        crypto.randomUUID(),
        tenant.id,
        payload.shopifyRefundId,
        order.id,
        JSON.stringify({ fullOrderRefund: payload.fullOrderRefund }),
        nowIso
      )
  );

  if (statements.length > 0) await db.batch(statements);
}

export async function processCancelEvent(
  db: D1Database,
  tenant: TenantRow,
  payload: NormalizedCancel
): Promise<void> {
  const nowIso = new Date().toISOString();
  const order = await db
    .prepare("SELECT id FROM orders WHERE tenant_id = ? AND shopify_order_id = ?")
    .bind(tenant.id, payload.shopifyOrderId)
    .first<{ id: string }>();

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT OR IGNORE INTO refund_records (id, tenant_id, shopify_order_id, external_refund_id, shopify_line_id, qty, kind, state, created_at)
         VALUES (?, ?, ?, ?, NULL, 0, 'cancel', ?, ?)`
      )
      .bind(
        crypto.randomUUID(),
        tenant.id,
        payload.shopifyOrderId,
        `cancel:${payload.shopifyOrderId}`,
        order ? "applied" : "tombstone",
        nowIso
      ),
  ];

  if (order) {
    statements.push(
      db
        .prepare("UPDATE orders SET payment_state = 'cancelled', updated_at = ? WHERE tenant_id = ? AND id = ?")
        .bind(nowIso, tenant.id, order.id),
      db
        .prepare(
          "UPDATE order_lines SET state = 'cancelled', updated_at = ? WHERE tenant_id = ? AND order_id = ?"
        )
        .bind(nowIso, tenant.id, order.id),
      db
        .prepare(
          `UPDATE entitlements SET state = 'revoked', revoked_reason = 'order_cancelled', updated_at = ?
           WHERE tenant_id = ? AND order_id = ? AND state IN ('active', 'suspended')`
        )
        .bind(nowIso, tenant.id, order.id),
      db
        .prepare(
          "UPDATE customer_sessions SET revoked_at = ? WHERE tenant_id = ? AND order_id = ? AND revoked_at IS NULL"
        )
        .bind(nowIso, tenant.id, order.id),
      db
        .prepare(
          `UPDATE download_sessions SET state = 'revoked'
           WHERE tenant_id = ? AND state = 'active' AND entitlement_id IN (
             SELECT id FROM entitlements WHERE tenant_id = ? AND order_id = ?
           )`
        )
        .bind(tenant.id, tenant.id, order.id),
      db
        .prepare(
          `INSERT INTO audit_events (id, tenant_id, actor_type, actor_id, action, target_type, target_id, safe_metadata, created_at)
           VALUES (?, ?, 'webhook', ?, 'order.cancelled', 'order', ?, ?, ?)`
        )
        .bind(
          crypto.randomUUID(),
          tenant.id,
          payload.shopifyOrderId,
          order.id,
          JSON.stringify({ cancelReason: payload.cancelReason }),
          nowIso
        )
    );
  }

  await db.batch(statements);
}
