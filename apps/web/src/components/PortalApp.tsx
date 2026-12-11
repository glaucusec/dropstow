import * as React from "react";
import { formatBytes } from "@revsoliq/contracts";
import { Download, ExternalLink, Lock, Mail, RefreshCw, ShieldCheck, AlertCircle } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

interface LandingData {
  brandName: string;
  orderNumber: string;
  maskedEmail: string;
  supportEmail: string;
  expiresAt: string;
  paymentState: string;
  hasActiveSession: boolean;
}

interface PortalItem {
  entitlementId: string;
  entitlementState: string;
  expiresAt: string;
  lineTitle: string;
  assetId: string;
  assetKind?: string;
  assetName: string;
  assetVersion: string;
  assetBytes: number;
  usedSessions: number;
  maxSessions: number | null;
  remainingSessions: number | null;
  activeSession: {
    id: string;
    expiresAt: string;
    attemptNumber: number;
  } | null;
}

interface OrderData {
  brandName: string;
  orderNumber: string;
  paymentState: string;
  supportEmail: string;
  items: PortalItem[];
}

function getTokenFromLocation(): string {
  if (typeof window === "undefined") return "";
  const pathParts = window.location.pathname.split("/").filter(Boolean);
  if (pathParts[0] === "access" && pathParts[1]) {
    return decodeURIComponent(pathParts[1]);
  }
  const params = new URLSearchParams(window.location.search);
  return params.get("token") ?? "";
}

export function PortalApp() {
  const [token] = React.useState<string>(getTokenFromLocation);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [landing, setLanding] = React.useState<LandingData | null>(null);
  const [order, setOrder] = React.useState<OrderData | null>(null);

  const [otpSent, setOtpSent] = React.useState(false);
  const [otpCode, setOtpCode] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);
  const [activeUrls, setActiveUrls] = React.useState<Record<string, string>>({});

  const loadOrder = React.useCallback(async () => {
    const res = await fetch("/portal/order");
    if (res.ok) {
      const data = (await res.json()) as OrderData;
      setOrder(data);
      return true;
    }
    return false;
  }, []);

  React.useEffect(() => {
    async function init() {
      setLoading(true);
      setError(null);
      if (!token) {
        // Check if user already has an active session cookie
        const ok = await loadOrder();
        if (!ok) {
          setError("No access token found in this URL.");
        }
        setLoading(false);
        return;
      }

      try {
        const res = await fetch(`/portal/landing?token=${encodeURIComponent(token)}`);
        const data = await res.json();
        if (!res.ok) {
          setError(data?.error?.message ?? "This download link is invalid or expired.");
          setLoading(false);
          return;
        }
        setLanding(data as LandingData);
        if ((data as LandingData).hasActiveSession) {
          await loadOrder();
        }
      } catch {
        setError("Unable to reach download service.");
      } finally {
        setLoading(false);
      }
    }
    init();
  }, [token, loadOrder]);

  async function handleRequestOtp() {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/portal/otp/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locator: token }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data?.error?.message ?? "Could not send verification code.");
      } else {
        setOtpSent(true);
      }
    } catch {
      setError("Network error requesting code.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleVerifyOtp(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/portal/otp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locator: token, code: otpCode.trim() }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data?.error?.message ?? "Invalid verification code.");
      } else {
        await loadOrder();
      }
    } catch {
      setError("Network error verifying code.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleStartDownload(assetId: string) {
    setError(null);
    const idempotencyKey = crypto.randomUUID();
    const res = await fetch(`/portal/assets/${encodeURIComponent(assetId)}/download-sessions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify({ idempotencyKey }),
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data?.error?.message ?? "Could not authorize download.");
      return;
    }
    setActiveUrls((prev) => ({ ...prev, [assetId]: data.signedUrl }));
    await loadOrder();
    window.open(data.signedUrl, "_blank", "noopener,noreferrer");
  }

  async function handleRenewSession(sessionId: string, assetId: string) {
    setError(null);
    const res = await fetch(`/portal/download-sessions/${encodeURIComponent(sessionId)}/renew`, {
      method: "POST",
      headers: { "X-Requested-With": "fetch" },
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data?.error?.message ?? "Could not renew download URL.");
      return;
    }
    setActiveUrls((prev) => ({ ...prev, [assetId]: data.signedUrl }));
    window.open(data.signedUrl, "_blank", "noopener,noreferrer");
  }

  if (loading) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16">
        <Card>
          <CardContent className="py-12 text-center text-sm text-muted-foreground">
            Loading your download portal...
          </CardContent>
        </Card>
      </div>
    );
  }

  if (order) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-12 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {order.brandName}
            </p>
            <h1 className="text-2xl font-bold tracking-tight">Order {order.orderNumber}</h1>
          </div>
          <Badge variant="success" className="gap-1.5 py-1 px-3">
            <ShieldCheck className="h-3.5 w-3.5" /> Verified Access
          </Badge>
        </div>

        {error && (
          <Alert variant="destructive" className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{error}</span>
          </Alert>
        )}

        <div className="space-y-4">
          {order.items.map((item) => {
            const isRevoked = item.entitlementState !== "active";
            const isExpired = new Date(item.expiresAt).getTime() <= Date.now();
            const isAvailable = !isRevoked && !isExpired;
            const directUrl = activeUrls[item.assetId];

            return (
              <Card key={`${item.entitlementId}-${item.assetId}`}>
                <CardHeader className="pb-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <CardTitle className="text-base">{item.assetName}</CardTitle>
                      <CardDescription className="mt-1">
                        {item.lineTitle} · Version {item.assetVersion} · {formatBytes(item.assetBytes)}
                      </CardDescription>
                    </div>
                    {isRevoked ? (
                      <Badge variant="destructive">Revoked</Badge>
                    ) : isExpired ? (
                      <Badge variant="warning">Expired</Badge>
                    ) : item.maxSessions === null ? (
                      <Badge variant="secondary">Unlimited access</Badge>
                    ) : (
                      <Badge variant="secondary">
                        {item.remainingSessions} of {item.maxSessions} sessions left
                      </Badge>
                    )}
                  </div>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="text-xs text-muted-foreground">
                    Access expires: {new Date(item.expiresAt).toLocaleString()}
                  </div>

                  {isAvailable && (
                    <div className="flex flex-wrap items-center gap-3">
                      {item.activeSession ? (
                        <Button
                          onClick={() => handleRenewSession(item.activeSession!.id, item.assetId)}
                          variant="default"
                        >
                          <RefreshCw className="h-4 w-4" />
                          Resume / Refresh Download (Session #{item.activeSession.attemptNumber})
                        </Button>
                      ) : null}

                      {(item.remainingSessions === null || item.remainingSessions > 0) && (
                        <Button
                          onClick={() => handleStartDownload(item.assetId)}
                          variant={item.activeSession ? "outline" : "default"}
                        >
                          {item.assetKind === "external_url" ? (
                            <ExternalLink className="h-4 w-4" />
                          ) : (
                            <Download className="h-4 w-4" />
                          )}
                          {item.assetKind === "external_url"
                            ? "Open External Link"
                            : item.activeSession
                              ? "Start New Session"
                              : "Download File"}
                        </Button>
                      )}

                      {!item.activeSession && item.remainingSessions === 0 && (
                        <p className="text-xs text-destructive">
                          Download session limit reached. Contact {order.supportEmail} for assistance.
                        </p>
                      )}
                    </div>
                  )}

                  {directUrl && (
                    <p className="text-xs text-muted-foreground">
                      Download started. If your browser did not start automatically,{" "}
                      <a href={directUrl} className="underline text-foreground font-medium">
                        click here for your signed link
                      </a>
                      .
                    </p>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>

        <Card className="bg-muted/40">
          <CardContent className="pt-6 text-xs text-muted-foreground space-y-1.5">
            <p className="font-medium text-foreground">Large-file download tips</p>
            <p>
              For multi-gigabyte archives, browser pause/resume and HTTP Range requests within an active
              session do not consume additional download sessions. If your connection drops after the
              link expires, use <strong>Resume / Refresh Download</strong> above.
            </p>
            <p>
              Need help? Contact{" "}
              <a href={`mailto:${order.supportEmail}`} className="underline text-foreground">
                {order.supportEmail}
              </a>
              .
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-md px-4 py-16">
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            <Lock className="h-3.5 w-3.5" />
            <span>{landing?.brandName ?? "Digital Delivery"}</span>
          </div>
          <CardTitle className="text-xl mt-1">
            {landing ? `Verify order ${landing.orderNumber}` : "Access Unavailable"}
          </CardTitle>
          <CardDescription>
            {landing
              ? `We'll send a 6-digit verification code to ${landing.maskedEmail} before issuing your download links.`
              : "This download portal link could not be verified."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {error && (
            <Alert variant="destructive" className="text-xs">
              {error}
            </Alert>
          )}

          {landing && !otpSent && (
            <Button className="w-full" onClick={handleRequestOtp} disabled={submitting}>
              <Mail className="h-4 w-4" />
              {submitting ? "Sending code..." : "Send Verification Code"}
            </Button>
          )}

          {landing && otpSent && (
            <form onSubmit={handleVerifyOtp} className="space-y-3">
              <div>
                <label className="text-xs font-medium text-muted-foreground block mb-1.5">
                  6-digit verification code
                </label>
                <Input
                  type="text"
                  inputMode="numeric"
                  pattern="\d{6}"
                  maxLength={6}
                  placeholder="123456"
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value)}
                  className="text-center text-lg tracking-[0.3em] font-mono"
                  required
                />
              </div>
              <Button type="submit" className="w-full" disabled={submitting || otpCode.length !== 6}>
                {submitting ? "Verifying..." : "Verify & View Downloads"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-full text-xs"
                onClick={handleRequestOtp}
                disabled={submitting}
              >
                Resend code
              </Button>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
