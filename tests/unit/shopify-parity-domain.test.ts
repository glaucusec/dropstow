import { describe, expect, it } from "vitest";
import {
  CreateExternalAssetSchema,
  CreateProductMappingSchema,
  EmailTemplateSchema,
  ReplaceAssetSchema,
} from "../../packages/contracts/src/index.js";
import { resolveMaxSessions } from "../../apps/worker/src/domain/orders.js";

describe("Shopify Digital Downloads parity contracts & domain", () => {
  it("resolves access_limit semantics (0 = unlimited, null = tenant default, N = cap)", () => {
    expect(resolveMaxSessions(0, 3)).toBeNull();
    expect(resolveMaxSessions(null, 3)).toBe(3);
    expect(resolveMaxSessions(5, 3)).toBe(5);
  });

  it("validates per-variant deliveryMode, accessLimit, and up to 50 assets", () => {
    const valid = CreateProductMappingSchema.safeParse({
      externalVariantId: "44819203847123",
      title: "60Frames 18GB Pack",
      deliveryMode: "manual",
      accessLimit: 0,
      expiryDaysOverride: 30,
      assetIds: ["asset-1", "asset-2"],
    });
    expect(valid.success).toBe(true);

    const tooManyAssets = CreateProductMappingSchema.safeParse({
      externalVariantId: "44819203847123",
      title: "Too many",
      assetIds: Array.from({ length: 51 }, (_, i) => `a-${i}`),
    });
    expect(tooManyAssets.success).toBe(false);
  });

  it("requires https:// for external URL assets", () => {
    expect(
      CreateExternalAssetSchema.safeParse({
        displayName: "Notion Guide",
        externalUrl: "https://notion.so/guide-123",
      }).success
    ).toBe(true);

    expect(
      CreateExternalAssetSchema.safeParse({
        displayName: "Insecure",
        externalUrl: "http://example.com/file.zip",
      }).success
    ).toBe(false);
  });

  it("validates email template and asset replacement payloads", () => {
    expect(
      EmailTemplateSchema.safeParse({
        subject: "Your {{shop_name}} download ({{order_number}})",
        heading: "Files ready",
        bodyText: "Download here: {{download_url}}",
      }).success
    ).toBe(true);

    expect(
      ReplaceAssetSchema.safeParse({
        newAssetId: "asset-v2",
        applyToExistingOrders: true,
      }).success
    ).toBe(true);
  });
});
