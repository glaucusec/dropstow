import { constantTimeEqualHex } from "../security/crypto.js";

export interface SendEmailRequest {
  apiKey: string;
  from: string;
  to: string;
  replyTo: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
}

export interface SendEmailResult {
  providerId: string;
}

export async function sendResendEmail(req: SendEmailRequest): Promise<SendEmailResult> {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${req.apiKey}`,
      "Content-Type": "application/json",
      "Idempotency-Key": req.idempotencyKey,
    },
    body: JSON.stringify({
      from: req.from,
      to: [req.to],
      reply_to: req.replyTo,
      subject: req.subject,
      html: req.html,
      text: req.text,
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Resend API error ${res.status}: ${body.slice(0, 300)}`);
  }

  const data = (await res.json()) as { id?: string };
  if (!data.id) {
    throw new Error("Resend API returned 2xx without message id");
  }
  return { providerId: data.id };
}

/**
 * Verifies Svix/Resend webhook signature:
 * signedContent = `${svixId}.${svixTimestamp}.${rawBody}`
 * secret format: `whsec_<base64>`
 */
export async function verifyResendWebhookSignature(
  secret: string | undefined,
  headers: {
    svixId: string | undefined;
    svixTimestamp: string | undefined;
    svixSignature: string | undefined;
  },
  rawBody: string
): Promise<boolean> {
  if (!secret || !headers.svixId || !headers.svixTimestamp || !headers.svixSignature) {
    return false;
  }

  const tsNum = Number(headers.svixTimestamp);
  if (!Number.isFinite(tsNum)) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - tsNum) > 300) return false;

  const rawSecret = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  let secretBytes: Uint8Array<ArrayBuffer>;
  try {
    const bin = atob(rawSecret);
    secretBytes = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) secretBytes[i] = bin.charCodeAt(i);
  } catch {
    return false;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signedPayload = `${headers.svixId}.${headers.svixTimestamp}.${rawBody}`;
  const sigBuffer = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signedPayload));
  const sigBytes = new Uint8Array(sigBuffer);
  let binary = "";
  for (const b of sigBytes) binary += String.fromCharCode(b);
  const expectedB64 = btoa(binary);

  const candidates = headers.svixSignature.split(" ");
  for (const c of candidates) {
    const [, value] = c.split(",");
    if (value && constantTimeEqualHex(value, expectedB64)) {
      return true;
    }
  }
  return false;
}
