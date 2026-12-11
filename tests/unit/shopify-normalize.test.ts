import { describe, expect, it } from "vitest";
import {
  normalizeCancelPayload,
  normalizePaidOrderPayload,
  normalizeRefundPayload,
  parseShopifyJsonLossless,
} from "../../apps/worker/src/integrations/shopify.js";

describe("integrations/shopify", () => {
  it("preserves large >53-bit numeric Shopify IDs as exact strings", () => {
    const raw = `{"id": 9007199254740993123, "name": "#1042", "email": "TEST@Example.com", "currency": "usd", "financial_status": "paid", "line_items": [{"id": 9007199254740999999, "variant_id": 44819203847123456, "product_id": 88192038471234567, "title": "60Frames Pack", "quantity": 1, "price": "49.99"}]}`;
    const parsed = parseShopifyJsonLossless(raw);
    const order = normalizePaidOrderPayload(parsed);

    expect(order).not.toBeNull();
    expect(order!.shopifyOrderId).toBe("9007199254740993123");
    expect(order!.email).toBe("test@example.com");
    expect(order!.currency).toBe("USD");
    expect(order!.lines[0]!.shopifyLineId).toBe("9007199254740999999");
    expect(order!.lines[0]!.variantId).toBe("44819203847123456");
    expect(order!.lines[0]!.priceMinor).toBe(4999);
  });

  it("normalizes refunds and cancellations", () => {
    const refund = normalizeRefundPayload({
      id: 777111222,
      order_id: 555666777,
      refund_line_items: [{ line_item_id: 111222333, quantity: 1 }],
    });
    expect(refund).toEqual({
      shopifyRefundId: "777111222",
      shopifyOrderId: "555666777",
      refundLines: [{ shopifyLineId: "111222333", quantity: 1 }],
      fullOrderRefund: false,
    });

    const cancel = normalizeCancelPayload({
      id: 555666777,
      cancel_reason: "fraud",
    });
    expect(cancel).toEqual({
      shopifyOrderId: "555666777",
      cancelReason: "fraud",
    });
  });
});
