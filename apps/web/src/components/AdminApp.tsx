import * as React from "react";
import { formatBytes } from "@revsoliq/contracts";
import {
  AlertTriangle,
  CheckCircle2,
  HardDrive,
  Package,
  RefreshCw,
  Send,
  ShieldAlert,
  Upload,
} from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

type TabKey = "overview" | "orders" | "products" | "assets" | "onboarding";

interface AdminMe {
  identity: string;
  role: string;
  deliveryEnabled: boolean;
  tenant: {
    id: string;
    slug: string;
    name: string;
    shop_domain: string;
    state: string;
    sender_email: string;
    support_email: string;
    storage_quota_bytes: number;
  };
}

interface OverviewData {
  totalOrders: number;
  pendingInbox: number;
  outboxByState: Record<string, number>;
  storageUsedBytes: number;
  reviewOrders: Array<{
    id: string;
    display_number: string;
    email: string | null;
    payment_state: string;
    created_at: string;
  }>;
}

interface OrderRow {
  id: string;
  shopify_order_id: string;
  display_number: string;
  email: string | null;
  payment_state: string;
  is_test: number;
  created_at: string;
}

interface OrderDetail {
  order: OrderRow;
  lines: Array<{
    id: string;
    title: string;
    variant_id: string | null;
    purchased_qty: number;
    refunded_qty: number;
    state: string;
  }>;
  entitlements: Array<{
    id: string;
    state: string;
    expires_at: string;
    asset_name: string | null;
    asset_bytes: number | null;
  }>;
  emails: Array<{
    id: string;
    kind: string;
    generation: number;
    state: string;
    attempts: number;
    last_error: string | null;
    created_at: string;
  }>;
}

interface AssetRow {
  id: string;
  display_name: string;
  version: string;
  bytes: number;
  state: string;
  created_at: string;
}

interface ProductRow {
  id: string;
  external_variant_id: string;
  external_product_id: string | null;
  title: string;
  active: number;
}

export function AdminApp() {
  const [tab, setTab] = React.useState<TabKey>("overview");
  const [me, setMe] = React.useState<AdminMe | null>(null);
  const [overview, setOverview] = React.useState<OverviewData | null>(null);
  const [orders, setOrders] = React.useState<OrderRow[]>([]);
  const [selectedOrder, setSelectedOrder] = React.useState<OrderDetail | null>(null);
  const [products, setProducts] = React.useState<ProductRow[]>([]);
  const [assets, setAssets] = React.useState<AssetRow[]>([]);
  const [searchQ, setSearchQ] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);

  // Product form
  const [variantId, setVariantId] = React.useState("");
  const [productTitle, setProductTitle] = React.useState("");
  const [selectedAssetId, setSelectedAssetId] = React.useState("");

  // Upload state
  const [uploadFile, setUploadFile] = React.useState<File | null>(null);
  const [uploadVersion, setUploadVersion] = React.useState("v1.0.0");
  const [uploadProgress, setUploadProgress] = React.useState<number | null>(null);

  const loadAll = React.useCallback(async () => {
    setError(null);
    try {
      const meRes = await fetch("/api/admin/me");
      if (!meRes.ok) {
        const err = await meRes.json().catch(() => null);
        setError(err?.error?.message ?? "Unauthorized: Cloudflare Access session required.");
        return;
      }
      setMe(await meRes.json());

      const [ovRes, ordRes, prodRes, assetRes] = await Promise.all([
        fetch("/api/admin/overview"),
        fetch(`/api/admin/orders?q=${encodeURIComponent(searchQ)}`),
        fetch("/api/admin/products"),
        fetch("/api/admin/assets"),
      ]);

      if (ovRes.ok) setOverview(await ovRes.json());
      if (ordRes.ok) setOrders(((await ordRes.json()) as { orders: OrderRow[] }).orders);
      if (prodRes.ok) setProducts(((await prodRes.json()) as { products: ProductRow[] }).products);
      if (assetRes.ok) setAssets(((await assetRes.json()) as { assets: AssetRow[] }).assets);
    } catch {
      setError("Failed to load admin data.");
    }
  }, [searchQ]);

  React.useEffect(() => {
    loadAll();
  }, [loadAll]);

  async function openOrderDetail(orderId: string) {
    const res = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}`);
    if (res.ok) {
      setSelectedOrder(await res.json());
    }
  }

  async function handleOrderResend(orderId: string) {
    setNotice(null);
    const res = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}/resend`, {
      method: "POST",
      headers: { "X-Requested-With": "fetch" },
    });
    if (res.ok) {
      setNotice("New delivery email queued (existing download limits preserved).");
      await openOrderDetail(orderId);
    } else {
      const data = await res.json().catch(() => null);
      setError(data?.error?.message ?? "Resend failed.");
    }
  }

  async function handleEntitlementAction(
    entitlementId: string,
    action: "extend" | "reset" | "revoke"
  ) {
    const reason = window.prompt(`Enter operator reason for ${action}:`);
    if (!reason || reason.trim().length < 3) return;

    const payload =
      action === "extend"
        ? {
            expiresAt: new Date(Date.now() + 7 * 86400 * 1000).toISOString(),
            reason: reason.trim(),
          }
        : { reason: reason.trim() };

    const res = await fetch(
      `/api/admin/entitlements/${encodeURIComponent(entitlementId)}/${action}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
        },
        body: JSON.stringify(payload),
      }
    );
    if (res.ok && selectedOrder) {
      setNotice(`Entitlement ${action} completed.`);
      await openOrderDetail(selectedOrder.order.id);
    } else {
      const data = await res.json().catch(() => null);
      setError(data?.error?.message ?? `Action ${action} failed.`);
    }
  }

  async function handleSaveProduct(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const res = await fetch("/api/admin/products", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify({
        externalVariantId: variantId.trim(),
        title: productTitle.trim(),
        active: true,
        assetIds: selectedAssetId ? [selectedAssetId] : [],
      }),
    });
    if (res.ok) {
      setVariantId("");
      setProductTitle("");
      setNotice("Product variant mapping saved.");
      await loadAll();
    } else {
      const data = await res.json().catch(() => null);
      setError(data?.error?.message ?? "Could not save product mapping.");
    }
  }

  async function handleMultipartUpload(e: React.FormEvent) {
    e.preventDefault();
    if (!uploadFile) return;
    setError(null);
    setNotice(null);
    setUploadProgress(0);

    const partSize = 64 * 1024 * 1024; // 64 MiB chunks
    const initRes = await fetch("/api/admin/uploads/init", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify({
        displayName: uploadFile.name,
        version: uploadVersion.trim(),
        expectedSize: uploadFile.size,
        contentType: uploadFile.type || "application/octet-stream",
        partSize,
      }),
    });

    if (!initRes.ok) {
      const data = await initRes.json().catch(() => null);
      setError(data?.error?.message ?? "Upload initialization failed.");
      setUploadProgress(null);
      return;
    }

    const { uploadId } = (await initRes.json()) as { uploadId: string };
    const totalParts = Math.max(1, Math.ceil(uploadFile.size / partSize));
    const completedParts: Array<{ partNumber: number; etag: string }> = [];

    try {
      for (let partNumber = 1; partNumber <= totalParts; partNumber++) {
        const start = (partNumber - 1) * partSize;
        const end = Math.min(uploadFile.size, start + partSize);
        const chunk = uploadFile.slice(start, end);

        const signRes = await fetch(`/api/admin/uploads/${encodeURIComponent(uploadId)}/parts`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Requested-With": "fetch",
          },
          body: JSON.stringify({ partNumber }),
        });
        if (!signRes.ok) throw new Error("Failed to sign upload part");
        const { signedUrl } = (await signRes.json()) as { signedUrl: string };

        const putRes = await fetch(signedUrl, {
          method: "PUT",
          body: chunk,
        });
        if (!putRes.ok) throw new Error(`Part ${partNumber} upload failed (${putRes.status})`);

        const etag = putRes.headers.get("etag") ?? putRes.headers.get("ETag") ?? "";
        completedParts.push({ partNumber, etag: etag.replace(/"/g, "") });
        setUploadProgress(Math.round((partNumber / totalParts) * 100));
      }

      const completeRes = await fetch(
        `/api/admin/uploads/${encodeURIComponent(uploadId)}/complete`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Requested-With": "fetch",
          },
          body: JSON.stringify({ parts: completedParts }),
        }
      );
      if (!completeRes.ok) throw new Error("Upload completion check failed");

      setNotice(`Uploaded ${uploadFile.name} (${formatBytes(uploadFile.size)}) to private R2.`);
      setUploadFile(null);
      setUploadProgress(null);
      await loadAll();
    } catch (err) {
      await fetch(`/api/admin/uploads/${encodeURIComponent(uploadId)}/abort`, {
        method: "POST",
        headers: { "X-Requested-With": "fetch" },
      }).catch(() => {});
      setError(err instanceof Error ? err.message : "Upload failed");
      setUploadProgress(null);
    }
  }

  return (
    <div className="mx-auto max-w-6xl px-4 py-8 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b pb-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-bold tracking-tight">RevSoliq Operator Console</h1>
            {me && (
              <Badge variant={me.deliveryEnabled ? "success" : "warning"}>
                {me.deliveryEnabled ? "Live Delivery" : "Shadow Mode"}
              </Badge>
            )}
          </div>
          {me && (
            <p className="text-xs text-muted-foreground mt-1">
              Tenant: <strong>{me.tenant.name}</strong> ({me.tenant.shop_domain}) · Signed in as{" "}
              {me.identity} ({me.role})
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {(["overview", "orders", "products", "assets", "onboarding"] as TabKey[]).map((t) => (
            <Button
              key={t}
              variant={tab === t ? "default" : "outline"}
              size="sm"
              onClick={() => setTab(t)}
              className="capitalize"
            >
              {t}
            </Button>
          ))}
        </div>
      </div>

      {error && <Alert variant="destructive">{error}</Alert>}
      {notice && <Alert>{notice}</Alert>}

      {tab === "overview" && overview && (
        <div className="space-y-6">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Total Orders</CardDescription>
                <CardTitle className="text-2xl">{overview.totalOrders}</CardTitle>
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Pending / Failed Inbox</CardDescription>
                <CardTitle className="text-2xl">{overview.pendingInbox}</CardTitle>
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Emails Sent / Suppressed</CardDescription>
                <CardTitle className="text-2xl">
                  {(overview.outboxByState.sent ?? 0) + (overview.outboxByState.delivered ?? 0)} /{" "}
                  {overview.outboxByState.suppressed ?? 0}
                </CardTitle>
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Private R2 Storage</CardDescription>
                <CardTitle className="text-2xl">
                  {formatBytes(overview.storageUsedBytes)}
                </CardTitle>
              </CardHeader>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-amber-600" />
                Orders Requiring Operator Review
              </CardTitle>
              <CardDescription>
                Missing email, zero-price policy blocks, or unmapped variants.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {overview.reviewOrders.length === 0 ? (
                <p className="text-sm text-muted-foreground">No review exceptions.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Order</TableHead>
                      <TableHead>Email</TableHead>
                      <TableHead>State</TableHead>
                      <TableHead>Created</TableHead>
                      <TableHead></TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {overview.reviewOrders.map((o) => (
                      <TableRow key={o.id}>
                        <TableCell className="font-medium">{o.display_number}</TableCell>
                        <TableCell>{o.email ?? "Missing"}</TableCell>
                        <TableCell>
                          <Badge variant="warning">{o.payment_state}</Badge>
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {new Date(o.created_at).toLocaleString()}
                        </TableCell>
                        <TableCell>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setTab("orders");
                              openOrderDetail(o.id);
                            }}
                          >
                            Inspect
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {tab === "orders" && (
        <div className="grid gap-6 lg:grid-cols-3">
          <Card className="lg:col-span-2">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <CardTitle className="text-base">Orders</CardTitle>
                <div className="flex gap-2">
                  <Input
                    placeholder="Search order # or email..."
                    value={searchQ}
                    onChange={(e) => setSearchQ(e.target.value)}
                    className="w-56"
                  />
                  <Button variant="outline" size="sm" onClick={loadAll}>
                    <RefreshCw className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Order</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>State</TableHead>
                    <TableHead></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {orders.map((o) => (
                    <TableRow key={o.id}>
                      <TableCell className="font-medium">
                        {o.display_number}
                        {o.is_test === 1 && (
                          <Badge variant="outline" className="ml-2">
                            Test
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-xs">{o.email ?? "—"}</TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            o.payment_state === "paid"
                              ? "success"
                              : o.payment_state === "review"
                                ? "warning"
                                : "destructive"
                          }
                        >
                          {o.payment_state}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <Button size="sm" variant="ghost" onClick={() => openOrderDetail(o.id)}>
                          View
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Order Detail</CardTitle>
              <CardDescription>
                {selectedOrder
                  ? `Shopify ID: ${selectedOrder.order.shopify_order_id}`
                  : "Select an order to inspect entitlements and email delivery."}
              </CardDescription>
            </CardHeader>
            {selectedOrder && (
              <CardContent className="space-y-4">
                <div className="flex items-center justify-between">
                  <span className="font-semibold">{selectedOrder.order.display_number}</span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => handleOrderResend(selectedOrder.order.id)}
                  >
                    <Send className="h-3.5 w-3.5" /> Resend Email
                  </Button>
                </div>

                <div className="space-y-2">
                  <p className="text-xs font-semibold uppercase text-muted-foreground">
                    Entitlements
                  </p>
                  {selectedOrder.entitlements.map((ent) => (
                    <div key={ent.id} className="rounded-md border p-3 text-xs space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="font-medium">{ent.asset_name ?? "Asset"}</span>
                        <Badge variant={ent.state === "active" ? "success" : "destructive"}>
                          {ent.state}
                        </Badge>
                      </div>
                      <p className="text-muted-foreground">
                        Expires: {new Date(ent.expires_at).toLocaleString()}
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => handleEntitlementAction(ent.id, "extend")}
                        >
                          +7d Extend
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => handleEntitlementAction(ent.id, "reset")}
                        >
                          Reset Quota
                        </Button>
                        <Button
                          size="sm"
                          variant="destructive"
                          onClick={() => handleEntitlementAction(ent.id, "revoke")}
                        >
                          Revoke
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="space-y-1.5">
                  <p className="text-xs font-semibold uppercase text-muted-foreground">
                    Email Outbox
                  </p>
                  {selectedOrder.emails.map((em) => (
                    <div key={em.id} className="rounded border p-2 text-xs flex justify-between">
                      <span>
                        {em.kind} #{em.generation}
                      </span>
                      <Badge variant="outline">{em.state}</Badge>
                    </div>
                  ))}
                </div>
              </CardContent>
            )}
          </Card>
        </div>
      )}

      {tab === "products" && (
        <div className="grid gap-6 lg:grid-cols-3">
          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <Package className="h-4 w-4" /> Map Shopify Variant
              </CardTitle>
              <CardDescription>
                Preserve variant IDs as exact strings from Shopify Admin.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSaveProduct} className="space-y-3">
                <div>
                  <label className="text-xs font-medium block mb-1">Shopify Variant ID</label>
                  <Input
                    placeholder="e.g. 44819203847123"
                    value={variantId}
                    onChange={(e) => setVariantId(e.target.value)}
                    required
                  />
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1">Product / Pack Title</label>
                  <Input
                    placeholder="60Frames Master Pack (18 GB)"
                    value={productTitle}
                    onChange={(e) => setProductTitle(e.target.value)}
                    required
                  />
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1">Link Ready Asset</label>
                  <select
                    className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
                    value={selectedAssetId}
                    onChange={(e) => setSelectedAssetId(e.target.value)}
                  >
                    <option value="">— Select asset —</option>
                    {assets
                      .filter((a) => a.state === "ready")
                      .map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.display_name} ({a.version})
                        </option>
                      ))}
                  </select>
                </div>
                <Button type="submit" className="w-full">
                  Save Variant Mapping
                </Button>
              </form>
            </CardContent>
          </Card>

          <Card className="lg:col-span-2">
            <CardHeader>
              <CardTitle className="text-base">Registered Variants</CardTitle>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Variant ID</TableHead>
                    <TableHead>Title</TableHead>
                    <TableHead>Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {products.map((p) => (
                    <TableRow key={p.id}>
                      <TableCell className="font-mono text-xs">{p.external_variant_id}</TableCell>
                      <TableCell>{p.title}</TableCell>
                      <TableCell>
                        <Badge variant={p.active ? "success" : "secondary"}>
                          {p.active ? "Active" : "Inactive"}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </div>
      )}

      {tab === "assets" && (
        <div className="grid gap-6 lg:grid-cols-3">
          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <Upload className="h-4 w-4" /> Direct R2 Multipart Upload
              </CardTitle>
              <CardDescription>
                Streams 64 MiB chunks directly to private R2 without buffering in Worker memory.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleMultipartUpload} className="space-y-3">
                <div>
                  <label className="text-xs font-medium block mb-1">Archive File</label>
                  <Input
                    type="file"
                    onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
                    required
                  />
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1">Version Tag</label>
                  <Input
                    value={uploadVersion}
                    onChange={(e) => setUploadVersion(e.target.value)}
                    required
                  />
                </div>
                {uploadProgress !== null && (
                  <div className="space-y-1">
                    <div className="h-2 w-full rounded bg-secondary overflow-hidden">
                      <div
                        className="h-full bg-primary transition-all"
                        style={{ width: `${uploadProgress}%` }}
                      />
                    </div>
                    <p className="text-xs text-muted-foreground">{uploadProgress}% uploaded</p>
                  </div>
                )}
                <Button type="submit" className="w-full" disabled={!uploadFile || uploadProgress !== null}>
                  Start Multipart Upload
                </Button>
              </form>
            </CardContent>
          </Card>

          <Card className="lg:col-span-2">
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <HardDrive className="h-4 w-4" /> Private R2 Asset Registry
              </CardTitle>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead>Version</TableHead>
                    <TableHead>Size</TableHead>
                    <TableHead>State</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {assets.map((a) => (
                    <TableRow key={a.id}>
                      <TableCell className="font-medium">{a.display_name}</TableCell>
                      <TableCell className="font-mono text-xs">{a.version}</TableCell>
                      <TableCell className="text-xs">{formatBytes(a.bytes)}</TableCell>
                      <TableCell>
                        <Badge variant={a.state === "ready" ? "success" : "warning"}>
                          {a.state}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </div>
      )}

      {tab === "onboarding" && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" /> Pilot & Shopify Store Launch Checklist
            </CardTitle>
            <CardDescription>
              Phase 1 supports merchant-configured Shopify webhooks; Phase 8 supports full Shopify App Store OAuth.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <div className="flex items-start gap-2">
              <ShieldAlert className="h-4 w-4 mt-0.5 text-muted-foreground" />
              <div>
                <p className="font-medium">1. Configure Shopify Webhooks</p>
                <p className="text-xs text-muted-foreground">
                  In Shopify Admin → Settings → Notifications → Webhooks, subscribe{" "}
                  <code>orders/paid</code>, <code>orders/cancelled</code>, and{" "}
                  <code>refunds/create</code> to <code>/webhooks/shopify/&lt;endpointId&gt;</code>.
                </p>
              </div>
            </div>
            <div className="flex items-start gap-2">
              <ShieldAlert className="h-4 w-4 mt-0.5 text-muted-foreground" />
              <div>
                <p className="font-medium">2. Verify Resend Sender Domain & R2 Private Bucket</p>
                <p className="text-xs text-muted-foreground">
                  Ensure SPF/DKIM/DMARC are verified on your sending domain and R2 public access is disabled.
                </p>
              </div>
            </div>
            <div className="flex items-start gap-2">
              <ShieldAlert className="h-4 w-4 mt-0.5 text-muted-foreground" />
              <div>
                <p className="font-medium">3. Shadow Mode → Cutover</p>
                <p className="text-xs text-muted-foreground">
                  Keep <code>DELIVERY_ENABLED=false</code> while comparing against Fileflare, then flip to{" "}
                  <code>true</code> at cutover.
                </p>
              </div>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
