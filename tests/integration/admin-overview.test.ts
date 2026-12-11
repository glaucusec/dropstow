import { expect, it, vi } from "vitest";
import { DEFAULT_TENANT_POLICY } from "@dropstow/contracts";
import worker from "../../apps/worker/src/index.js";
import { createTestEnv } from "./d1-harness.js";

it("returns 30 UTC days of order activity for the signed-in tenant", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-11T10:00:00.000Z"));

  try {
    const { env, db } = createTestEnv();
    const now = new Date().toISOString();
    const insertTenant = db.sqlite.prepare(
      `INSERT INTO tenants (id, slug, name, shop_domain, sender_email, support_email, policy_json, created_at, updated_at)
       VALUES (?, ?, 'Test shop', ?, 'downloads@example.test', 'support@example.test', ?, ?, ?)`
    );
    for (const tenant of ["store-a", "store-b"]) {
      insertTenant.run(tenant, tenant, `${tenant}.myshopify.com`, JSON.stringify(DEFAULT_TENANT_POLICY), now, now);
    }
    db.sqlite.prepare(
      "INSERT INTO memberships VALUES ('membership-a', 'store-a', 'dev-operator@example.com', 'operator', ?)"
    ).run(now);

    const insertOrder = db.sqlite.prepare(
      `INSERT INTO orders (id, tenant_id, shopify_order_id, display_number, payment_state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    for (const [id, tenant, state, createdAt] of [
      ["one", "store-a", "paid", "2026-11-12T00:00:00.000Z"],
      ["two", "store-a", "review", "2026-12-11T01:00:00.000Z"],
      ["three", "store-a", "review", "2026-11-11T23:59:59.999Z"],
      ["four", "store-b", "review", "2026-12-11T01:00:00.000Z"],
    ]) {
      insertOrder.run(id, tenant, id, id, state, createdAt, createdAt);
    }

    const loginRes = await worker.fetch(
      new Request("https://admin.example.test/api/admin/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
        },
        body: JSON.stringify({
          email: env.ADMIN_EMAIL,
          password: env.ADMIN_PASSWORD,
        }),
      }),
      env
    );
    expect(loginRes.status).toBe(200);
    const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0]!;

    const response = await worker.fetch(
      new Request("https://admin.example.test/api/admin/overview", {
        headers: { Cookie: cookie },
      }),
      env
    );
    expect(response.status).toBe(200);
    const overview = await response.json() as {
      reviewCount: number;
      totalOrders: number;
      orderActivity: { day: string; orders: number; review: number }[];
    };
    expect(overview.totalOrders).toBe(3);
    expect(overview.reviewCount).toBe(2);
    expect(overview.orderActivity).toHaveLength(30);
    expect(overview.orderActivity[0]).toEqual({ day: "2026-11-12", orders: 1, review: 0 });
    expect(overview.orderActivity[1]).toEqual({ day: "2026-11-13", orders: 0, review: 0 });
    expect(overview.orderActivity[29]).toEqual({ day: "2026-12-11", orders: 1, review: 1 });
  } finally {
    vi.useRealTimers();
  }
});
