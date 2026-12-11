import { describe, expect, it } from "vitest";
import { DEFAULT_TENANT_POLICY } from "@revsoliq/contracts";
import { authorizeDownloadSession, renewDownloadSession } from "../../apps/worker/src/domain/downloads.js";
import {
  processCancelEvent,
  processPaidOrderEvent,
  processRefundEvent,
  type TenantRow,
} from "../../apps/worker/src/domain/orders.js";
import { createTestEnv } from "./d1-harness.js";

function seedTenantAndProduct(
  db: ReturnType<typeof createTestEnv>["db"],
  opts: { deliveryMode?: "auto" | "manual"; accessLimit?: number | null } = {}
): TenantRow {
  const now = new Date().toISOString();
  const tenant: TenantRow = {
    id: "tenant-1",
    slug: "60frames",
    name: "60Frames",
    shop_domain: "60frames.myshopify.com",
    state: "active",
    sender_email: "downloads@60frames.store",
    support_email: "support@60frames.store",
    policy_json: JSON.stringify({ ...DEFAULT_TENANT_POLICY, maxDownloadSessionsPerAsset: 2 }),
  };

  db.sqlite
    .prepare(
      `INSERT INTO tenants (id, slug, name, shop_domain, state, sender_email, support_email, policy_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      tenant.id,
      tenant.slug,
      tenant.name,
      tenant.shop_domain,
      tenant.state,
      tenant.sender_email,
      tenant.support_email,
      tenant.policy_json,
      now,
      now
    );

  db.sqlite
    .prepare(
      `INSERT INTO assets (id, tenant_id, kind, display_name, version, object_key, bytes, state, created_at)
       VALUES ('asset-18gb', 'tenant-1', 'r2', '60frames-master-18gb.zip', 'v1.0', 'tenants/tenant-1/assets/asset-18gb/master.zip', 19327352832, 'ready', ?)`
    )
    .run(now);

  db.sqlite
    .prepare(
      `INSERT INTO products (id, tenant_id, external_variant_id, title, active, delivery_mode, access_limit, created_at, updated_at)
       VALUES ('prod-1', 'tenant-1', '44819203847123', '60Frames Master Pack', 1, ?, ?, ?, ?)`
    )
    .run(opts.deliveryMode ?? "auto", opts.accessLimit ?? null, now, now);

  db.sqlite
    .prepare(
      `INSERT INTO product_assets (id, tenant_id, product_id, asset_id, sort_order)
       VALUES ('pa-1', 'tenant-1', 'prod-1', 'asset-18gb', 0)`
    )
    .run();

  return tenant;
}

describe("integration: orders, refunds, manual release & download quota concurrency", () => {
  it("processes paid order idempotently and enforces atomic quota under concurrency", async () => {
    const { env, db } = createTestEnv();
    const tenant = seedTenantAndProduct(db);

    const paidPayload = {
      shopifyOrderId: "9007199254740993123",
      displayNumber: "#1001",
      email: "buyer@example.com",
      currency: "USD",
      financialStatus: "paid",
      test: false,
      lines: [
        {
          shopifyLineId: "line-1",
          variantId: "44819203847123",
          productId: "prod-ext-1",
          title: "60Frames Master Pack",
          quantity: 1,
          priceMinor: 9900,
        },
      ],
    };

    const first = await processPaidOrderEvent(env.DB, env, tenant, paidPayload);
    expect(first.outboxId).not.toBeNull();

    // Duplicate paid event must not create second order or outbox
    const second = await processPaidOrderEvent(env.DB, env, tenant, paidPayload);
    expect(second.orderId).toBe(first.orderId);
    expect(second.outboxId).toBeNull();

    // Concurrent final quota slot test (policy maxDownloadSessionsPerAsset = 2)
    // Fire 4 concurrent requests with distinct idempotency keys
    const results = await Promise.all([
      authorizeDownloadSession(env.DB, env, {
        tenantId: tenant.id,
        orderId: first.orderId,
        assetId: "asset-18gb",
        idempotencyKey: "req-key-1",
      }),
      authorizeDownloadSession(env.DB, env, {
        tenantId: tenant.id,
        orderId: first.orderId,
        assetId: "asset-18gb",
        idempotencyKey: "req-key-2",
      }),
      authorizeDownloadSession(env.DB, env, {
        tenantId: tenant.id,
        orderId: first.orderId,
        assetId: "asset-18gb",
        idempotencyKey: "req-key-3",
      }),
      authorizeDownloadSession(env.DB, env, {
        tenantId: tenant.id,
        orderId: first.orderId,
        assetId: "asset-18gb",
        idempotencyKey: "req-key-4",
      }),
    ]);

    const successes = results.filter((r) => r.ok);
    const failures = results.filter((r) => !r.ok);
    expect(successes).toHaveLength(2);
    expect(failures).toHaveLength(2);
    expect(failures.every((f) => !f.ok && f.code === "QUOTA_EXHAUSTED")).toBe(true);

    // Retrying with same idempotencyKey reuses existing session without error
    const retry = await authorizeDownloadSession(env.DB, env, {
      tenantId: tenant.id,
      orderId: first.orderId,
      assetId: "asset-18gb",
      idempotencyKey: "req-key-1",
    });
    expect(retry.ok).toBe(true);

    // Renewing an active session works without consuming quota
    if (retry.ok) {
      const renewed = await renewDownloadSession(env.DB, env, {
        tenantId: tenant.id,
        orderId: first.orderId,
        sessionId: retry.sessionId,
      });
      expect(renewed.ok).toBe(true);
    }

    // Cancellation immediately blocks renewal
    await processCancelEvent(env.DB, tenant, {
      shopifyOrderId: "9007199254740993123",
      cancelReason: "customer",
    });
    if (retry.ok) {
      const afterCancel = await renewDownloadSession(env.DB, env, {
        tenantId: tenant.id,
        orderId: first.orderId,
        sessionId: retry.sessionId,
      });
      expect(afterCancel.ok).toBe(false);
    }
  });

  it("blocks active entitlement when refund tombstone arrives before paid event", async () => {
    const { env, db } = createTestEnv();
    const tenant = seedTenantAndProduct(db);

    // Out-of-order refund arrives first
    await processRefundEvent(env.DB, tenant, {
      shopifyRefundId: "ref-1",
      shopifyOrderId: "order-ooo-1",
      refundLines: [{ shopifyLineId: "line-ooo-1", quantity: 1 }],
      fullOrderRefund: false,
    });

    // Late paid event arrives
    const res = await processPaidOrderEvent(env.DB, env, tenant, {
      shopifyOrderId: "order-ooo-1",
      displayNumber: "#1002",
      email: "buyer@example.com",
      currency: "USD",
      financialStatus: "paid",
      test: false,
      lines: [
        {
          shopifyLineId: "line-ooo-1",
          variantId: "44819203847123",
          productId: null,
          title: "60Frames Master Pack",
          quantity: 1,
          priceMinor: 9900,
        },
      ],
    });

    expect(res.outboxId).toBeNull();
    const ent = db.sqlite
      .prepare("SELECT state, revoked_reason FROM entitlements WHERE order_id = ?")
      .get(res.orderId) as { state: string; revoked_reason: string };
    expect(ent.state).toBe("revoked");
    expect(ent.revoked_reason).toBe("refunded_before_paid");
  });

  it("holds manual delivery variants in pending_manual and allows unlimited when access_limit=0", async () => {
    const { env, db } = createTestEnv();
    const tenant = seedTenantAndProduct(db, { deliveryMode: "manual", accessLimit: 0 });

    const res = await processPaidOrderEvent(env.DB, env, tenant, {
      shopifyOrderId: "order-manual-1",
      displayNumber: "#1003",
      email: "buyer@example.com",
      currency: "USD",
      financialStatus: "paid",
      test: false,
      lines: [
        {
          shopifyLineId: "line-m-1",
          variantId: "44819203847123",
          productId: null,
          title: "60Frames Master Pack",
          quantity: 1,
          priceMinor: 9900,
        },
      ],
    });

    expect(res.outboxId).toBeNull();
    const ent = db.sqlite
      .prepare("SELECT id, state FROM entitlements WHERE order_id = ?")
      .get(res.orderId) as { id: string; state: string };
    expect(ent.state).toBe("pending_manual");

    // Simulate manual release -> active, then verify > 3 sessions succeed (unlimited)
    db.sqlite.prepare("UPDATE entitlements SET state = 'active' WHERE id = ?").run(ent.id);

    for (let i = 1; i <= 5; i++) {
      const dl = await authorizeDownloadSession(env.DB, env, {
        tenantId: tenant.id,
        orderId: res.orderId,
        assetId: "asset-18gb",
        idempotencyKey: `unlimited-key-${i}`,
      });
      expect(dl.ok).toBe(true);
      if (dl.ok) {
        expect(dl.remainingSessions).toBeNull();
      }
    }
  });
});
