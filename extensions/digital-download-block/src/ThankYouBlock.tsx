import { useEffect, useState } from "react";
import {
  Banner,
  BlockStack,
  Button,
  Text,
  reactExtension,
  useApi,
  useOrder,
} from "@shopify/ui-extensions-react/checkout";

const API_BASE = "https://downloads.60frames.store";

function DigitalDownloadBlock() {
  const { sessionToken } = useApi();
  const order = useOrder();
  const [portalUrl, setPortalUrl] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function checkAvailability() {
      if (!order?.id) return;
      try {
        const token = await sessionToken.get();
        const res = await fetch(
          `${API_BASE}/shopify/api/order-portal-link?orderId=${encodeURIComponent(order.id)}`,
          {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }
        );
        if (!res.ok) return;
        const data = (await res.json()) as { available?: boolean; portalUrl?: string };
        if (!cancelled && data.available && data.portalUrl) {
          setPortalUrl(data.portalUrl);
        }
      } catch {
        // Silent fallback: customer still receives delivery email
      }
    }
    checkAvailability();
    return () => {
      cancelled = true;
    };
  }, [order?.id, sessionToken]);

  if (!portalUrl) {
    return null;
  }

  return (
    <Banner status="success" title="Your digital files are ready">
      <BlockStack spacing="tight">
        <Text>
          Open the secure download portal to verify your email and access your files.
        </Text>
        <Button to={portalUrl}>Download your files</Button>
      </BlockStack>
    </Banner>
  );
}

export default reactExtension("purchase.thank-you.block.render", () => (
  <DigitalDownloadBlock />
));
