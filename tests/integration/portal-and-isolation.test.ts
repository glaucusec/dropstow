import { describe, expect, it } from "vitest";
import { DEFAULT_TENANT_POLICY } from "@dropstow/contracts";
import worker from "../../apps/worker/src/index.js";
import { handleQueueBatch } from "../../apps/worker/src/jobs/consumer.js";
import { hmacOtp, randomToken, sha256Hex } from "../../apps/worker/src/security/crypto.js";
import { createTestEnv } from "./d1-harness.js";

async function signShopifyWebhook(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

describe("integration: HTTP webhooks, OTP portal flow & tenant isolation", () => {
  it("ingests valid Shopify webhook, rejects invalid HMAC/shop, and processes queue", async () => {
    const { env, db, queuedMessages } = createTestEnv();
    const now = new Date().toISOString();

    db.sqlite
      .prepare(
        `INSERT INTO tenants (id, slug, name, shop_domain, state, sender_email, support_email, policy_json, created_at, updated_at)
         VALUES ('t-1', 'demo-store', 'Demo Studio', 'demo-store.myshopify.com', 'active', 'dl@example.com', 'sup@example.com', ?, ?, ?)`
      )
      .run(JSON.stringify(DEFAULT_TENANT_POLICY), now, now);

    db.sqlite
      .prepare(
        `INSERT INTO webhook_endpoints (id, tenant_id, endpoint_id, secret_ref, allowed_topics, enabled, created_at)
         VALUES ('we-1', 't-1', 'demo-webhook-v1', 'SHOPIFY_WEBHOOK_SECRET_DEFAULT', '["orders/paid"]', 1, ?)`
      )
      .run(now);

    const payload = JSON.stringify({
      id: 777888999,
      name: "#5001",
      email: "customer@example.com",
      currency: "USD",
      financial_status: "paid",
      line_items: [{ id: 111, variant_id: 222, title: "Pack", quantity: 1, price: "50.00" }],
    });

    // 1. Invalid HMAC -> 401
    const badRes = await worker.fetch(
      new Request("https://api.example.com/webhooks/shopify/demo-webhook-v1", {
        method: "POST",
        headers: {
          "X-Shopify-Hmac-Sha256": "invalid",
          "X-Shopify-Topic": "orders/paid",
          "X-Shopify-Shop-Domain": "demo-store.myshopify.com",
        },
        body: payload,
      }),
      env
    );
    expect(badRes.status).toBe(401);

    // 2. Shop mismatch -> 403
    const validHmac = await signShopifyWebhook(env.SHOPIFY_WEBHOOK_SECRET_DEFAULT!, payload);
    const wrongShopRes = await worker.fetch(
      new Request("https://api.example.com/webhooks/shopify/demo-webhook-v1", {
        method: "POST",
        headers: {
          "X-Shopify-Hmac-Sha256": validHmac,
          "X-Shopify-Topic": "orders/paid",
          "X-Shopify-Shop-Domain": "evil.myshopify.com",
        },
        body: payload,
      }),
      env
    );
    expect(wrongShopRes.status).toBe(403);

    // 3. Valid webhook -> 200 & queued
    const okRes = await worker.fetch(
      new Request("https://api.example.com/webhooks/shopify/demo-webhook-v1", {
        method: "POST",
        headers: {
          "X-Shopify-Hmac-Sha256": validHmac,
          "X-Shopify-Topic": "orders/paid",
          "X-Shopify-Shop-Domain": "demo-store.myshopify.com",
          "X-Shopify-Event-Id": "evt-5001",
        },
        body: payload,
      }),
      env
    );
    expect(okRes.status).toBe(200);
    expect(queuedMessages).toHaveLength(1);

    // Process queue message
    const acked: string[] = [];
    await handleQueueBatch(
      {
        queue: "dropstow-events-dev",
        messages: queuedMessages.map((m, idx) => ({
          id: `msg-${idx}`,
          timestamp: new Date(),
          body: m,
          attempts: 1,
          ack: () => acked.push(`msg-${idx}`),
          retry: () => {},
        })),
        ackAll: () => {},
        retryAll: () => {},
      },
      env
    );
    expect(acked).toEqual(["msg-0"]);

    const orderRow = db.sqlite
      .prepare("SELECT display_number FROM orders WHERE tenant_id = 't-1'")
      .get() as { display_number: string };
    expect(orderRow.display_number).toBe("#5001");
  });

  it("enforces OTP verification, brute-force lockout, and cross-tenant isolation", async () => {
    const { env, db } = createTestEnv();
    const now = new Date();
    const nowIso = now.toISOString();
    const futureIso = new Date(now.getTime() + 86400 * 1000).toISOString();

    // Seed two tenants
    for (const [tid, slug, domain] of [
      ["t-a", "store-a", "store-a.myshopify.com"],
      ["t-b", "store-b", "store-b.myshopify.com"],
    ] as const) {
      db.sqlite
        .prepare(
          `INSERT INTO tenants (id, slug, name, shop_domain, state, sender_email, support_email, policy_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', 'dl@example.com', 'sup@example.com', ?, ?, ?)`
        )
        .run(tid, slug, slug, domain, JSON.stringify({ ...DEFAULT_TENANT_POLICY, otpMaxAttempts: 2 }), nowIso, nowIso);
    }

    db.sqlite
      .prepare(
        `INSERT INTO memberships (id, tenant_id, verified_identity, role, created_at)
         VALUES ('mem-b', 't-b', 'dev-operator@example.com', 'owner', ?)`
      )
      .run(nowIso);

    db.sqlite
      .prepare(
        `INSERT INTO orders (id, tenant_id, shopify_order_id, display_number, email, currency, payment_state, is_test, created_at, updated_at)
         VALUES ('ord-a', 't-a', '100', '#A100', 'a@example.com', 'USD', 'paid', 0, ?, ?)`
      )
      .run(nowIso, nowIso);

    // Unauthenticated admin request must fail with 401
    const unauthRes = await worker.fetch(
      new Request("https://api.example.com/api/admin/me"),
      env
    );
    expect(unauthRes.status).toBe(401);

    // Wrong password -> 401
    const badLoginRes = await worker.fetch(
      new Request("https://api.example.com/api/admin/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
        },
        body: JSON.stringify({
          email: "dev-operator@example.com",
          password: "wrong-password",
        }),
      }),
      env
    );
    expect(badLoginRes.status).toBe(401);

    // Valid static login -> 200 & sets HttpOnly session cookie
    const goodLoginRes = await worker.fetch(
      new Request("https://api.example.com/api/admin/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
        },
        body: JSON.stringify({
          email: "dev-operator@example.com",
          password: env.ADMIN_PASSWORD,
        }),
      }),
      env
    );
    expect(goodLoginRes.status).toBe(200);
    const setCookieHeader = goodLoginRes.headers.get("set-cookie") ?? "";
    expect(setCookieHeader).toContain("dropstow_admin_session=");
    expect(setCookieHeader.toLowerCase()).toContain("httponly");
    const cookiePair = setCookieHeader.split(";")[0]!;

    // Authenticated /me -> 200
    const meRes = await worker.fetch(
      new Request("https://api.example.com/api/admin/me", {
        headers: { Cookie: cookiePair },
      }),
      env
    );
    expect(meRes.status).toBe(200);

    // Cross-tenant admin check: operator of t-b requests ord-a -> 404
    const crossTenantRes = await worker.fetch(
      new Request("https://api.example.com/api/admin/orders/ord-a", {
        headers: { Cookie: cookiePair },
      }),
      env
    );
    expect(crossTenantRes.status).toBe(404);

    // Logout without CSRF header -> 403
    const logoutNoCsrf = await worker.fetch(
      new Request("https://api.example.com/api/admin/logout", {
        method: "POST",
        headers: { Cookie: cookiePair },
      }),
      env
    );
    expect(logoutNoCsrf.status).toBe(403);

    // Logout with CSRF header -> 200 and revokes server-side session
    const logoutOk = await worker.fetch(
      new Request("https://api.example.com/api/admin/logout", {
        method: "POST",
        headers: {
          "X-Requested-With": "fetch",
          Cookie: cookiePair,
        },
      }),
      env
    );
    expect(logoutOk.status).toBe(200);

    // Retained old cookie must now be rejected (401)
    const afterLogoutMe = await worker.fetch(
      new Request("https://api.example.com/api/admin/me", {
        headers: { Cookie: cookiePair },
      }),
      env
    );
    expect(afterLogoutMe.status).toBe(401);

    // Missing signing key fails closed (503 on login)
    const noSecretEnv = {
      ...env,
      ADMIN_SESSION_SECRET: undefined,
      TOKEN_ENCRYPTION_KEY: undefined,
    };
    const noSecretLogin = await worker.fetch(
      new Request("https://api.example.com/api/admin/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
        },
        body: JSON.stringify({
          email: "dev-operator@example.com",
          password: env.ADMIN_PASSWORD,
        }),
      }),
      noSecretEnv
    );
    expect(noSecretLogin.status).toBe(503);

    // Cloudflare Access mode disables password login and returns Access logout redirectUrl
    const accessEnv = {
      ...env,
      ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
      ACCESS_AUDIENCE: "aud-123",
    };
    const accessLoginRes = await worker.fetch(
      new Request("https://api.example.com/api/admin/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
        },
        body: JSON.stringify({
          email: "dev-operator@example.com",
          password: env.ADMIN_PASSWORD,
        }),
      }),
      accessEnv
    );
    expect(accessLoginRes.status).toBe(403);

    const accessLogoutRes = await worker.fetch(
      new Request("https://api.example.com/api/admin/logout", {
        method: "POST",
        headers: { "X-Requested-With": "fetch" },
      }),
      accessEnv
    );
    expect(accessLogoutRes.status).toBe(200);
    const accessLogoutBody = (await accessLogoutRes.json()) as { redirectUrl?: string };
    expect(accessLogoutBody.redirectUrl).toBe("https://team.cloudflareaccess.com/cdn-cgi/access/logout");

    // Seed portal token & OTP challenge for ord-a
    const rawToken = randomToken(32);
    const tokenHash = await sha256Hex(rawToken);
    db.sqlite
      .prepare(
        `INSERT INTO portal_tokens (id, tenant_id, order_id, token_hash, expires_at, created_at)
         VALUES ('pt-1', 't-a', 'ord-a', ?, ?, ?)`
      )
      .run(tokenHash, futureIso, nowIso);

    const codeMac = await hmacOtp(env.OTP_PEPPER!, "ord-a", "654321");
    db.sqlite
      .prepare(
        `INSERT INTO otp_challenges (id, tenant_id, order_id, code_mac, expires_at, attempts, cooldown_until, created_at)
         VALUES ('otp-1', 't-a', 'ord-a', ?, ?, 0, ?, ?)`
      )
      .run(codeMac, futureIso, nowIso, nowIso);

    // Attempt 1 & 2 with wrong code -> 401, Attempt 3 -> 429 OTP_LOCKED (maxAttempts=2)
    for (let i = 0; i < 2; i++) {
      const r = await worker.fetch(
        new Request("https://api.example.com/portal/otp/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ locator: rawToken, code: "000000" }),
        }),
        env
      );
      expect(r.status).toBe(401);
    }

    const lockedRes = await worker.fetch(
      new Request("https://api.example.com/portal/otp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locator: rawToken, code: "654321" }),
      }),
      env
    );
    expect(lockedRes.status).toBe(429);
  });
});
