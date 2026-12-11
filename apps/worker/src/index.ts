import { Hono } from "hono";
import { ErrorCode, type QueueMessage } from "@dropstow/contracts";
import { handleQueueBatch } from "./jobs/consumer.js";
import { runScheduledRecovery } from "./jobs/recovery.js";
import { adminRoutes } from "./routes/admin.js";
import { portalRoutes } from "./routes/portal.js";
import { shopifyAppRoutes } from "./routes/shopify-app.js";
import { webhooksRoutes } from "./routes/webhooks.js";
import type { AppVariables, Env } from "./types.js";

const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

// Global correlation ID and security headers
app.use("*", async (c, next) => {
  const correlationId = c.req.header("x-request-id") ?? crypto.randomUUID();
  c.set("correlationId", correlationId);
  await next();
  c.header("X-Correlation-Id", correlationId);
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  if (!c.req.path.startsWith("/app")) {
    c.header("X-Frame-Options", "DENY");
  }
});

// Minimal liveness endpoint (no configuration disclosure)
app.get("/health", (c) => {
  return c.json({ ok: true, service: "dropstow" });
});

app.route("/webhooks", webhooksRoutes);
app.route("/portal", portalRoutes);
app.route("/api/admin", adminRoutes);
app.route("/shopify", shopifyAppRoutes);

// For /access/:token browser navigation, rewrite to Astro's static /access/index.html
app.get("/access/:token", async (c) => {
  if (c.env.STATIC_ASSETS) {
    const url = new URL(c.req.url);
    url.pathname = "/access/index.html";
    return c.env.STATIC_ASSETS.fetch(new Request(url.toString(), c.req.raw));
  }
  return c.text("Portal UI not built", 404);
});

// App Bridge needs the public Shopify client ID in the embedded page's HTML head.
app.on("GET", ["/app", "/app/"], async (c, next) => {
  if (!c.env.STATIC_ASSETS || !c.env.SHOPIFY_API_KEY || !c.req.query("host")) return next();

  const assetUrl = new URL("/app/", c.req.url);
  const response = await c.env.STATIC_ASSETS.fetch(new Request(assetUrl, c.req.raw));
  if (!response.ok) return response;

  const key = c.env.SHOPIFY_API_KEY.replace(/&/g, "&amp;").replace(/"/g, "&quot;")
    .replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return new HTMLRewriter().on("head", {
    element(head) {
      head.prepend(
        `<meta name="shopify-disabled-features" content="fetch"><meta name="shopify-api-key" content="${key}"><script src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script><script src="https://cdn.shopify.com/shopifycloud/polaris-2.js"></script>`,
        { html: true }
      );
    },
  }).transform(response);
});

app.all("*", async (c) => {
  if (c.env.STATIC_ASSETS) {
    return c.env.STATIC_ASSETS.fetch(c.req.raw);
  }
  return c.json(
    {
      error: {
        code: ErrorCode.NOT_FOUND,
        message: "Not found",
        correlationId: c.var.correlationId,
      },
    },
    404
  );
});

app.onError((err, c) => {
  console.error(`[ERROR] correlationId=${c.var.correlationId}`, err.message);
  return c.json(
    {
      error: {
        code: ErrorCode.SERVICE_UNAVAILABLE,
        message: "Internal error",
        correlationId: c.var.correlationId,
      },
    },
    500
  );
});

export default {
  fetch: app.fetch,
  async queue(batch: MessageBatch<QueueMessage>, env: Env): Promise<void> {
    await handleQueueBatch(batch, env);
  },
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await runScheduledRecovery(env);
  },
};
