import { describe, expect, it } from "vitest";
import {
  constantTimeEqualHex,
  decryptText,
  encryptText,
  generateOtpCode,
  hmacOtp,
  randomToken,
  sha256Hex,
  verifyShopifyHmac,
} from "../../apps/worker/src/security/crypto.js";

describe("security/crypto", () => {
  it("generates 6-digit OTPs and verifies HMAC-OTP", async () => {
    const code = generateOtpCode();
    expect(code).toMatch(/^\d{6}$/);

    const mac1 = await hmacOtp("pepper-secret", "order-123", code);
    const mac2 = await hmacOtp("pepper-secret", "order-123", code);
    const macWrong = await hmacOtp("pepper-secret", "order-123", "000000");

    expect(constantTimeEqualHex(mac1, mac2)).toBe(true);
    if (code !== "000000") {
      expect(constantTimeEqualHex(mac1, macWrong)).toBe(false);
    }
  });

  it("encrypts and decrypts transient payloads with AES-GCM", async () => {
    const key = "test-encryption-key-32-bytes-long";
    const plaintext = JSON.stringify({ portalToken: randomToken(32) });
    const cipher = await encryptText(key, plaintext);
    expect(cipher).not.toContain("portalToken");
    const decrypted = await decryptText(key, cipher);
    expect(decrypted).toBe(plaintext);
  });

  it("verifies Shopify webhook HMAC-SHA256 over raw bytes", async () => {
    const secret = "shpss_test_secret";
    const body = new TextEncoder().encode('{"id":12345,"email":"buyer@example.com"}');
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const sig = await crypto.subtle.sign("HMAC", key, body);
    const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)));

    expect(await verifyShopifyHmac(secret, body.buffer, b64)).toBe(true);
    expect(await verifyShopifyHmac(secret, body.buffer, "invalid==")).toBe(false);

    // Mutated byte must fail
    const mutated = new TextEncoder().encode('{"id":12346,"email":"buyer@example.com"}');
    expect(await verifyShopifyHmac(secret, mutated.buffer, b64)).toBe(false);
  });

  it("hashes tokens deterministically with SHA-256", async () => {
    const t = randomToken(32);
    const h1 = await sha256Hex(t);
    const h2 = await sha256Hex(t);
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(64);
  });
});
