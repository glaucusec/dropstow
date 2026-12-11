const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(str: string): Uint8Array<ArrayBuffer> {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export function generateOtpCode(): string {
  const buf = new Uint32Array(1);
  // Rejection sampling to avoid modulo bias for 6-digit codes (0..999999)
  const limit = Math.floor(0x100000000 / 1_000_000) * 1_000_000;
  while (true) {
    crypto.getRandomValues(buf);
    const val = buf[0]!;
    if (val < limit) {
      return String(val % 1_000_000).padStart(6, "0");
    }
  }
}

export async function sha256Hex(input: string | Uint8Array | ArrayBuffer): Promise<string> {
  const data =
    typeof input === "string"
      ? encoder.encode(input)
      : input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : input;
  const digest = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return toHex(new Uint8Array(digest));
}

export async function verifyShopifyHmac(
  secret: string,
  rawBody: ArrayBuffer,
  headerHmacBase64: string | undefined
): Promise<boolean> {
  if (!secret || !headerHmacBase64) return false;
  let signatureBytes: Uint8Array<ArrayBuffer>;
  try {
    const binary = atob(headerHmacBase64.trim());
    signatureBytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) {
      signatureBytes[i] = binary.charCodeAt(i);
    }
  } catch {
    return false;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  return crypto.subtle.verify("HMAC", key, signatureBytes, rawBody);
}

export async function verifyShopifyHmacHex(
  secret: string,
  message: string,
  headerHmacHex: string | undefined
): Promise<boolean> {
  if (!secret || !headerHmacHex || !/^[a-fA-F0-9]{64}$/.test(headerHmacHex)) return false;
  const sigBytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    sigBytes[i] = parseInt(headerHmacHex.slice(i * 2, i * 2 + 2), 16);
  }
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  return crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(message));
}

export async function hmacOtp(pepper: string, orderId: string, code: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(pepper),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(`${orderId}:${code}`));
  return toHex(new Uint8Array(sig));
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function importAesKey(keyMaterial: string): Promise<CryptoKey> {
  // Derive a 256-bit AES-GCM key from the provided secret string via SHA-256
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(keyMaterial));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptText(keyMaterial: string, plaintext: string): Promise<string> {
  const key = await importAesKey(keyMaterial);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoder.encode(plaintext)
  );
  return `${toBase64Url(iv)}.${toBase64Url(new Uint8Array(encrypted))}`;
}

export async function decryptText(keyMaterial: string, ciphertext: string): Promise<string> {
  const [ivPart, dataPart] = ciphertext.split(".");
  if (!ivPart || !dataPart) {
    throw new Error("Invalid ciphertext format");
  }
  const key = await importAesKey(keyMaterial);
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64Url(ivPart) },
    key,
    fromBase64Url(dataPart)
  );
  return decoder.decode(decrypted);
}
