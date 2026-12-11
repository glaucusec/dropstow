import * as React from "react";
import { formatBytes } from "@revsoliq/contracts";
import {
  AlertTriangle,
  CheckCircle2,
  HardDrive,
  Link2,
  Mail,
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

type TabKey = "overview" | "orders" | "products" | "assets" | "settings" | "onboarding";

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
  kind?: string;
  display_name: string;
  version: string;
  external_url?: string | null;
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
  delivery_mode?: "auto" | "manual";
  access_limit?: number | null;
}

interface ProductMappingRow {
  product_id: string;
  asset_id: string;
  display_name: string;
  version: string;
  bytes: number;
  state: string;
}

interface InboxRow {
  id: string;
  topic: string;
  event_key: string;
  state: string;
  attempts: number;
  last_error: string | null;
  received_at: string;
}

interface PolicyState {
  entitlementExpiryDays: number;
  maxDownloadSessionsPerAsset: number;
  allowZeroPriceOrders: boolean;
  grantPerQuantity: boolean;
}

interface EmailTemplateState {
  subject: string;
  heading: string;
  bodyText: string;
  buttonText: string;
}

export function AdminApp() {
  const [tab, setTab] = React.useState<TabKey>("overview");
  const [me, setMe] = React.useState<AdminMe | null>(null);
  const [overview, setOverview] = React.useState<OverviewData | null>(null);
  const [orders, setOrders] = React.useState<OrderRow[]>([]);
  const [selectedOrder, setSelectedOrder] = React.useState<OrderDetail | null>(null);
  const [products, setProducts] = React.useState<ProductRow[]>([]);
  const [productMappings, setProductMappings] = React.useState<ProductMappingRow[]>([]);
  const [inboxRows, setInboxRows] = React.useState<InboxRow[]>([]);
  const [assets, setAssets] = React.useState<AssetRow[]>([]);
  const [searchQ, setSearchQ] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);

  // Product form (Shopify Digital Downloads parity)
  const [variantId, setVariantId] = React.useState("");
  const [productTitle, setProductTitle] = React.useState("");
  const [deliveryMode, setDeliveryMode] = React.useState<"auto" | "manual">("auto");
  const [limitMode, setLimitMode] = React.useState<"default" | "unlimited" | "custom">("unlimited");
  const [customLimit, setCustomLimit] = React.useState("3");
  const [selectedAssetIds, setSelectedAssetIds] = React.useState<string[]>([]);

  // External link asset form
  const [extName, setExtName] = React.useState("");
  const [extUrl, setExtUrl] = React.useState("");

  // Replace asset state
  const [replaceSourceId, setReplaceSourceId] = React.useState<string | null>(null);
  const [replaceTargetId, setReplaceTargetId] = React.useState("");
  const [applyToExistingOrders, setApplyToExistingOrders] = React.useState(true);

  // Store policy settings
  const [policy, setPolicy] = React.useState<PolicyState>({
    entitlementExpiryDays: 7,
    maxDownloadSessionsPerAsset: 3,
    allowZeroPriceOrders: true,
    grantPerQuantity: false,
  });

  // Email template settings
  const [emailTpl, setEmailTpl] = React.useState<EmailTemplateState>({
    subject: "Your {{shop_name}} digital download ({{order_number}})",
    heading: "Your digital files are ready",
    bodyText:
      "Thank you for order {{order_number}}. Use the secure download portal below to verify your email and access your files.",
    buttonText: "Open Download Portal",
  });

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

      const [ovRes, ordRes, prodRes, assetRes, tplRes, polRes, inbRes] = await Promise.all([
        fetch("/api/admin/overview"),
        fetch(`/api/admin/orders?q=${encodeURIComponent(searchQ)}`),
        fetch("/api/admin/products"),
        fetch("/api/admin/assets"),
        fetch("/api/admin/settings/email-template"),
        fetch("/api/admin/settings/policy"),
        fetch("/api/admin/inbox"),
      ]);

      if (ovRes.ok) setOverview(await ovRes.json());
      if (ordRes.ok) setOrders(((await ordRes.json()) as { orders: OrderRow[] }).orders);
      if (prodRes.ok) {
        const pData = (await prodRes.json()) as {
          products: ProductRow[];
          mappings: ProductMappingRow[];
        };
        setProducts(pData.products);
        setProductMappings(pData.mappings ?? []);
      }
      if (assetRes.ok) setAssets(((await assetRes.json()) as { assets: AssetRow[] }).assets);
      if (tplRes.ok) {
        const tplData = (await tplRes.json()) as { template: EmailTemplateState };
        setEmailTpl(tplData.template);
      }
      if (polRes.ok) {
        const polData = (await polRes.json()) as { policy: PolicyState };
        setPolicy(polData.policy);
      }
      if (inbRes.ok) {
        const inbData = (await inbRes.json()) as { inbox: InboxRow[] };
        setInboxRows(inbData.inbox ?? []);
      }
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

  async function handleOrderRelease(orderId: string) {
    setNotice(null);
    setError(null);
    const res = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}/release`, {
      method: "POST",
      headers: { "X-Requested-With": "fetch" },
    });
    if (res.ok) {
      setNotice("Manual fulfillment released and delivery email queued.");
      await openOrderDetail(orderId);
    } else {
      const data = await res.json().catch(() => null);
      setError(data?.error?.message ?? "Release failed.");
    }
  }

  async function handleReactivateEntitlement(entitlementId: string) {
    setNotice(null);
    setError(null);
    const res = await fetch(`/api/admin/entitlements/${encodeURIComponent(entitlementId)}/reactivate`, {
      method: "POST",
      headers: { "X-Requested-With": "fetch" },
    });
    if (res.ok && selectedOrder) {
      setNotice("Entitlement reactivated.");
      await openOrderDetail(selectedOrder.order.id);
    } else {
      const data = await res.json().catch(() => null);
      setError(data?.error?.message ?? "Reactivate failed.");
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
    const accessLimit =
      limitMode === "unlimited"
        ? 0
        : limitMode === "custom"
          ? Math.max(1, parseInt(customLimit, 10) || 1)
          : null;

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
        deliveryMode,
        accessLimit,
        assetIds: selectedAssetIds,
      }),
    });
    if (res.ok) {
      setVariantId("");
      setProductTitle("");
      setSelectedAssetIds([]);
      setNotice("Product variant mapping saved.");
      await loadAll();
    } else {
      const data = await res.json().catch(() => null);
      setError(data?.error?.message ?? "Could not save product mapping.");
    }
  }

  async function handleAddExternalAsset(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const res = await fetch("/api/admin/assets/external", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify({
        displayName: extName.trim(),
        externalUrl: extUrl.trim(),
      }),
    });
    if (res.ok) {
      setExtName("");
      setExtUrl("");
      setNotice("External link asset added.");
      await loadAll();
    } else {
      const data = await res.json().catch(() => null);
      setError(data?.error?.message ?? "Could not add external link.");
    }
  }

  async function handleSaveEmailTemplate(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const res = await fetch("/api/admin/settings/email-template", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify(emailTpl),
    });
    if (res.ok) {
      setNotice("Email template saved.");
    } else {
      const data = await res.json().catch(() => null);
      setError(data?.error?.message ?? "Could not save email template.");
    }
  }

  async function handleSavePolicy(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const res = await fetch("/api/admin/settings/policy", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify(policy),
    });
    if (res.ok) {
      setNotice("Store access policy saved.");
    } else {
      const data = await res.json().catch(() => null);
      setError(data?.error?.message ?? "Could not save store policy.");
    }
  }

  async function handleReplaceAsset(e: React.FormEvent) {
    e.preventDefault();
    if (!replaceSourceId || !replaceTargetId) return;
    setError(null);
    setNotice(null);
    const res = await fetch(`/api/admin/assets/${encodeURIComponent(replaceSourceId)}/replace`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify({
        newAssetId: replaceTargetId,
        applyToExistingOrders,
      }),
    });
    if (res.ok) {
      setReplaceSourceId(null);
      setReplaceTargetId("");
      setNotice("Asset replaced successfully.");
      await loadAll();
    } else {
      const data = await res.json().catch(() => null);
      setError(data?.error?.message ?? "Asset replacement failed.");
    }
  }

  async function handleRetryInbox(inboxId: string) {
    setError(null);
    setNotice(null);
    const res = await fetch(`/api/admin/inbox/${encodeURIComponent(inboxId)}/retry`, {
      method: "POST",
      headers: { "X-Requested-With": "fetch" },
    });
    if (res.ok) {
      setNotice("Webhook event re-queued for processing.");
      await loadAll();
    } else {
      const data = await res.json().catch(() => null);
      setError(data?.error?.message ?? "Retry failed.");
    }
  }

  function handleEditVariant(p: ProductRow) {
    setVariantId(p.external_variant_id);
    setProductTitle(p.title);
    setDeliveryMode(p.delivery_mode ?? "auto");
    if (p.access_limit === 0) {
      setLimitMode("unlimited");
    } else if (p.access_limit && p.access_limit > 0) {
      setLimitMode("custom");
      setCustomLimit(String(p.access_limit));
    } else {
      setLimitMode("default");
    }
    const linked = productMappings.filter((m) => m.product_id === p.id).map((m) => m.asset_id);
    setSelectedAssetIds(linked);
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
          {(["overview", "orders", "products", "assets", "settings", "onboarding"] as TabKey[]).map((t) => (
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

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Webhook Inbox &amp; DLQ</CardTitle>
              <CardDescription>
                Inspect incoming Shopify webhooks and replay failed or dead-lettered events.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {inboxRows.length === 0 ? (
                <p className="text-sm text-muted-foreground">No webhook events recorded yet.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Topic</TableHead>
                      <TableHead>Event Key</TableHead>
                      <TableHead>State</TableHead>
                      <TableHead>Attempts</TableHead>
                      <TableHead></TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {inboxRows.slice(0, 15).map((row) => (
                      <TableRow key={row.id}>
                        <TableCell className="font-mono text-xs">{row.topic}</TableCell>
                        <TableCell className="font-mono text-xs">{row.event_key}</TableCell>
                        <TableCell>
                          <Badge
                            variant={
                              row.state === "processed"
                                ? "success"
                                : row.state === "failed" || row.state === "dlq"
                                  ? "destructive"
                                  : "warning"
                            }
                          >
                            {row.state}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-xs">{row.attempts}</TableCell>
                        <TableCell>
                          {(row.state === "failed" || row.state === "dlq") && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => handleRetryInbox(row.id)}
                            >
                              Retry
                            </Button>
                          )}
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
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold">{selectedOrder.order.display_number}</span>
                  <div className="flex gap-2">
                    {selectedOrder.entitlements.some((e) => e.state === "pending_manual") && (
                      <Button
                        size="sm"
                        variant="default"
                        onClick={() => handleOrderRelease(selectedOrder.order.id)}
                      >
                        Fulfill &amp; Send
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => handleOrderResend(selectedOrder.order.id)}
                    >
                      <Send className="h-3.5 w-3.5" /> Resend Email
                    </Button>
                  </div>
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
                        {ent.state === "revoked" ? (
                          <Button
                            size="sm"
                            variant="default"
                            onClick={() => handleReactivateEntitlement(ent.id)}
                          >
                            Reactivate
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="destructive"
                            onClick={() => handleEntitlementAction(ent.id, "revoke")}
                          >
                            Revoke
                          </Button>
                        )}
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
                  <label className="text-xs font-medium block mb-1">Fulfillment Delivery</label>
                  <select
                    className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
                    value={deliveryMode}
                    onChange={(e) => setDeliveryMode(e.target.value as "auto" | "manual")}
                  >
                    <option value="auto">Send automatically (instant + checkout button)</option>
                    <option value="manual">Send manually (hold until released)</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1">Access Limit</label>
                  <select
                    className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
                    value={limitMode}
                    onChange={(e) =>
                      setLimitMode(e.target.value as "default" | "unlimited" | "custom")
                    }
                  >
                    <option value="unlimited">Unlimited downloads (Shopify default)</option>
                    <option value="default">Use store default policy</option>
                    <option value="custom">Custom session limit</option>
                  </select>
                  {limitMode === "custom" && (
                    <Input
                      type="number"
                      min={1}
                      max={1000}
                      className="mt-2"
                      value={customLimit}
                      onChange={(e) => setCustomLimit(e.target.value)}
                    />
                  )}
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1">
                    Attach Ready Assets (up to 50)
                  </label>
                  <div className="max-h-36 overflow-y-auto rounded-md border p-2 space-y-1.5 text-xs">
                    {assets
                      .filter((a) => a.state === "ready")
                      .map((a) => {
                        const checked = selectedAssetIds.includes(a.id);
                        return (
                          <label key={a.id} className="flex items-center gap-2 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                setSelectedAssetIds((prev) =>
                                  e.target.checked
                                    ? [...prev, a.id]
                                    : prev.filter((id) => id !== a.id)
                                );
                              }}
                            />
                            <span className="truncate">
                              {a.display_name} ({a.version})
                            </span>
                          </label>
                        );
                      })}
                    {assets.filter((a) => a.state === "ready").length === 0 && (
                      <span className="text-muted-foreground">No ready assets yet.</span>
                    )}
                  </div>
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
                    <TableHead>Linked Assets</TableHead>
                    <TableHead>Fulfillment</TableHead>
                    <TableHead>Access Limit</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {products.map((p) => {
                    const linked = productMappings.filter((m) => m.product_id === p.id);
                    return (
                      <TableRow key={p.id}>
                        <TableCell className="font-mono text-xs">{p.external_variant_id}</TableCell>
                        <TableCell>{p.title}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {linked.length === 0
                            ? "None"
                            : linked.map((l) => l.display_name).join(", ")}
                        </TableCell>
                        <TableCell className="text-xs capitalize">
                          {p.delivery_mode ?? "auto"}
                        </TableCell>
                        <TableCell className="text-xs">
                          {p.access_limit === 0
                            ? "Unlimited"
                            : p.access_limit
                              ? `${p.access_limit} sessions`
                              : "Store default"}
                        </TableCell>
                        <TableCell>
                          <Badge variant={p.active ? "success" : "secondary"}>
                            {p.active ? "Active" : "Inactive"}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <Button size="sm" variant="ghost" onClick={() => handleEditVariant(p)}>
                            Edit
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </div>
      )}

      {tab === "assets" && (
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="space-y-6">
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

            <Card>
              <CardHeader>
                <CardTitle className="text-base flex items-center gap-2">
                  <Link2 className="h-4 w-4" /> Add External Link Asset
                </CardTitle>
                <CardDescription>
                  Attach an external HTTPS resource (e.g. Notion, Google Drive, or license doc).
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={handleAddExternalAsset} className="space-y-3">
                  <Input
                    placeholder="Display name (e.g. Setup Guide)"
                    value={extName}
                    onChange={(e) => setExtName(e.target.value)}
                    required
                  />
                  <Input
                    type="url"
                    placeholder="https://..."
                    value={extUrl}
                    onChange={(e) => setExtUrl(e.target.value)}
                    required
                  />
                  <Button type="submit" variant="outline" className="w-full">
                    Add External Link
                  </Button>
                </form>
              </CardContent>
            </Card>
          </div>

          <Card className="lg:col-span-2">
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <HardDrive className="h-4 w-4" /> Private R2 &amp; External Asset Registry
              </CardTitle>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Version</TableHead>
                    <TableHead>Size</TableHead>
                    <TableHead>State</TableHead>
                    <TableHead></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {assets.map((a) => (
                    <TableRow key={a.id}>
                      <TableCell className="font-medium">{a.display_name}</TableCell>
                      <TableCell className="text-xs">
                        <Badge variant="outline">{a.kind === "external_url" ? "Link" : "R2"}</Badge>
                      </TableCell>
                      <TableCell className="font-mono text-xs">{a.version}</TableCell>
                      <TableCell className="text-xs">
                        {a.kind === "external_url" ? "—" : formatBytes(a.bytes)}
                      </TableCell>
                      <TableCell>
                        <Badge variant={a.state === "ready" ? "success" : "warning"}>
                          {a.state}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        {a.state === "ready" && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setReplaceSourceId(a.id);
                              setReplaceTargetId("");
                            }}
                          >
                            Replace
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>

              {replaceSourceId && (
                <form
                  onSubmit={handleReplaceAsset}
                  className="mt-4 rounded-lg border bg-muted/30 p-4 space-y-3"
                >
                  <p className="text-xs font-semibold">
                    Replace Asset (maps product &amp; optionally updates existing active orders)
                  </p>
                  <select
                    className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
                    value={replaceTargetId}
                    onChange={(e) => setReplaceTargetId(e.target.value)}
                    required
                  >
                    <option value="">— Select replacement ready asset —</option>
                    {assets
                      .filter((a) => a.state === "ready" && a.id !== replaceSourceId)
                      .map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.display_name} ({a.version})
                        </option>
                      ))}
                  </select>
                  <label className="flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={applyToExistingOrders}
                      onChange={(e) => setApplyToExistingOrders(e.target.checked)}
                    />
                    Update existing active/pending customer links (Shopify behavior)
                  </label>
                  <div className="flex gap-2">
                    <Button type="submit" size="sm">
                      Confirm Replace
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setReplaceSourceId(null)}
                    >
                      Cancel
                    </Button>
                  </div>
                </form>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {tab === "settings" && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <Mail className="h-4 w-4" /> Delivery Email Template
              </CardTitle>
              <CardDescription>
                Customize the post-purchase email sent to customers. Supported variables:{" "}
                <code>{"{{order_number}}"}</code>, <code>{"{{shop_name}}"}</code>,{" "}
                <code>{"{{download_url}}"}</code>, <code>{"{{expires_at}}"}</code>,{" "}
                <code>{"{{support_email}}"}</code>.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSaveEmailTemplate} className="space-y-4">
                <div>
                  <label className="text-xs font-medium block mb-1">Email Subject</label>
                  <Input
                    value={emailTpl.subject}
                    onChange={(e) => setEmailTpl({ ...emailTpl, subject: e.target.value })}
                    required
                  />
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1">Heading</label>
                  <Input
                    value={emailTpl.heading}
                    onChange={(e) => setEmailTpl({ ...emailTpl, heading: e.target.value })}
                    required
                  />
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1">Body Copy</label>
                  <textarea
                    rows={4}
                    className="flex w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    value={emailTpl.bodyText}
                    onChange={(e) => setEmailTpl({ ...emailTpl, bodyText: e.target.value })}
                    required
                  />
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1">Button Label</label>
                  <Input
                    value={emailTpl.buttonText}
                    onChange={(e) => setEmailTpl({ ...emailTpl, buttonText: e.target.value })}
                    required
                  />
                </div>
                <Button type="submit">Save Email Template</Button>
              </form>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Store Default Access Policy</CardTitle>
              <CardDescription>
                Default rules snapshotted onto new orders unless overridden per variant.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSavePolicy} className="space-y-4">
                <div>
                  <label className="text-xs font-medium block mb-1">
                    Default Entitlement Expiry (days)
                  </label>
                  <Input
                    type="number"
                    min={1}
                    max={365}
                    value={policy.entitlementExpiryDays}
                    onChange={(e) =>
                      setPolicy({
                        ...policy,
                        entitlementExpiryDays: Math.max(1, parseInt(e.target.value, 10) || 7),
                      })
                    }
                  />
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1">
                    Default Max Download Sessions per Asset
                  </label>
                  <Input
                    type="number"
                    min={1}
                    max={50}
                    value={policy.maxDownloadSessionsPerAsset}
                    onChange={(e) =>
                      setPolicy({
                        ...policy,
                        maxDownloadSessionsPerAsset: Math.max(1, parseInt(e.target.value, 10) || 3),
                      })
                    }
                  />
                </div>
                <label className="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={policy.allowZeroPriceOrders}
                    onChange={(e) =>
                      setPolicy({ ...policy, allowZeroPriceOrders: e.target.checked })
                    }
                  />
                  Allow $0.00 / 100% discounted paid orders
                </label>
                <label className="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={policy.grantPerQuantity}
                    onChange={(e) =>
                      setPolicy({ ...policy, grantPerQuantity: e.target.checked })
                    }
                  />
                  Multiply download sessions by purchased quantity
                </label>
                <Button type="submit">Save Access Policy</Button>
              </form>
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
