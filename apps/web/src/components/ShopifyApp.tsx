import * as React from "react";
import { RefreshCw, Store } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

export function ShopifyApp() {
  const [shopDomain, setShopDomain] = React.useState("");
  const [status, setStatus] = React.useState<{
    shopDomain: string;
    tenant: { name: string; state: string; product_count: number; order_count: number };
  } | null>(null);
  const [message, setMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const shop = params.get("shop");
    if (shop) setShopDomain(shop);
  }, []);

  async function handleConnectStore(e: React.FormEvent) {
    e.preventDefault();
    if (!shopDomain.trim()) return;
    window.location.href = `/shopify/auth?shop=${encodeURIComponent(shopDomain.trim())}`;
  }

  async function handleSyncProducts() {
    setError(null);
    setMessage(null);
    // In embedded Shopify Admin, App Bridge provides window.shopify.idToken()
    const shopifyGlobal = (window as unknown as { shopify?: { idToken?: () => Promise<string> } }).shopify;
    const token = shopifyGlobal?.idToken ? await shopifyGlobal.idToken() : "";
    if (!token) {
      setError("Open this page inside Shopify Admin (App Bridge) to sync via session token.");
      return;
    }

    const res = await fetch("/shopify/api/sync-products", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data?.error?.message ?? "Sync failed");
    } else {
      setMessage(`Synced ${data.syncedCount} variants from Shopify GraphQL Admin API.`);
    }
  }

  return (
    <div className="mx-auto max-w-2xl px-4 py-12 space-y-6">
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle className="flex items-center gap-2">
              <Store className="h-5 w-5" /> RevSoliq for Shopify
            </CardTitle>
            <Badge variant="outline">App Store Ready</Badge>
          </div>
          <CardDescription>
            Connect your Shopify store via OAuth to sync products and automate large-file delivery.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {error && <Alert variant="destructive">{error}</Alert>}
          {message && <Alert>{message}</Alert>}

          <form onSubmit={handleConnectStore} className="flex gap-2">
            <Input
              placeholder="your-store.myshopify.com"
              value={shopDomain}
              onChange={(e) => setShopDomain(e.target.value)}
              required
            />
            <Button type="submit">Install / Connect</Button>
          </form>

          {status ? (
            <div className="rounded-lg border p-4 text-sm space-y-2">
              <p>
                Connected to <strong>{status.shopDomain}</strong> ({status.tenant.state})
              </p>
              <p className="text-xs text-muted-foreground">
                {status.tenant.product_count} mapped variants · {status.tenant.order_count} orders
              </p>
            </div>
          ) : null}

          <div className="pt-2 border-t flex items-center justify-between">
            <span className="text-xs text-muted-foreground">
              Embedded in Shopify Admin? Sync variants directly:
            </span>
            <Button variant="outline" size="sm" onClick={handleSyncProducts}>
              <RefreshCw className="h-3.5 w-3.5" /> Sync Shopify Products
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
