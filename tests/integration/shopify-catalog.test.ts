import { createHmac } from "node:crypto";
import { expect, it } from "vitest";
import worker from "../../apps/worker/src/index.js";
import { createTestEnv } from "./d1-harness.js";

it("shares catalog operations with an active Shopify Admin installation and scopes them to its store", async () => {
  const { env, db } = createTestEnv();
  const now = new Date().toISOString();
  for (const slug of ["first", "second"]) {
    const domain = `${slug}.myshopify.com`;
    db.sqlite.prepare(
      `INSERT INTO tenants (id, slug, name, shop_domain, state, sender_email, support_email, policy_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', 'sender@example.com', 'support@example.com', '{}', ?, ?)`,
    ).run(slug, slug, slug, domain, now, now);
    db.sqlite.prepare(
      `INSERT INTO shopify_app_installations (id, tenant_id, shop_domain, encrypted_access_token, scopes, installed_at)
       VALUES (?, ?, ?, 'unused', 'read_products', ?)`,
    ).run(slug, slug, domain, now);
  }

  function token(shop: string, issuerPath = "/admin") {
    const dest = `https://${shop}.myshopify.com`;
    const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({
      iss: dest + issuerPath,
      dest,
      aud: env.SHOPIFY_API_KEY,
      sub: "42",
      exp: Math.floor(Date.now() / 1000) + 60,
    })).toString("base64url");
    const message = `${header}.${payload}`;
    return `${message}.${createHmac("sha256", env.SHOPIFY_API_SECRET!).update(message).digest("base64url")}`;
  }

  function request(path: string, jwt?: string, body?: unknown) {
    return worker.fetch(new Request(`https://dropstow.example/shopify/api/catalog${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(jwt && { Authorization: `Bearer ${jwt}` }),
        "Content-Type": "application/json",
        "X-Tenant-ID": "second",
      },
      body: JSON.stringify(body),
    }), env);
  }

  expect((await request("/assets")).status).toBe(401);
  expect((await request("/assets", token("first", "/checkout"))).status).toBe(401);
  const firstShop = token("first");
  const created = await request("/assets/external", firstShop, {
    displayName: "Audio library",
    externalUrl: "https://example.com/audio.zip",
  });
  expect(created.status).toBe(201);
  const { assetId } = await created.json() as { assetId: string };
  const saved = await request("/products", firstShop, {
    externalVariantId: "42",
    title: "Studio pack",
    deliveryMode: "manual",
    accessLimit: 3,
    assetIds: [assetId],
  });
  expect(saved.status).toBe(201);
  const catalog = await request("/products", firstShop);
  expect(await catalog.json()).toMatchObject({
    products: [{ tenant_id: "first", delivery_mode: "manual", access_limit: 3 }],
    mappings: [{ asset_id: assetId }],
  });
  expect(await (await request("/assets", token("second"))).json()).toEqual({ assets: [] });

  db.sqlite.prepare("UPDATE shopify_app_installations SET uninstalled_at = ? WHERE tenant_id = 'first'").run(now);
  expect((await request("/assets", firstShop)).status).toBe(404);
});
