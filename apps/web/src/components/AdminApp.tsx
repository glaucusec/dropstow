import { uploadAsset } from "@/lib/multipart-upload";
import { Typography } from "@/components/ui/typography";
import * as React from "react";
import {
  CreateExternalAssetSchema, CreateProductMappingSchema, EmailTemplateSchema,
  ReplaceAssetSchema, TenantPolicySchema, formatBytes,
} from "@dropstow/contracts";
import {
  AlertTriangle,
  ArrowLeft,
  ClipboardList,
  LayoutDashboard,
  Settings,
  ShoppingBag,
  CheckCircle2,
  HardDrive,
  Link2,
  Lock,
  LogOut,
  Mail,
  Package,
  RefreshCw,
  Send,
  ShieldAlert,
  Upload,
} from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { DashboardOverview, type DashboardMetrics } from "@/components/DashboardOverview";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Progress } from "@/components/ui/progress";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Form, invalidField, validatePayload } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

const sections = {
  overview: { title: "Overview", icon: LayoutDashboard },
  orders: { title: "Orders", icon: ShoppingBag },
  products: { title: "Products", icon: Package },
  assets: { title: "Assets", icon: HardDrive },
  settings: { title: "Settings", icon: Settings },
  onboarding: { title: "Setup guide", icon: ClipboardList },
};

type TabKey = keyof typeof sections;

function sectionFromHash(): TabKey {
  const hash = window.location.hash.slice(1);
  return Object.hasOwn(sections, hash) ? hash as TabKey : "overview";
}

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

interface OverviewData extends DashboardMetrics {
  reviewCount?: number;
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
  entitlementExpiryDays: number | string;
  maxDownloadSessionsPerAsset: number | string;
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
  const [loading, setLoading] = React.useState(true);
  React.useEffect(() => {
    const updateSection = () => {
      const section = sectionFromHash();
      setTab(section);
      if (!["#review-orders", "#webhook-activity"].includes(window.location.hash)) setNotice(null);
    };
    updateSection();
    window.addEventListener("hashchange", updateSection);
    return () => window.removeEventListener("hashchange", updateSection);
  }, []);
  const [me, setMe] = React.useState<AdminMe | null>(null);
  const [overview, setOverview] = React.useState<OverviewData | null>(null);
  const [ordersLoading, setOrdersLoading] = React.useState(true);
  const [orderRefresh, setOrderRefresh] = React.useState(0);
  const [orders, setOrders] = React.useState<OrderRow[]>([]);
  const [entitlementAction, setEntitlementAction] = React.useState<{ id: string; action: "extend" | "reset" | "revoke" } | null>(null);
  const [selectedOrder, setSelectedOrder] = React.useState<OrderDetail | null>(null);
  const [products, setProducts] = React.useState<ProductRow[]>([]);
  const [productMappings, setProductMappings] = React.useState<ProductMappingRow[]>([]);
  const [retryingId, setRetryingId] = React.useState<string | null>(null);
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

  // Admin login state
  const [loginEmail, setLoginEmail] = React.useState("");
  const [loginPassword, setLoginPassword] = React.useState("");
  const [loginPending, setLoginPending] = React.useState(false);
  const [loginError, setLoginError] = React.useState<string | null>(null);

  const loadAll = React.useCallback(async () => {
    setError(null);
    try {
      const meRes = await fetch("/api/admin/me");
      if (meRes.status === 401) {
        setMe(null);
        return;
      }
      if (!meRes.ok) {
        const err = await meRes.json().catch(() => null);
        setError(err?.error?.message ?? "Authentication failed.");
        return;
      }
      setMe(await meRes.json());

      const [ovRes, prodRes, assetRes, tplRes, polRes, inbRes] = await Promise.all([
        fetch("/api/admin/overview"),
        fetch("/api/admin/products"),
        fetch("/api/admin/assets"),
        fetch("/api/admin/settings/email-template"),
        fetch("/api/admin/settings/policy"),
        fetch("/api/admin/inbox"),
      ]);

      if (ovRes.ok) setOverview(await ovRes.json());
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
      if ([ovRes, prodRes, assetRes, tplRes, polRes, inbRes].some((res) => !res.ok)) {
        setError("Some console data could not be loaded. Refresh to try again.");
      }
      if (inbRes.ok) {
        const inbData = (await inbRes.json()) as { inbox: InboxRow[] };
        setInboxRows(inbData.inbox ?? []);
      }
    } catch {
      setError("Failed to load admin data.");
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    loadAll();
  }, [loadAll]);

  React.useEffect(() => {
    if (!me || tab !== "orders") return;
    const controller = new AbortController();
    setOrdersLoading(true);
    const timeout = window.setTimeout(async () => {
      try {
        const response = await fetch(`/api/admin/orders?q=${encodeURIComponent(searchQ.trim())}`, {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("Order search failed");
        const { orders } = await response.json() as { orders: OrderRow[] };
        if (!controller.signal.aborted) setOrders(orders);
      } catch {
        if (!controller.signal.aborted) setError("Orders could not be refreshed. Try again.");
      } finally {
        if (!controller.signal.aborted) setOrdersLoading(false);
      }
    }, 250);
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [me, searchQ, tab, orderRefresh]);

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

  async function handleEntitlementAction(form: HTMLFormElement) {
    if (!entitlementAction) return;
    const { id: entitlementId, action } = entitlementAction;
    const reason = String(new FormData(form).get("reason") ?? "").trim();
    if (reason.length < 3) invalidField("reason", "Enter at least three characters.");
    setError(null);
    setNotice(null);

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
      setEntitlementAction(null);
      setNotice(`Entitlement ${action} completed.`);
      await openOrderDetail(selectedOrder.order.id);
    } else {
      const data = await res.json().catch(() => null);
      invalidField("", data?.error?.message ?? `Action ${action} failed.`);
    }
  }

  async function handleSaveProduct() {
    setError(null);
    setNotice(null);
    const accessLimit =
      limitMode === "unlimited"
        ? 0
        : limitMode === "custom"
          ? Number(customLimit)
          : null;

    const res = await fetch("/api/admin/products", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify(validatePayload(CreateProductMappingSchema.safeParse({
        externalVariantId: variantId.trim(),
        title: productTitle.trim(),
        active: true,
        deliveryMode,
        accessLimit,
        assetIds: selectedAssetIds,
      }))),
    });
    if (res.ok) {
      setVariantId("");
      setProductTitle("");
      setSelectedAssetIds([]);
      setNotice("Product variant mapping saved.");
      await loadAll();
    } else {
      const data = await res.json().catch(() => null);
      invalidField("", data?.error?.message ?? "Could not save product mapping.");
    }
  }

  async function handleAddExternalAsset() {
    setError(null);
    setNotice(null);
    const res = await fetch("/api/admin/assets/external", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify(validatePayload(CreateExternalAssetSchema.safeParse({
        displayName: extName.trim(),
        externalUrl: extUrl.trim(),
      }))),
    });
    if (res.ok) {
      setExtName("");
      setExtUrl("");
      setNotice("External link asset added.");
      await loadAll();
    } else {
      const data = await res.json().catch(() => null);
      invalidField("", data?.error?.message ?? "Could not add external link.");
    }
  }

  async function handleSaveEmailTemplate() {
    setError(null);
    setNotice(null);
    const res = await fetch("/api/admin/settings/email-template", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify(validatePayload(EmailTemplateSchema.safeParse({
        subject: emailTpl.subject.trim(),
        heading: emailTpl.heading.trim(),
        bodyText: emailTpl.bodyText.trim(),
        buttonText: emailTpl.buttonText.trim(),
      }))),
    });
    if (res.ok) {
      setNotice("Email template saved.");
    } else {
      const data = await res.json().catch(() => null);
      invalidField("", data?.error?.message ?? "Could not save email template.");
    }
  }

  async function handleSavePolicy() {
    setError(null);
    setNotice(null);
    const res = await fetch("/api/admin/settings/policy", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify(validatePayload(TenantPolicySchema.safeParse({
        ...policy,
        entitlementExpiryDays: Number(policy.entitlementExpiryDays),
        maxDownloadSessionsPerAsset: Number(policy.maxDownloadSessionsPerAsset),
      }))),
    });
    if (res.ok) {
      setNotice("Store access policy saved.");
    } else {
      const data = await res.json().catch(() => null);
      invalidField("", data?.error?.message ?? "Could not save store policy.");
    }
  }

  async function handleReplaceAsset() {
    if (!replaceSourceId) return;
    setError(null);
    setNotice(null);
    const res = await fetch(`/api/admin/assets/${encodeURIComponent(replaceSourceId)}/replace`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify(validatePayload(ReplaceAssetSchema.safeParse({
        newAssetId: replaceTargetId,
        applyToExistingOrders,
      }))),
    });
    if (res.ok) {
      setReplaceSourceId(null);
      setReplaceTargetId("");
      setNotice("Asset replaced successfully.");
      await loadAll();
    } else {
      const data = await res.json().catch(() => null);
      invalidField("", data?.error?.message ?? "Asset replacement failed.");
    }
  }

  async function handleRetryInbox(inboxId: string) {
    setError(null);
    setNotice(null);
    setRetryingId(inboxId);
    try {
      const res = await fetch(`/api/admin/inbox/${encodeURIComponent(inboxId)}/retry`, {
        method: "POST",
        headers: { "X-Requested-With": "fetch" },
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setError(data?.error?.message ?? "Retry failed.");
        return;
      }
      setNotice("Webhook event re-queued for processing.");
      await loadAll();
    } catch {
      setError("The webhook could not be re-queued. Try again.");
    } finally {
      setRetryingId(null);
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

  async function handleMultipartUpload(form: HTMLFormElement) {
    if (!uploadFile || uploadFile.size === 0) invalidField("file", "Choose a file that is not empty.");
    if (uploadFile.name.length > 255) invalidField("file", "Use a filename with at most 255 characters.");
    setError(null);
    setNotice(null);
    try {
      await uploadAsset(uploadFile, uploadVersion, async <T,>(path: string, body?: unknown) => {
        const response = await fetch(`/api/admin${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
          body: JSON.stringify(body),
        });
        const data = await response.json().catch(() => null);
        if (!response.ok) throw new Error(data?.error?.message ?? "Upload request failed.");
        return data as T;
      }, setUploadProgress);
      setNotice(`Uploaded ${uploadFile.name} (${formatBytes(uploadFile.size)}) to private R2.`);
      form.reset();
      setUploadFile(null);
      await loadAll();
    } catch (error) {
      invalidField("", error instanceof Error ? error.message : "Upload failed.");
    } finally {
      setUploadProgress(null);
    }
  }

  async function handleLogin(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setLoginPending(true);
    setLoginError(null);
    try {
      const res = await fetch("/api/admin/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
        },
        body: JSON.stringify({
          email: loginEmail.trim(),
          password: loginPassword,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setLoginError(data?.error?.message ?? "Invalid email or password.");
        return;
      }
      setLoginPassword("");
      setLoading(true);
      await loadAll();
    } catch {
      setLoginError("Could not reach the authentication service.");
    } finally {
      setLoginPending(false);
      setLoading(false);
    }
  }

  async function handleLogout() {
    setError(null);
    try {
      const res = await fetch("/api/admin/logout", {
        method: "POST",
        headers: { "X-Requested-With": "fetch" },
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        redirectUrl?: string;
        error?: { message?: string };
      } | null;
      if (!res.ok) {
        setError(data?.error?.message ?? "Sign out failed. Please try again.");
        return;
      }
      if (data?.redirectUrl) {
        window.location.assign(data.redirectUrl);
        return;
      }
      setMe(null);
      setOverview(null);
      setSelectedOrder(null);
    } catch {
      setError("Sign out failed due to a network error. Please try again.");
    }
  }

  if (loading) {
    return (
      <div className="mx-auto max-w-md px-4 py-20">
        <Card>
          <CardContent className="pt-6 text-center text-sm text-muted-foreground" role="status">
            Checking operator session…
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!me) {
    return (
      <div className="mx-auto max-w-md px-4 py-20">
        <Card>
          <CardHeader>
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              <Lock size={14} aria-hidden="true" />
              <span>Dropstow Operator Console</span>
            </div>
            <CardTitle className="text-xl mt-1">Sign in</CardTitle>
            <CardDescription>
              Enter your operator email and password to access the console.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleLogin} className="space-y-4">
              {loginError && (
                <Alert variant="destructive">
                  <AlertDescription>{loginError}</AlertDescription>
                </Alert>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="admin-login-email">Email</Label>
                <Input
                  id="admin-login-email"
                  type="email"
                  autoComplete="username"
                  placeholder="admin@example.com"
                  value={loginEmail}
                  onChange={(e) => setLoginEmail(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="admin-login-password">Password</Label>
                <Input
                  id="admin-login-password"
                  type="password"
                  autoComplete="current-password"
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  required
                />
              </div>
              <Button type="submit" className="w-full" disabled={loginPending}>
                {loginPending ? "Signing in…" : "Sign in"}
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="console">
      <a className="skip-link" href="#console-content" onClick={(event) => {
        event.preventDefault();
        document.getElementById("console-content")?.focus();
      }}>Skip to content</a>
      <aside className="console-sidebar">
        <a href="/" className="console-brand">
          <span className="brand-mark"><Package size={18} aria-hidden="true" /></span>
          <span>Dropstow <small>Operator console</small></span>
        </a>
        <nav aria-label="Operator console" className="console-nav">
          {(Object.entries(sections) as [TabKey, typeof sections[TabKey]][]).map(([key, section]) => (
            <Button key={key} asChild variant="ghost" className="justify-start">
              <a href={`#${key}`} aria-current={tab === key ? "page" : undefined}>
                <section.icon size={18} aria-hidden="true" />
                {section.title}
              </a>
            </Button>
          ))}
        </nav>
        <div className="console-footer">
          <Button variant="ghost" className="console-home justify-start" onClick={handleLogout}>
            <LogOut size={16} aria-hidden="true" /> Sign out
          </Button>
          <Button asChild variant="ghost" className="console-home justify-start"><a href="/"><ArrowLeft size={16} aria-hidden="true" /> Dropstow home</a></Button>
        </div>
      </aside>
      <main id="console-content" className="console-main" tabIndex={-1}>
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <Typography as="h1" variant="page">{sections[tab].title}</Typography>
            {me && <p className="mt-1 break-words text-sm text-muted-foreground">{me.tenant.name} · {me.tenant.shop_domain}</p>}
          </div>
          {me && (
            <Badge variant={me.deliveryEnabled ? "success" : "warning"}>
              {me.deliveryEnabled ? "Live delivery" : "Shadow mode"}
            </Badge>
          )}
        </header>
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        {notice && <Alert role="status"><AlertDescription>{notice}</AlertDescription></Alert>}
        {loading && <Card><CardContent className="pt-5" role="status">Loading console…</CardContent></Card>}
        {!loading && !me && <Button variant="outline" onClick={loadAll}>Retry connection</Button>}
        <Dialog open={Boolean(entitlementAction)} onOpenChange={(open) => { if (!open) setEntitlementAction(null); }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle className="capitalize">{entitlementAction?.action} download access</DialogTitle>
              <DialogDescription>The reason is recorded in the operator audit log.</DialogDescription>
            </DialogHeader>
            <Form onSave={handleEntitlementAction} className="space-y-4">
              <Field name="reason" label="Reason"><Textarea required minLength={3} maxLength={500} /></Field>
              <Button type="submit" variant={entitlementAction?.action === "revoke" ? "destructive" : "default"}>Confirm</Button>
            </Form>
          </DialogContent>
        </Dialog>
        {me && <div className="space-y-6" key={tab}>
      {tab === "overview" && overview && (
        <DashboardOverview
          metrics={overview}
          totalAssets={assets.length}
          totalProducts={products.length}
          reviewCount={overview.reviewCount ?? overview.reviewOrders.length}
          events={inboxRows}
          retryEvent={handleRetryInbox}
          retryingId={retryingId}
        >
          <Card id="review-orders" className="scroll-mt-4">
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
                              window.location.hash = "orders";
                              void openOrderDetail(o.id);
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

        </DashboardOverview>
      )}

      {tab === "orders" && (
        <div className="grid items-start gap-5 xl:grid-cols-3">
          <Card className="xl:col-span-2">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <CardTitle className="text-base">Order history</CardTitle>
                <div className="flex gap-2">
                  <Input
                    placeholder="Search order # or email..."
                    value={searchQ}
                    onChange={(e) => setSearchQ(e.target.value)}
                    type="search"
                    aria-label="Search orders by number or email"
                    className="w-full sm:w-56"
                  />
                  <Button variant="outline" size="sm" aria-label="Refresh orders" onClick={() => { setError(null); setOrderRefresh((count) => count + 1); }}>
                    <RefreshCw className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            </CardHeader>
            <CardContent>
              {ordersLoading && <p className="mb-2 text-sm text-muted-foreground" role="status">Loading orders…</p>}
              <Table aria-label="Order history">
                <TableHeader>
                  <TableRow>
                    <TableHead>Order</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>State</TableHead>
                    <TableHead></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {!ordersLoading && !orders.length && (
                    <TableRow><TableCell colSpan={5} className="text-muted-foreground">
                      {searchQ.trim() ? "No orders match your search." : "No orders yet."}
                    </TableCell></TableRow>
                  )}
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
              <CardTitle className="text-base">Order details</CardTitle>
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
                          onClick={() => setEntitlementAction({ id: ent.id, action: "extend" })}
                        >
                          +7d Extend
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setEntitlementAction({ id: ent.id, action: "reset" })}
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
                            onClick={() => setEntitlementAction({ id: ent.id, action: "revoke" })}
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
        <div className="grid items-start gap-5 xl:grid-cols-3">
          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <Package className="h-4 w-4" /> Map a Shopify variant
              </CardTitle>
              <CardDescription>
                Enter the variant ID from Shopify admin.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Form onSave={handleSaveProduct} className="space-y-3">
                <Field name="externalVariantId" label="Shopify variant ID">
                  <Input
                    placeholder="e.g. 44819203847123"
                    value={variantId}
                    onChange={(e) => setVariantId(e.target.value)}
                    maxLength={64}
                    required
                  />
                </Field>
                <Field name="title" label="Product title">
                  <Input
                    placeholder="Demo Master Pack (18 GB)"
                    value={productTitle}
                    onChange={(e) => setProductTitle(e.target.value)}
                    maxLength={255}
                    required
                  />
                </Field>
                <Field name="deliveryMode" label="Fulfillment" hint={deliveryMode === "auto" ? "Send access when the order is paid." : "Release access from Orders when the files are ready."}>
                  <NativeSelect
                    value={deliveryMode}
                    onChange={(e) => setDeliveryMode(e.target.value as "auto" | "manual")}
                  >
                    <NativeSelectOption value="auto">Automatic</NativeSelectOption>
                    <NativeSelectOption value="manual">Manual</NativeSelectOption>
                  </NativeSelect>
                </Field>
                <div>
                  <Field name="limitMode" label="Download limit">
                  <NativeSelect
                    value={limitMode}
                    onChange={(e) =>
                      setLimitMode(e.target.value as "default" | "unlimited" | "custom")
                    }
                  >
                    <NativeSelectOption value="unlimited">Unlimited downloads</NativeSelectOption>
                    <NativeSelectOption value="default">Use store default policy</NativeSelectOption>
                    <NativeSelectOption value="custom">Custom session limit</NativeSelectOption>
                  </NativeSelect>
                  </Field>
                  {limitMode === "custom" && (
                    <Field name="accessLimit" label="Maximum download sessions">
                    <Input
                      type="number"
                      min={1}
                      max={1000}
                      required
                      value={customLimit}
                      onChange={(e) => setCustomLimit(e.target.value)}
                    />
                    </Field>
                  )}
                </div>
                <div>
                  <p id="attached-assets" className="mb-1 text-sm font-medium">Attached assets ({selectedAssetIds.length}/50)</p>
                  <div role="group" aria-labelledby="attached-assets" className="max-h-36 overflow-y-auto rounded-md border p-2 space-y-1.5 text-xs">
                    {assets
                      .filter((a) => a.state === "ready")
                      .map((a) => {
                        const checked = selectedAssetIds.includes(a.id);
                        return (
                          <Label key={a.id} htmlFor={`asset-${a.id}`} className="flex items-center gap-2 cursor-pointer">
                            <Checkbox
                              id={`asset-${a.id}`}
                              disabled={!checked && selectedAssetIds.length >= 50}
                              checked={checked}
                              onCheckedChange={(isChecked) => {
                                setSelectedAssetIds((prev) =>
                                  isChecked === true
                                    ? [...prev, a.id]
                                    : prev.filter((id) => id !== a.id)
                                );
                              }}
                            />
                            <span className="truncate">
                              {a.display_name} ({a.version})
                            </span>
                          </Label>
                        );
                      })}
                    {assets.filter((a) => a.state === "ready").length === 0 && (
                      <span className="text-muted-foreground">Upload a file or add a link in Assets.</span>
                    )}
                  </div>
                </div>
                <Button type="submit" className="w-full">
                  Save variant mapping
                </Button>
              </Form>
            </CardContent>
          </Card>

          <Card className="xl:col-span-2">
            <CardHeader>
              <CardTitle className="text-base">Mapped variants</CardTitle>
            </CardHeader>
            <CardContent>
              {!products.length ? (
                <p className="rounded-md border border-dashed px-4 py-5 text-sm text-muted-foreground">No variants mapped yet. Use the form to add your first mapping.</p>
              ) : (
              <Table aria-label="Mapped variants">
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
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {tab === "assets" && (
        <div className="grid items-start gap-5 xl:grid-cols-3">
          <div className="space-y-6">
            <Card>
              <CardHeader>
                <CardTitle className="text-base flex items-center gap-2">
                  <Upload className="h-4 w-4" /> Upload a file
                </CardTitle>
                <CardDescription>
                  Upload a file to private storage before attaching it to a product.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Form onSave={handleMultipartUpload} className="space-y-3">
                  <Field name="file" label="File">
                  <Input
                      type="file"
                      onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
                      required
                    />
                </Field>
                  <Field name="version" label="Version">
                  <Input
                      value={uploadVersion}
                      onChange={(e) => setUploadVersion(e.target.value)}
                      maxLength={64}
                    required
                    />
                </Field>
                  {uploadProgress !== null && (
                    <div className="space-y-1">
                      <Progress value={uploadProgress} aria-label="File upload progress" />
                      <p className="text-xs text-muted-foreground">{uploadProgress}% uploaded</p>
                    </div>
                  )}
                  <Button type="submit" className="w-full" disabled={uploadProgress !== null}>
                    Upload file
                  </Button>
                </Form>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base flex items-center gap-2">
                  <Link2 className="h-4 w-4" /> Add an external link
                </CardTitle>
                <CardDescription>
                  Attach an external HTTPS resource (e.g. Notion, Google Drive, or license doc).
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Form onSave={handleAddExternalAsset} className="space-y-3">
                  <Field name="displayName" label="Display name">
                    <Input
                    placeholder="Display name (e.g. Setup Guide)"
                    value={extName}
                    onChange={(e) => setExtName(e.target.value)}
                    maxLength={255} required
                  />
                  </Field>
                  <Field name="externalUrl" label="Destination URL">
                    <Input
                    type="url"
                    placeholder="https://..."
                    value={extUrl}
                    onChange={(e) => setExtUrl(e.target.value)}
                    pattern="https://.+" title="Enter a URL beginning with https://" required
                  />
                  </Field>
                  <Button type="submit" variant="outline" className="w-full">
                    Add external link
                  </Button>
                </Form>
              </CardContent>
            </Card>
          </div>

          <Card className="xl:col-span-2">
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <HardDrive className="h-4 w-4" /> Asset library
              </CardTitle>
            </CardHeader>
            <CardContent>
              {!assets.length ? (
                <p className="rounded-md border border-dashed px-4 py-5 text-sm text-muted-foreground">No assets yet. Upload a file or add an external link to get started.</p>
              ) : (
              <Table aria-label="Asset library">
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
              )}

              {replaceSourceId && (
                <Form
                  onSave={handleReplaceAsset}
                  className="mt-4 rounded-lg border bg-muted/30 p-4 space-y-3"
                >
                  <p className="text-xs font-semibold">
                    Replace Asset (maps product &amp; optionally updates existing active orders)
                  </p>
                  <Field name="newAssetId" label="Replacement asset">
                  <NativeSelect
                    value={replaceTargetId}
                    onChange={(e) => setReplaceTargetId(e.target.value)}
                    required
                  >
                    <NativeSelectOption value="">— Select replacement ready asset —</NativeSelectOption>
                    {assets
                      .filter((a) => a.state === "ready" && a.id !== replaceSourceId)
                      .map((a) => (
                        <NativeSelectOption key={a.id} value={a.id}>
                          {a.display_name} ({a.version})
                        </NativeSelectOption>
                      ))}
                  </NativeSelect>
                  </Field>
                  <Label htmlFor="replace-existing" className="min-h-8 items-center text-sm">
                    <Checkbox
                      id="replace-existing"
                    checked={applyToExistingOrders}
                      onCheckedChange={(checked) => setApplyToExistingOrders(checked === true)}
                    />
                    Update existing active/pending customer links (Shopify behavior)
                  </Label>
                  <div className="flex gap-2">
                    <Button type="submit" size="sm">
                      Replace asset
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
                </Form>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {tab === "settings" && (
        <div className="grid items-start gap-5 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <Mail className="h-4 w-4" /> Delivery email
              </CardTitle>
              <CardDescription>
                Customize the post-purchase email sent to customers. Supported variables:{" "}
                <code>{"{{order_number}}"}</code>, <code>{"{{shop_name}}"}</code>,{" "}
                <code>{"{{download_url}}"}</code>, <code>{"{{expires_at}}"}</code>,{" "}
                <code>{"{{support_email}}"}</code>.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Form onSave={handleSaveEmailTemplate} className="space-y-4">
                <Field name="subject" label="Subject">
                  <Input
                    value={emailTpl.subject}
                    onChange={(e) => setEmailTpl({ ...emailTpl, subject: e.target.value })}
                    maxLength={200}
                    required
                  />
                </Field>
                <Field name="heading" label="Heading">
                  <Input
                    value={emailTpl.heading}
                    onChange={(e) => setEmailTpl({ ...emailTpl, heading: e.target.value })}
                    maxLength={200}
                    required
                  />
                </Field>
                <Field name="bodyText" label="Message">
                  <Textarea
                    rows={4}
                    value={emailTpl.bodyText}
                    onChange={(e) => setEmailTpl({ ...emailTpl, bodyText: e.target.value })}
                    maxLength={4000}
                    required
                  />
                </Field>
                <Field name="buttonText" label="Button label">
                  <Input
                    value={emailTpl.buttonText}
                    onChange={(e) => setEmailTpl({ ...emailTpl, buttonText: e.target.value })}
                    maxLength={80}
                    required
                  />
                </Field>
                <Button type="submit">Save email template</Button>
              </Form>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Default access policy</CardTitle>
              <CardDescription>
                Default rules snapshotted onto new orders unless overridden per variant.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Form onSave={handleSavePolicy} className="space-y-4">
                <Field name="entitlementExpiryDays" label="Access duration (days)">
                  <Input
                    type="number" required
                    min={1}
                    max={365}
                    value={policy.entitlementExpiryDays}
                    onChange={(e) =>
                      setPolicy({
                        ...policy,
                        entitlementExpiryDays: e.target.value,
                      })
                    }
                  />
                </Field>
                <Field name="maxDownloadSessionsPerAsset" label="Download sessions per asset">
                  <Input
                    type="number" required
                    min={1}
                    max={50}
                    value={policy.maxDownloadSessionsPerAsset}
                    onChange={(e) =>
                      setPolicy({
                        ...policy,
                        maxDownloadSessionsPerAsset: e.target.value,
                      })
                    }
                  />
                </Field>
                <Label htmlFor="allow-zero-price" className="min-h-8 items-center text-sm">
                  <Checkbox
                    id="allow-zero-price"
                    checked={policy.allowZeroPriceOrders}
                    onCheckedChange={(checked) =>
                      setPolicy({ ...policy, allowZeroPriceOrders: checked === true })
                    }
                  />
                  Allow $0.00 / 100% discounted paid orders
                </Label>
                <Label htmlFor="grant-per-quantity" className="min-h-8 items-center text-sm">
                  <Checkbox
                    id="grant-per-quantity"
                    checked={policy.grantPerQuantity}
                    onCheckedChange={(checked) =>
                      setPolicy({ ...policy, grantPerQuantity: checked === true })
                    }
                  />
                  Multiply download sessions by purchased quantity
                </Label>
                <Button type="submit">Save access policy</Button>
              </Form>
            </CardContent>
          </Card>
        </div>
      )}

      {tab === "onboarding" && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" /> Store setup checklist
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
        </div>}
      </main>
    </div>
  );
}
