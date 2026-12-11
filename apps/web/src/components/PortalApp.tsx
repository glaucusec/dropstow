import { Typography } from "@/components/ui/typography";
import * as React from "react";
import { formatBytes } from "@dropstow/contracts";
import { Download, ExternalLink, Lock, Mail, RefreshCw, ShieldCheck, AlertCircle } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Form, invalidField } from "@/components/ui/form";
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
    try { return decodeURIComponent(pathParts[1]); } catch { return ""; }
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
  const [otpMessage, setOtpMessage] = React.useState("");
  const [downloadPending, setDownloadPending] = React.useState<string | null>(null);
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
      try {
        if (!token) {
          if (!await loadOrder()) setError("Open the download link from your order email to continue.");
          return;
        }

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
    setOtpMessage("");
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
        setOtpCode("");
        setOtpMessage(`Code sent to ${landing?.maskedEmail}. Check your inbox.`);
      }
    } catch {
      setError("Network error requesting code.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleVerifyOtp() {
    setError(null);
    const res = await fetch("/portal/otp/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ locator: token, code: otpCode.trim() }),
    });
    const data = await res.json();
    if (!res.ok) {
      invalidField("code", data?.error?.message ?? "That code could not be verified.");
    }
    if (!await loadOrder()) setError("Your order could not be loaded. Refresh the page to try again.");
  }

  async function requestDownload(assetId: string, sessionId?: string) {
    if (downloadPending) return;
    setDownloadPending(assetId);
    setError(null);
    try {
      const path = sessionId
        ? `/portal/download-sessions/${encodeURIComponent(sessionId)}/renew`
        : `/portal/assets/${encodeURIComponent(assetId)}/download-sessions`;
      const res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
        body: sessionId ? undefined : JSON.stringify({ idempotencyKey: crypto.randomUUID() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message ?? "Could not prepare the download.");
      setActiveUrls((prev) => ({ ...prev, [assetId]: data.signedUrl }));
      window.open(data.signedUrl, "_blank", "noopener,noreferrer");
      if (!sessionId) await loadOrder();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not prepare the download.");
    } finally {
      setDownloadPending(null);
    }
  }

  if (loading) {
    return (
      <main className="mx-auto max-w-2xl px-4 py-16">
        <Card>
          <CardContent role="status" className="py-12 text-center text-sm text-muted-foreground">
            Loading your download portal...
          </CardContent>
        </Card>
      </main>
    );
  }

  if (order) {
    return (
      <main className="mx-auto max-w-3xl space-y-5 px-4 py-8 sm:py-12">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b pb-4">
          <div>
            <p className="text-sm font-medium text-muted-foreground">
              {order.brandName}
            </p>
            <Typography as="h1" variant="page">Order {order.orderNumber}</Typography>
          </div>
          <Badge variant="success" className="gap-1.5 py-1 px-3">
            <ShieldCheck className="h-3.5 w-3.5" /> Email verified
          </Badge>
        </div>

        {error && (
          <Alert variant="destructive" className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <div className="space-y-4">
          {!order.items.length && <Card><CardContent className="pt-5">There are no downloads for this order.</CardContent></Card>}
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
                          onClick={() => requestDownload(item.assetId, item.activeSession!.id)}
                          disabled={downloadPending !== null}
                          variant="default"
                        >
                          <RefreshCw className="h-4 w-4" />
                          Resume download
                        </Button>
                      ) : null}

                      {(item.remainingSessions === null || item.remainingSessions > 0) && (
                        <Button
                          onClick={() => requestDownload(item.assetId)}
                          disabled={downloadPending !== null}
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
                              ? "Start new session"
                              : "Download file"}
                        </Button>
                      )}

                      {!item.activeSession && item.remainingSessions === 0 && (
                        <p className="text-xs text-destructive">
                          Download session limit reached. Contact {order.supportEmail} for assistance.
                        </p>
                      )}
                    </div>
                  )}

                  {downloadPending === item.assetId && <p role="status" className="text-sm text-muted-foreground">Preparing download…</p>}
                  {directUrl && (
                    <p className="text-xs text-muted-foreground">
                      <Button asChild variant="link" className="h-auto p-0"><a href={directUrl}>Open your download link</a></Button>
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
              <Button asChild variant="link" className="h-auto whitespace-normal p-0"><a href={`mailto:${order.supportEmail}`}>{order.supportEmail}</a></Button>
              .
            </p>
          </CardContent>
        </Card>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-md px-4 py-10 sm:py-16">
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2 text-sm font-semibold text-muted-foreground">
            <Lock className="h-3.5 w-3.5" />
            <span>{landing?.brandName ?? "Digital Delivery"}</span>
          </div>
          <Typography as="h1" variant="page" className="mt-1">
            {landing ? `Verify order ${landing.orderNumber}` : "Download link unavailable"}
          </Typography>
          <CardDescription>
            {landing
              ? otpSent ? "Check your email to continue." : `Send a verification code to ${landing.maskedEmail} to access your files.`
              : "This download portal link could not be verified."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {error && (
            <Alert variant="destructive" className="text-xs">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {landing && !otpSent && (
            <Button className="w-full" onClick={handleRequestOtp} disabled={submitting}>
              <Mail className="h-4 w-4" />
              {submitting ? "Sending code..." : "Send verification code"}
            </Button>
          )}

          {landing && otpSent && (
            <Form onSave={handleVerifyOtp} className="space-y-4">
              <p role="status" className="text-sm text-muted-foreground">{otpMessage}</p>
              <Field name="code" label="Verification code" hint="Enter the six digits from your email.">
                <Input
                  type="text"
                  inputMode="numeric"
                  pattern="\d{6}"
                  autoComplete="one-time-code"
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  className="text-center text-lg tracking-[0.3em] font-mono"
                  required
                />
              </Field>
              <Button type="submit" className="w-full" disabled={submitting}>
                Verify and view downloads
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
            </Form>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
