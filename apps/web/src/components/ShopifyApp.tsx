import { ShopifyCatalog } from "@/components/ShopifyCatalog";
import { shopifyAppRequest } from "@/lib/shopify-app-api";
import { Typography } from "@/components/ui/typography";
import * as React from "react";
import { ArrowLeft, Store } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Form, invalidField } from "@/components/ui/form";
import { Input } from "@/components/ui/input";

interface StoreStatus {
  shopDomain: string;
  tenant: { name: string; state: string; product_count: number; order_count: number };
}

export function ShopifyApp() {
  const [shopDomain, setShopDomain] = React.useState("");
  const [ready, setReady] = React.useState(false);
  const [embedded, setEmbedded] = React.useState(false);
  const [status, setStatus] = React.useState<StoreStatus | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [catalogRevision, setCatalogRevision] = React.useState(0);
  const [syncing, setSyncing] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const loadStore = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setStatus(await shopifyAppRequest<StoreStatus>("/status"));
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not load the connected store.");
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setShopDomain(params.get("shop") ?? "");
    const inShopify = window.parent !== window && Boolean(params.get("host"));
    setEmbedded(inShopify);
    setReady(true);
    if (inShopify) void loadStore();
  }, [loadStore]);

  async function handleConnectStore() {
    const domain = shopDomain.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(domain)) {
      invalidField("shop", "Enter your store’s .myshopify.com domain.");
    }
    window.location.assign(`/shopify/auth?shop=${encodeURIComponent(domain)}`);
  }

  async function handleSyncProducts() {
    setError(null);
    setMessage(null);
    setSyncing(true);
    try {
      const data = await shopifyAppRequest<{ syncedCount: number }>("/sync-products", "POST");
      setMessage(`Synced ${data.syncedCount} product variants.`);
      setCatalogRevision((revision) => revision + 1);
      await loadStore();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Products could not be synced.");
    } finally {
      setSyncing(false);
    }
  }

  if (!ready) return <main className="mx-auto max-w-2xl px-4 py-10" role="status">Loading Dropstow…</main>;

  if (embedded) {
    return (
      <main>
        <s-page heading="Digital delivery">
          {error && <s-banner tone="critical" heading="Store request failed">{error}</s-banner>}
          {message && <s-banner tone="success" heading="Products synced">{message}</s-banner>}
          <s-section heading="Store connection">
            {status ? (
              <s-stack gap="base">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <s-stack gap="small">
                    <s-heading>{status.tenant.name}</s-heading>
                    <s-text color="subdued">{status.shopDomain}</s-text>
                  </s-stack>
                  <s-button variant="primary" loading={syncing} disabled={syncing || loading}
                    onClick={handleSyncProducts}>
                    Sync products
                  </s-button>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <s-box padding="base" background="subdued" borderRadius="base">
                    <s-stack gap="small">
                      <s-text color="subdued">Product variants</s-text>
                      <s-heading>{status.tenant.product_count.toLocaleString()}</s-heading>
                    </s-stack>
                  </s-box>
                  <s-box padding="base" background="subdued" borderRadius="base">
                    <s-stack gap="small">
                      <s-text color="subdued">Orders</s-text>
                      <s-heading>{status.tenant.order_count.toLocaleString()}</s-heading>
                    </s-stack>
                  </s-box>
                </div>
              </s-stack>
            ) : loading ? (
              <s-stack direction="inline" alignItems="center" gap="small">
                <s-spinner accessibilityLabel="Loading store details" />
                <s-text>Loading store details…</s-text>
              </s-stack>
            ) : (
              <s-button onClick={loadStore}>Retry connection</s-button>
            )}
          </s-section>
          {status && <ShopifyCatalog revision={catalogRevision} />}
        </s-page>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-lg space-y-5 px-4 py-10 sm:px-6 sm:py-16">
      <Button asChild variant="ghost" className="-ml-2"><a href="/"><ArrowLeft aria-hidden="true" /> Dropstow home</a></Button>
      <header>
        <Typography as="h1" variant="page">Connect a Shopify store</Typography>
        <p className="mt-2 text-sm text-muted-foreground">Install Dropstow to deliver files from your Shopify orders.</p>
      </header>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Store size={18} aria-hidden="true" /> Store details</CardTitle>
        </CardHeader>
        <CardContent>
          <Form onSave={handleConnectStore} className="space-y-4">
            <Field name="shop" label="Shopify store domain" hint="Use the .myshopify.com address from your store settings.">
              <Input placeholder="your-store.myshopify.com" value={shopDomain} required
                autoCapitalize="none" spellCheck={false} autoComplete="off" inputMode="url"
                onChange={(event) => setShopDomain(event.target.value)} />
            </Field>
            <Button type="submit">Continue to Shopify</Button>
          </Form>
        </CardContent>
      </Card>
    </main>
  );
}
