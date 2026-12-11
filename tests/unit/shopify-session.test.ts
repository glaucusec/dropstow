import { describe, expect, it } from "vitest";
import { extractShopifyOrderId } from "../../apps/worker/src/routes/shopify-app.js";
import { verifyShopifySessionToken } from "../../apps/worker/src/security/shopify-session.js";

function toBase64Url(input: string): string {
  return btoa(input).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signJwt(payload: Record<string, unknown>, secret: string): Promise<string> {
  const header = toBase64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = toBase64Url(JSON.stringify(payload));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${header}.${body}`));
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `${header}.${body}.${sigB64}`;
}

describe("Shopify Checkout & App Bridge session verification", () => {
  it("extracts numeric Shopify order IDs from GIDs", () => {
    expect(extractShopifyOrderId("gid://shopify/Order/5551234567890")).toBe("5551234567890");
    expect(extractShopifyOrderId("5551234567890")).toBe("5551234567890");
  });

  it("verifies valid HS256 Shopify session tokens and rejects tampered/expired tokens", async () => {
    const apiKey = "client_123";
    const apiSecret = "secret_456";
    const now = Math.floor(Date.now() / 1000);

    const validJwt = await signJwt(
      {
        iss: "https://demo-store.myshopify.com/admin",
        dest: "https://demo-store.myshopify.com",
        aud: apiKey,
        sub: "42",
        exp: now + 300,
        nbf: now - 5,
      },
      apiSecret
    );

    const claims = await verifyShopifySessionToken(validJwt, apiKey, apiSecret);
    expect(claims).not.toBeNull();
    expect(claims!.shopDomain).toBe("demo-store.myshopify.com");

    // Wrong secret
    expect(await verifyShopifySessionToken(validJwt, apiKey, "wrong_secret")).toBeNull();

    // Expired
    const expiredJwt = await signJwt(
      {
        iss: "https://demo-store.myshopify.com/admin",
        dest: "https://demo-store.myshopify.com",
        aud: apiKey,
        sub: "42",
        exp: now - 10,
      },
      apiSecret
    );
    expect(await verifyShopifySessionToken(expiredJwt, apiKey, apiSecret)).toBeNull();
  });
});
