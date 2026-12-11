import type { Env } from "../types.js";
import { constantTimeEqualHex, fromBase64Url, sha256Hex, toBase64Url } from "./crypto.js";

const encoder = new TextEncoder();

export async function constantTimeSecretMatch(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  return constantTimeEqualHex(ha, hb);
}

export async function signAdminSessionToken(
  secret: string,
  email: string,
  sessionId: string,
  ttlSeconds = 12 * 3600
): Promise<string> {
  if (!secret) {
    throw new Error("Admin session signing key is required");
  }
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payloadB64 = toBase64Url(
    encoder.encode(JSON.stringify({ email: email.toLowerCase(), jti: sessionId, exp }))
  );
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payloadB64));
  return `${payloadB64}.${toBase64Url(new Uint8Array(sig))}`;
}

export async function verifyAdminSessionToken(
  secret: string | null | undefined,
  token: string | undefined
): Promise<{ email: string; sessionId: string } | null> {
  if (!secret || !token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts as [string, string];

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );

  let sigBytes: Uint8Array<ArrayBuffer>;
  try {
    sigBytes = fromBase64Url(sigB64);
  } catch {
    return null;
  }

  const valid = await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(payloadB64));
  if (!valid) return null;

  try {
    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64))) as {
      email?: string;
      jti?: string;
      exp?: number;
    };
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.email || !payload.jti || !payload.exp || payload.exp <= nowSec) return null;
    return { email: payload.email.toLowerCase(), sessionId: payload.jti };
  } catch {
    return null;
  }
}

interface JwkKey extends JsonWebKey {
  kid?: string;
}

interface JwksCacheEntry {
  keys: JwkKey[];
  fetchedAt: number;
}

const jwksCache = new Map<string, JwksCacheEntry>();
const JWKS_TTL_MS = 5 * 60 * 1000;

async function fetchJwks(teamDomain: string): Promise<JwkKey[]> {
  const cached = jwksCache.get(teamDomain);
  if (cached && Date.now() - cached.fetchedAt < JWKS_TTL_MS) {
    return cached.keys;
  }
  const url = `https://${teamDomain}/cdn-cgi/access/certs`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch Access JWKS: ${res.status}`);
  }
  const data = (await res.json()) as { keys?: JwkKey[] };
  const keys = data.keys ?? [];
  jwksCache.set(teamDomain, { keys, fetchedAt: Date.now() });
  return keys;
}

export interface AccessClaims {
  email: string;
  sub: string;
  aud: string[];
  iss: string;
  exp: number;
}

export async function verifyCloudflareAccessJwt(
  jwt: string | undefined,
  env: Env
): Promise<AccessClaims | null> {
  if (!jwt || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUDIENCE) {
    return null;
  }

  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  let header: { alg?: string; kid?: string };
  let payload: {
    email?: string;
    sub?: string;
    aud?: string | string[];
    iss?: string;
    exp?: number;
    nbf?: number;
  };

  try {
    header = JSON.parse(new TextDecoder().decode(fromBase64Url(headerB64)));
    payload = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
  } catch {
    return null;
  }

  if (header.alg !== "RS256" || !header.kid) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp <= nowSec) return null;
  if (payload.nbf && payload.nbf > nowSec + 30) return null;

  const expectedIssuer = `https://${env.ACCESS_TEAM_DOMAIN}`;
  if (payload.iss !== expectedIssuer) return null;

  const audiences = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
  if (!audiences.includes(env.ACCESS_AUDIENCE)) return null;
  if (!payload.email || !payload.sub) return null;

  const keys = await fetchJwks(env.ACCESS_TEAM_DOMAIN);
  const matchingKey = keys.find((k) => k.kid === header.kid);
  if (!matchingKey) return null;

  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    matchingKey,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );

  const signedData = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signature = fromBase64Url(sigB64);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, signature, signedData);
  if (!valid) return null;

  return {
    email: payload.email.toLowerCase(),
    sub: payload.sub,
    aud: audiences,
    iss: payload.iss,
    exp: payload.exp,
  };
}
