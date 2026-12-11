import type {
  NormalizedCancel,
  NormalizedPaidOrder,
  NormalizedRefund,
} from "@revsoliq/contracts";

/**
 * Quotes large unquoted integer values on Shopify ID keys before JSON.parse
 * so 64-bit IDs are never truncated by IEEE-754 floats.
 */
export function parseShopifyJsonLossless(rawText: string): Record<string, unknown> {
  const safeText = rawText.replace(
    /("(?:id|order_id|variant_id|product_id|line_item_id|refund_id|customer_id|shop_id)"\s*:\s*)(\d{15,})/g,
    '$1"$2"'
  );
  return JSON.parse(safeText) as Record<string, unknown>;
}

function asStringId(val: unknown): string | null {
  if (typeof val === "string" && val.length > 0) return val;
  if (typeof val === "number" && Number.isFinite(val)) return String(val);
  return null;
}

function parseMinorUnits(price: unknown): number {
  if (typeof price === "number") return Math.round(price * 100);
  if (typeof price === "string") {
    const cleaned = price.trim();
    const match = /^(\d+)(?:\.(\d{1,2}))?/.exec(cleaned);
    if (!match) return 0;
    const whole = parseInt(match[1] ?? "0", 10);
    const frac = (match[2] ?? "0").padEnd(2, "0");
    return whole * 100 + parseInt(frac, 10);
  }
  return 0;
}

export function normalizePaidOrderPayload(raw: Record<string, unknown>): NormalizedPaidOrder | null {
  const shopifyOrderId = asStringId(raw.id);
  if (!shopifyOrderId) return null;

  const displayNumber =
    typeof raw.name === "string" && raw.name.length > 0
      ? raw.name
      : typeof raw.order_number === "number" || typeof raw.order_number === "string"
        ? `#${raw.order_number}`
        : `#${shopifyOrderId}`;

  const rawEmail =
    typeof raw.email === "string" && raw.email.includes("@")
      ? raw.email.trim().toLowerCase()
      : typeof raw.contact_email === "string" && raw.contact_email.includes("@")
        ? raw.contact_email.trim().toLowerCase()
        : null;

  const currency = typeof raw.currency === "string" ? raw.currency.toUpperCase() : "USD";
  const financialStatus =
    typeof raw.financial_status === "string" ? raw.financial_status.toLowerCase() : "paid";
  const test = Boolean(raw.test);

  const rawLines = Array.isArray(raw.line_items) ? raw.line_items : [];
  const lines = rawLines
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const line = item as Record<string, unknown>;
      const shopifyLineId = asStringId(line.id);
      if (!shopifyLineId) return null;
      return {
        shopifyLineId,
        variantId: asStringId(line.variant_id),
        productId: asStringId(line.product_id),
        title: typeof line.title === "string" ? line.title : "Digital Item",
        quantity: typeof line.quantity === "number" ? Math.max(0, Math.floor(line.quantity)) : 1,
        priceMinor: parseMinorUnits(line.price),
      };
    })
    .filter((l): l is NonNullable<typeof l> => l !== null);

  return {
    shopifyOrderId,
    displayNumber,
    email: rawEmail,
    currency,
    financialStatus,
    test,
    lines,
  };
}

export function normalizeRefundPayload(raw: Record<string, unknown>): NormalizedRefund | null {
  const shopifyRefundId = asStringId(raw.id);
  const shopifyOrderId = asStringId(raw.order_id);
  if (!shopifyRefundId || !shopifyOrderId) return null;

  const rawRefundLines = Array.isArray(raw.refund_line_items) ? raw.refund_line_items : [];
  const refundLines = rawRefundLines
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const rli = item as Record<string, unknown>;
      const shopifyLineId = asStringId(rli.line_item_id);
      if (!shopifyLineId) return null;
      return {
        shopifyLineId,
        quantity: typeof rli.quantity === "number" ? Math.max(0, Math.floor(rli.quantity)) : 0,
      };
    })
    .filter((l): l is NonNullable<typeof l> => l !== null);

  return {
    shopifyRefundId,
    shopifyOrderId,
    refundLines,
    fullOrderRefund: refundLines.length === 0,
  };
}

export function normalizeCancelPayload(raw: Record<string, unknown>): NormalizedCancel | null {
  const shopifyOrderId = asStringId(raw.id);
  if (!shopifyOrderId) return null;
  return {
    shopifyOrderId,
    cancelReason: typeof raw.cancel_reason === "string" ? raw.cancel_reason : null,
  };
}

export interface ShopifyProductVariant {
  productId: string;
  productTitle: string;
  variantId: string;
  variantTitle: string;
}

export async function fetchShopifyVariantsGraphql(
  shopDomain: string,
  accessToken: string
): Promise<ShopifyProductVariant[]> {
  const query = `
    query {
      products(first: 50) {
        edges {
          node {
            id
            title
            variants(first: 50) {
              edges {
                node {
                  id
                  title
                }
              }
            }
          }
        }
      }
    }
  `;

  const res = await fetch(`https://${shopDomain}/admin/api/2025-04/graphql.json`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": accessToken,
    },
    body: JSON.stringify({ query }),
  });

  if (!res.ok) {
    throw new Error(`Shopify GraphQL error: ${res.status}`);
  }

  const data = (await res.json()) as {
    data?: {
      products?: {
        edges?: Array<{
          node: {
            id: string;
            title: string;
            variants?: {
              edges?: Array<{ node: { id: string; title: string } }>;
            };
          };
        }>;
      };
    };
  };

  const results: ShopifyProductVariant[] = [];
  for (const pEdge of data.data?.products?.edges ?? []) {
    const p = pEdge.node;
    const productId = p.id.split("/").pop() ?? p.id;
    for (const vEdge of p.variants?.edges ?? []) {
      const v = vEdge.node;
      const variantId = v.id.split("/").pop() ?? v.id;
      results.push({
        productId,
        productTitle: p.title,
        variantId,
        variantTitle: v.title === "Default Title" ? p.title : `${p.title} — ${v.title}`,
      });
    }
  }
  return results;
}
