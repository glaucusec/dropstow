import { Typography } from "@/components/ui/typography";
import * as React from "react";
import { ArrowUpRight, CircleAlert, Database, History, LayoutGrid, Mail, Package, ShoppingBag, TrendingUp, Webhook } from "lucide-react";
import { formatBytes } from "@revsoliq/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

import type { OrderActivityPoint } from "./OrderActivityChart";

const OrderActivityChart = React.lazy(() => import("./OrderActivityChart"));

export interface DashboardMetrics {
  totalOrders: number;
  pendingInbox: number;
  outboxByState: Record<string, number>;
  storageUsedBytes: number;
  orderActivity?: OrderActivityPoint[];
}

interface WebhookEvent {
  id: string;
  topic: string;
  state: string;
  attempts: number;
  last_error: string | null;
  received_at: string;
}

const count = new Intl.NumberFormat();
const eventDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function canRetry(event: WebhookEvent) {
  return event.state === "failed" || event.state === "dlq";
}

export function DashboardOverview({
  metrics, totalAssets, totalProducts, reviewCount, events, retryEvent, retryingId, children,
}: {
  metrics: DashboardMetrics;
  totalAssets: number;
  totalProducts: number;
  reviewCount: number;
  events: WebhookEvent[];
  retryEvent: (id: string) => void;
  retryingId: string | null;
  children: React.ReactNode;
}) {
  const [days, setDays] = React.useState(30);
  const [eventFilter, setEventFilter] = React.useState("all");
  const series = metrics.orderActivity?.slice(-days) ?? [];
  const periodOrders = series.reduce((total, day) => total + day.orders, 0);
  const rows = events.filter((event) => {
    if (eventFilter === "retryable") return canRetry(event);
    return eventFilter === "all" || event.state === eventFilter;
  });
  const summary = [
    { icon: ShoppingBag, label: "Imported orders", value: count.format(metrics.totalOrders) },
    { icon: CircleAlert, label: "Orders to review", value: count.format(reviewCount), href: "#review-orders" },
    { icon: Package, label: "Mapped variants", value: count.format(totalProducts), href: "#products" },
    { icon: Database, label: "Registered assets", value: count.format(totalAssets), href: "#assets" },
  ];
  const indicators = [
    { icon: Webhook, label: "Outstanding webhooks", value: count.format(metrics.pendingInbox), description: "Queued, processing, or failed", href: "#webhook-activity", link: "View activity" },
    { icon: Mail, label: "Emails sent", value: count.format((metrics.outboxByState.sent ?? 0) + (metrics.outboxByState.delivered ?? 0)), description: `${count.format(metrics.outboxByState.suppressed ?? 0)} suppressed` },
    { icon: Database, label: "Private storage", value: formatBytes(metrics.storageUsedBytes), description: "Ready and pending uploads", href: "#assets", link: "View assets" },
  ];

  return (
    <div className="space-y-5">
      <div className="grid gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Card className="gap-0 py-0">
          <CardHeader className="border-b py-4">
            <CardTitle className="flex items-center gap-2 text-sm"><TrendingUp className="size-4 text-muted-foreground" aria-hidden="true" /> Order activity</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4 py-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-sm text-muted-foreground">Orders imported</p>
                <p className="mt-0.5 text-2xl font-semibold tracking-tight tabular-nums">{series.length ? count.format(periodOrders) : "—"}</p>
              </div>
              <NativeSelect size="sm" aria-label="Order activity date range" value={days} onChange={(event) => setDays(Number(event.target.value))}>
                {[7, 14, 30].map((range) => <NativeSelectOption key={range} value={range}>Last {range} days</NativeSelectOption>)}
              </NativeSelect>
            </div>
            {series.length ? (
              <React.Suspense fallback={<div className="grid h-64 place-items-center text-sm text-muted-foreground" role="status">Loading chart…</div>}>
                <OrderActivityChart series={series} />
              </React.Suspense>
            ) : (
              <Empty className="h-64"><EmptyHeader><EmptyTitle>Order activity unavailable</EmptyTitle></EmptyHeader></Empty>
            )}
          </CardContent>
        </Card>

        <Card className="gap-0 py-0">
          <CardHeader className="border-b py-4">
            <CardTitle className="flex items-center gap-2 text-sm"><LayoutGrid className="size-4 text-muted-foreground" aria-hidden="true" /> Store summary</CardTitle>
          </CardHeader>
          <CardContent className="grid flex-1 grid-cols-2 p-0 [&>*:nth-child(-n+2)]:border-b [&>*:nth-child(odd)]:border-r">
            {summary.map(({ icon: Icon, label, value, href }) => (
              <div key={label} className="flex min-w-0 flex-col justify-between gap-4 p-4 sm:p-5">
                <Badge variant="outline" className="size-8 rounded-md text-muted-foreground"><Icon aria-hidden="true" /></Badge>
                <div>
                  <Typography variant="value">{value}</Typography>
                  {href ? <Button asChild variant="link" className="h-auto min-h-0 justify-start whitespace-normal p-0 text-left text-muted-foreground"><a href={href}>{label}</a></Button> : <p className="text-sm text-muted-foreground">{label}</p>}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-5 sm:grid-cols-3">
        {indicators.map(({ icon: Icon, label, value, description, href, link }) => (
          <Card key={label} className="gap-3">
            <CardHeader>
              <CardTitle className="text-sm font-medium">{label}</CardTitle>
              <CardAction><Badge variant="outline" className="size-8 rounded-md text-muted-foreground"><Icon aria-hidden="true" /></Badge></CardAction>
            </CardHeader>
            <CardContent className="space-y-1.5">
              <Typography variant="value">{value}</Typography>
              <p className="text-sm text-muted-foreground">{description}</p>
              {href && <Button asChild size="sm" variant="outline" className="mt-2"><a href={href}>{link}<ArrowUpRight aria-hidden="true" /></a></Button>}
            </CardContent>
          </Card>
        ))}
      </div>

      <Card id="webhook-activity" className="gap-0 py-0">
        <CardHeader className="flex flex-wrap items-center justify-between gap-3 border-b py-3">
          <CardTitle className="flex items-center gap-2 text-sm"><History className="size-4 text-muted-foreground" aria-hidden="true" /> Webhook activity</CardTitle>
          <NativeSelect size="sm" aria-label="Filter recent webhook events" value={eventFilter} onChange={(event) => setEventFilter(event.target.value)}>
            <NativeSelectOption value="all">All recent events</NativeSelectOption>
            <NativeSelectOption value="processed">Processed</NativeSelectOption>
            <NativeSelectOption value="retryable">Needs retry</NativeSelectOption>
          </NativeSelect>
        </CardHeader>
        <CardContent className="p-0">
          {rows.length ? (
            <Table aria-label="Recent webhook events">
              <TableHeader className="bg-muted/40">
                <TableRow>
                  <TableHead className="px-5">Event</TableHead><TableHead>Status</TableHead><TableHead>Attempts</TableHead><TableHead>Received</TableHead><TableHead><span className="sr-only">Actions</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((event) => (
                  <TableRow key={event.id}>
                    <TableCell className="max-w-64 whitespace-normal px-5 py-3">
                      <p className="font-medium">{event.topic}</p>
                      {event.last_error && <p className="break-words text-xs text-muted-foreground">{event.last_error}</p>}
                    </TableCell>
                    <TableCell><Badge variant={event.state === "processed" ? "success" : canRetry(event) ? "destructive" : "secondary"}>{event.state === "dlq" ? "Dead letter" : event.state}</Badge></TableCell>
                    <TableCell className="tabular-nums">{event.attempts}</TableCell>
                    <TableCell><time dateTime={event.received_at}>{eventDate.format(new Date(event.received_at))}</time></TableCell>
                    <TableCell className="pr-5 text-right">{canRetry(event) && <Button size="sm" variant="outline" disabled={retryingId !== null} onClick={() => retryEvent(event.id)}>{retryingId === event.id ? "Retrying…" : "Retry"}</Button>}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <Empty className="py-8">
              <EmptyHeader><EmptyMedia variant="icon"><Webhook aria-hidden="true" /></EmptyMedia><EmptyTitle>No matching events</EmptyTitle><EmptyDescription>{events.length ? "Try a different status filter." : "Shopify webhook events will appear here as they arrive."}</EmptyDescription></EmptyHeader>
            </Empty>
          )}
        </CardContent>
      </Card>
      {children}
    </div>
  );
}
