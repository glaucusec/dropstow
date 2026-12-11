import { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { DEFAULT_TENANT_POLICY, ErrorCode } from "@dropstow/contracts";
import { fetchShopifyVariantsGraphql } from "../integrations/shopify.js";
import { decryptText, encryptText, randomToken, sha256Hex } from "../security/crypto.js";
import {
  verifyShopifyOAuthCallback,
  verifyShopifySessionToken,
} from "../security/shopify-session.js";
import type { AppVariables, Env } from "../types.js";

import { catalogRoutes } from "./catalog.js";

export const shopifyAppRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

function isValidShopDomain(shop: string | undefined): shop is string {
  return Boolean(shop && /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(shop));
}

/**
 * Step 1 of Shopify OAuth installation (for public/custom App Store distribution).
 */
shopifyAppRoutes.get("/auth", async (c) => {
  const shop = c.req.query("shop")?.toLowerCase();
  if (!isValidShopDomain(shop)) {
    return c.json(
      { error: { code: ErrorCode.BAD_REQUEST, message: "Invalid myshopify.com domain", correlationId: c.var.correlationId } },
      400
    );
  }

  if (!c.env.SHOPIFY_API_KEY) {
    return c.json(
      { error: { code: ErrorCode.SERVICE_UNAVAILABLE, message: "Shopify app credentials not configured", correlationId: c.var.correlationId } },
      503
    );
  }

  const state = randomToken(16);
  const scopes = c.env.SHOPIFY_SCOPES ?? "read_products,read_orders";
  const redirectUri = `${c.env.PUBLIC_BASE_URL}/shopify/auth/callback`;

  setCookie(c, "shopify_oauth_state", state, {
    httpOnly: true,
    secure: c.env.PUBLIC_BASE_URL.startsWith("https://"),
    sameSite: "Lax",
    path: "/shopify/auth/callback",
    maxAge: 600,
  });

  const authUrl = new URL(`https://${shop}/admin/oauth/authorize`);
  authUrl.searchParams.set("client_id", c.env.SHOPIFY_API_KEY);
  authUrl.searchParams.set("scope", scopes);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state", state);

  return c.redirect(authUrl.toString(), 302);
});

/**
 * Step 2 of Shopify OAuth: verifies HMAC & state, exchanges code for offline access token,
 * provisions or updates tenant + installation record, and redirects to embedded app.
 */
shopifyAppRoutes.get("/auth/callback", async (c) => {
  const url = new URL(c.req.url);
  const shop = url.searchParams.get("shop")?.toLowerCase();
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const expectedState = getCookie(c, "shopify_oauth_state");

  if (!isValidShopDomain(shop) || !code || !state || state !== expectedState) {
    return c.json(
      { error: { code: ErrorCode.FORBIDDEN, message: "Invalid OAuth state or shop", correlationId: c.var.correlationId } },
      403
    );
  }

  const validHmac = await verifyShopifyOAuthCallback(url, c.env.SHOPIFY_API_SECRET);
  if (!validHmac) {
    return c.json(
      { error: { code: ErrorCode.INVALID_SIGNATURE, message: "Invalid OAuth HMAC", correlationId: c.var.correlationId } },
      401
    );
  }

  const tokenRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: c.env.SHOPIFY_API_KEY,
      client_secret: c.env.SHOPIFY_API_SECRET,
      code,
    }),
  });

  if (!tokenRes.ok) {
    return c.json(
      { error: { code: ErrorCode.SERVICE_UNAVAILABLE, message: "Shopify token exchange failed", correlationId: c.var.correlationId } },
      502
    );
  }

  const tokenData = (await tokenRes.json()) as { access_token: string; scope: string };
  const encKey = c.env.TOKEN_ENCRYPTION_KEY ?? "dev-insecure-key-replace-in-prod";
  const encryptedToken = await encryptText(encKey, tokenData.access_token);
  const nowIso = new Date().toISOString();

  let tenant = await c.env.DB.prepare("SELECT id FROM tenants WHERE shop_domain = ?")
    .bind(shop)
    .first<{ id: string }>();

  const slug = shop.replace(".myshopify.com", "").replace(/[^a-z0-9-]/g, "-");
  if (!tenant) {
    const tenantId = crypto.randomUUID();
    await c.env.DB.prepare(
      `INSERT INTO tenants (id, slug, name, shop_domain, state, sender_email, support_email, policy_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`
    )
      .bind(
        tenantId,
        slug,
        slug,
        shop,
        `downloads@${shop}`,
        `support@${shop}`,
        JSON.stringify(DEFAULT_TENANT_POLICY),
        nowIso,
        nowIso
      )
      .run();
    tenant = { id: tenantId };
  } else {
    await c.env.DB.prepare("UPDATE tenants SET state = 'active', updated_at = ? WHERE id = ?")
      .bind(nowIso, tenant.id)
      .run();
  }

  await c.env.DB.prepare(
    `INSERT INTO shopify_app_installations (id, tenant_id, shop_domain, encrypted_access_token, scopes, installed_at, uninstalled_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(shop_domain) DO UPDATE SET
       encrypted_access_token = excluded.encrypted_access_token,
       scopes = excluded.scopes,
       installed_at = excluded.installed_at,
       uninstalled_at = NULL`
  )
    .bind(crypto.randomUUID(), tenant.id, shop, encryptedToken, tokenData.scope, nowIso)
    .run();

  const host = url.searchParams.get("host") ?? "";
  return c.redirect(`${c.env.PUBLIC_BASE_URL}/app?shop=${encodeURIComponent(shop)}&host=${encodeURIComponent(host)}`, 302);
});

/**
 * Embedded Shopify App Bridge API: verified via Shopify Session Token JWT (Authorization: Bearer <token>).
 */
shopifyAppRoutes.get("/api/status", async (c) => {
  const authHeader = c.req.header("authorization");
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
  const claims = await verifyShopifySessionToken(token, c.env.SHOPIFY_API_KEY, c.env.SHOPIFY_API_SECRET);

  if (!claims) {
    return c.json(
      { error: { code: ErrorCode.UNAUTHORIZED, message: "Invalid Shopify session token", correlationId: c.var.correlationId } },
      401
    );
  }

  const tenant = await c.env.DB.prepare(
    `SELECT t.id, t.name, t.shop_domain, t.state,
            (SELECT COUNT(*) FROM products p WHERE p.tenant_id = t.id) AS product_count,
            (SELECT COUNT(*) FROM orders o WHERE o.tenant_id = t.id) AS order_count
     FROM tenants t WHERE t.shop_domain = ?`
  )
    .bind(claims.shopDomain)
    .first();

  if (!tenant) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Store not installed", correlationId: c.var.correlationId } },
      404
    );
  }

  return c.json({ ok: true, shopDomain: claims.shopDomain, tenant });
});

shopifyAppRoutes.post("/api/sync-products", async (c) => {
  const authHeader = c.req.header("authorization");
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
  const claims = await verifyShopifySessionToken(token, c.env.SHOPIFY_API_KEY, c.env.SHOPIFY_API_SECRET);

  if (!claims) {
    return c.json(
      { error: { code: ErrorCode.UNAUTHORIZED, message: "Invalid Shopify session token", correlationId: c.var.correlationId } },
      401
    );
  }

  const install = await c.env.DB.prepare(
    "SELECT tenant_id, encrypted_access_token FROM shopify_app_installations WHERE shop_domain = ? AND uninstalled_at IS NULL"
  )
    .bind(claims.shopDomain)
    .first<{ tenant_id: string; encrypted_access_token: string }>();

  if (!install) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Active Shopify installation not found", correlationId: c.var.correlationId } },
      404
    );
  }

  const encKey = c.env.TOKEN_ENCRYPTION_KEY ?? "dev-insecure-key-replace-in-prod";
  const accessToken = await decryptText(encKey, install.encrypted_access_token);
  const variants = await fetchShopifyVariantsGraphql(claims.shopDomain, accessToken);
  const nowIso = new Date().toISOString();

  if (variants.length > 0) {
    const stmts = variants.map((v) =>
      c.env.DB.prepare(
        `INSERT INTO products (id, tenant_id, external_variant_id, external_product_id, title, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(tenant_id, external_variant_id) DO UPDATE SET
           title = excluded.title,
           external_product_id = excluded.external_product_id,
           updated_at = excluded.updated_at`
      ).bind(crypto.randomUUID(), install.tenant_id, v.variantId, v.productId, v.variantTitle, nowIso, nowIso)
    );
    await c.env.DB.batch(stmts);
  }

  return c.json({ ok: true, syncedCount: variants.length });
});

export function extractShopifyOrderId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("gid://shopify/Order/")) {
    return trimmed.slice("gid://shopify/Order/".length);
  }
  return trimmed;
}

/**
 * Checkout Thank You & Customer Account Order Status UI Extension endpoint.
 * Returns { available: true, portalUrl } ONLY when the order has active (auto-fulfilled) entitlements.
 * Matches Shopify Digital Downloads rule: `Send manually` hides the button on Thank You & Order Status pages.
 */
shopifyAppRoutes.get("/api/order-portal-link", async (c) => {
  const authHeader = c.req.header("authorization");
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
  const claims = await verifyShopifySessionToken(token, c.env.SHOPIFY_API_KEY, c.env.SHOPIFY_API_SECRET);

  if (!claims) {
    return c.json(
      { error: { code: ErrorCode.UNAUTHORIZED, message: "Invalid Shopify session token", correlationId: c.var.correlationId } },
      401
    );
  }

  const rawOrderId = c.req.query("orderId");
  if (!rawOrderId) {
    return c.json({ available: false }, 200);
  }

  const shopifyOrderId = extractShopifyOrderId(rawOrderId);
  const nowIso = new Date().toISOString();

  const order = await c.env.DB.prepare(
    `SELECT o.id, o.tenant_id, o.payment_state
     FROM orders o
     JOIN tenants t ON t.id = o.tenant_id
     WHERE t.shop_domain = ? AND o.shopify_order_id = ?`
  )
    .bind(claims.shopDomain, shopifyOrderId)
    .first<{ id: string; tenant_id: string; payment_state: string }>();

  if (!order || order.payment_state !== "paid") {
    return c.json({ available: false }, 200);
  }

  const activeEnt = await c.env.DB.prepare(
    `SELECT expires_at FROM entitlements
     WHERE tenant_id = ? AND order_id = ? AND state = 'active' AND expires_at > ?
     ORDER BY expires_at DESC LIMIT 1`
  )
    .bind(order.tenant_id, order.id, nowIso)
    .first<{ expires_at: string }>();

  if (!activeEnt) {
    return c.json({ available: false }, 200);
  }

  const rawPortalToken = randomToken(32);
  const tokenHash = await sha256Hex(rawPortalToken);
  await c.env.DB.prepare(
    `INSERT INTO portal_tokens (id, tenant_id, order_id, token_hash, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(crypto.randomUUID(), order.tenant_id, order.id, tokenHash, activeEnt.expires_at, nowIso)
    .run();

  return c.json({
    available: true,
    portalUrl: `${c.env.PUBLIC_BASE_URL}/access/${encodeURIComponent(rawPortalToken)}`,
    expiresAt: activeEnt.expires_at,
  });
});

const merchantCatalog = new Hono<{ Bindings: Env; Variables: AppVariables }>();
merchantCatalog.use("*", async (c, next) => {
  const token = c.req.header("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const claims = await verifyShopifySessionToken(token, c.env.SHOPIFY_API_KEY, c.env.SHOPIFY_API_SECRET);
  const origin = claims && `https://${claims.shopDomain}`;

  if (!claims || claims.iss !== `${origin}/admin` || claims.dest.replace(/\/$/, "") !== origin) {
    return c.json(
      { error: { code: ErrorCode.UNAUTHORIZED, message: "Open Dropstow from Shopify Admin.", correlationId: c.var.correlationId } },
      401
    );
  }

  const install = await c.env.DB.prepare(
    "SELECT tenant_id FROM shopify_app_installations WHERE shop_domain = ? AND uninstalled_at IS NULL"
  ).bind(claims.shopDomain).first<{ tenant_id: string }>();

  if (!install) {
    return c.json(
      { error: { code: ErrorCode.NOT_FOUND, message: "Active Shopify installation not found", correlationId: c.var.correlationId } },
      404
    );
  }

  c.set("tenantId", install.tenant_id);
  c.set("adminIdentity", `shopify:${claims.shopDomain}:${claims.sub}`);
  await next();
});

merchantCatalog.route("/", catalogRoutes);
shopifyAppRoutes.route("/api/catalog", merchantCatalog);
