import type { Env } from "../types.js";
import { fromBase64Url } from "./crypto.js";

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
  // Local development convenience only when Access is not configured
  if (env.ENVIRONMENT === "development" && !env.ACCESS_TEAM_DOMAIN && !env.ACCESS_AUDIENCE) {
    return {
      email: "dev-operator@60frames.store",
      sub: "dev-operator",
      aud: ["dev"],
      iss: "local-dev",
      exp: Math.floor(Date.now() / 1000) + 3600,
    };
  }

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
