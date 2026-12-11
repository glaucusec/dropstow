import { Typography } from "@/components/ui/typography";
import * as React from "react";
import { ArrowLeft, RefreshCw, Store } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Form, invalidField } from "@/components/ui/form";
import { Input } from "@/components/ui/input";

interface StoreStatus {
  shopDomain: string;
  tenant: { name: string; state: string; product_count: number; order_count: number };
}

function getBridge() {
  return (window as Window & { shopify?: { idToken?: () => Promise<string> } }).shopify;
}

export function ShopifyApp() {
  const [shopDomain, setShopDomain] = React.useState("");
  const [ready, setReady] = React.useState(false);
  const [embedded, setEmbedded] = React.useState(false);
  const [status, setStatus] = React.useState<StoreStatus | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [syncing, setSyncing] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const loadStore = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const token = await getBridge()?.idToken?.();
      if (!token) throw new Error("Reopen RevSoliq from your Shopify admin to connect this session.");
      const response = await fetch("/shopify/api/status", { headers: { Authorization: `Bearer ${token}` } });
      const data = await response.json();
      if (!response.ok) throw new Error(data?.error?.message ?? "Could not load the connected store.");
      setStatus(data);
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
      const token = await getBridge()?.idToken?.();
      if (!token) throw new Error("Reopen RevSoliq from Shopify admin and try again.");
      const response = await fetch("/shopify/api/sync-products", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data?.error?.message ?? "Products could not be synced.");
      setMessage(`Synced ${data.syncedCount} product variants.`);
      await loadStore();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Products could not be synced.");
    } finally {
      setSyncing(false);
    }
  }

  return (
    <main className="mx-auto max-w-2xl space-y-5 px-4 py-10 sm:px-6 sm:py-12">
      {!embedded && <Button asChild variant="ghost" className="-ml-2"><a href="/"><ArrowLeft aria-hidden="true" /> RevSoliq home</a></Button>}
      <header>
        <Typography as="h1" variant="page">{embedded ? "Digital delivery" : "Connect a Shopify store"}</Typography>
        {!embedded && <p className="mt-2 text-sm text-muted-foreground">Install RevSoliq to deliver files from your Shopify orders.</p>}
      </header>
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      {message && <Alert role="status"><AlertDescription>{message}</AlertDescription></Alert>}
      {embedded ? (
        <Card>
          <CardHeader>
            <CardTitle>{status?.tenant.name ?? "Store connection"}</CardTitle>
            {status && <CardDescription>{status.shopDomain}</CardDescription>}
          </CardHeader>
          <CardContent className="space-y-4">
            {loading && <p role="status" className="text-sm text-muted-foreground">Loading store details…</p>}
            {!loading && !status && <Button variant="outline" onClick={loadStore}>Retry connection</Button>}
            {status && (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-muted-foreground">{status.tenant.product_count} variants · {status.tenant.order_count} orders</p>
                <Button onClick={handleSyncProducts} disabled={syncing || loading}>
                  <RefreshCw size={16} aria-hidden="true" /> {syncing ? "Syncing…" : "Sync products"}
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><Store size={18} aria-hidden="true" /> Store details</CardTitle>
          </CardHeader>
          <CardContent>
            <Form onSave={handleConnectStore} className="space-y-4">
              <Field name="shop" label="Shopify store domain" hint="Use the .myshopify.com address from your store settings.">
                <Input placeholder="your-store.myshopify.com" value={shopDomain} required disabled={!ready}
                  autoCapitalize="none" spellCheck={false} autoComplete="off" inputMode="url"
                  onChange={(event) => setShopDomain(event.target.value)} />
              </Field>
              <Button type="submit" disabled={!ready}>Continue to Shopify</Button>
            </Form>
          </CardContent>
        </Card>
      )}
    </main>
  );
}
