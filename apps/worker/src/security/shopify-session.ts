import { fromBase64Url, verifyShopifyHmacHex } from "./crypto.js";

export interface ShopifySessionTokenClaims {
  iss: string;
  dest: string;
  aud: string;
  sub: string;
  exp: number;
  nbf: number;
  shopDomain: string;
}

/**
 * Verifies a Shopify App Bridge session token (JWT signed with HS256 using SHOPIFY_API_SECRET).
 * Used for embedded Shopify Admin UI routes when published as a public/custom Shopify App.
 */
export async function verifyShopifySessionToken(
  token: string | undefined,
  apiKey: string | undefined,
  apiSecret: string | undefined
): Promise<ShopifySessionTokenClaims | null> {
  if (!token || !apiKey || !apiSecret) return null;

  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  let header: { alg?: string };
  let payload: {
    iss?: string;
    dest?: string;
    aud?: string;
    sub?: string;
    exp?: number;
    nbf?: number;
  };
  try {
    header = JSON.parse(new TextDecoder().decode(fromBase64Url(headerB64)));
    payload = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
  } catch {
    return null;
  }

  if (header.alg !== "HS256") return null;
  if (payload.aud !== apiKey) return null;

  const now = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp <= now) return null;
  if (payload.nbf && payload.nbf > now + 30) return null;
  if (!payload.dest || !payload.iss || !payload.sub) return null;

  let shopDomain: string;
  try {
    const destUrl = new URL(payload.dest);
    if (!destUrl.hostname.endsWith(".myshopify.com")) return null;
    shopDomain = destUrl.hostname.toLowerCase();
  } catch {
    return null;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(apiSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    fromBase64Url(sigB64),
    new TextEncoder().encode(`${headerB64}.${payloadB64}`)
  );
  if (!valid) return null;

  return {
    iss: payload.iss,
    dest: payload.dest,
    aud: payload.aud,
    sub: payload.sub,
    exp: payload.exp,
    nbf: payload.nbf ?? now,
    shopDomain,
  };
}

/**
 * Verifies Shopify OAuth callback query parameters using HMAC-SHA256.
 */
export async function verifyShopifyOAuthCallback(
  url: URL,
  apiSecret: string | undefined
): Promise<boolean> {
  if (!apiSecret) return false;
  const hmac = url.searchParams.get("hmac");
  if (!hmac) return false;

  const entries: Array<[string, string]> = [];
  url.searchParams.forEach((value, key) => {
    if (key !== "hmac" && key !== "signature") {
      entries.push([key, value]);
    }
  });
  entries.sort(([a], [b]) => a.localeCompare(b));
  const message = entries.map(([k, v]) => `${k}=${v}`).join("&");
  return verifyShopifyHmacHex(apiSecret, message, hmac);
}
