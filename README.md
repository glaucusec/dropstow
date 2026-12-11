# Dropcrate

Cloudflare-native large-asset digital delivery for Shopify merchants (Pilot: **60Frames**), built with **pnpm**, **Astro**, **Tailwind CSS**, **shadcn/ui**, **Hono**, **D1**, **Private R2**, and **Cloudflare Queues**.

Supports both:
1. **Phase 1 Pilot (Merchant-configured Shopify Webhooks)**: Immediate deployment without waiting for Shopify App Store approval (`POST /webhooks/shopify/:endpointId`).
2. **Public Shopify App Store Mode**: OAuth installation (`/shopify/auth`), embedded App Bridge session-token API (`/shopify/api/*`), GraphQL product sync, and mandatory GDPR compliance webhooks (`shopify.app.toml`).

## Repository Structure

```text
apps/worker/          Cloudflare Worker API (Hono), Queue consumer, Cron recovery
apps/web/             Astro + React + Tailwind + shadcn/ui (Portal, Admin, Shopify App)
packages/contracts/   Shared Zod schemas, types, and error codes
packages/email/       Escaped HTML & plain-text email templates (Resend)
migrations/           D1 SQL migrations
ops/seed/             Local development tenant seed
tests/                Vitest unit tests
wrangler.jsonc        Cloudflare Workers, Static Assets, D1, R2, Queues & Cron config
shopify.app.toml      Shopify CLI / App Store distribution config
```

## Quickstart (Local Development)

```bash
pnpm install
pnpm db:migrate:local
pnpm exec wrangler d1 execute DB --local --file=ops/seed/60frames-dev.sql

# Terminal 1: Cloudflare Worker API + D1 + R2 + Queues
pnpm dev:worker

# Terminal 2: Astro + Tailwind + shadcn/ui dev server (proxies API routes to :8787)
pnpm dev:web
```

## Verification

```bash
pnpm typecheck
pnpm test
pnpm build
```

## Cloudflare Provisioning & Deploy

1. Create D1, R2 (private, no public access), and Queues (`revsoliq-events-*` and DLQ) per environment.
2. Update `database_id` placeholders in `wrangler.jsonc`.
3. Apply migrations and set secrets:
   ```bash
   pnpm db:migrate:staging
   pnpm exec wrangler secret put SHOPIFY_WEBHOOK_SECRET_60FRAMES --env staging
   pnpm exec wrangler secret put RESEND_API_KEY --env staging
   pnpm exec wrangler secret put RESEND_WEBHOOK_SECRET --env staging
   pnpm exec wrangler secret put R2_ACCESS_KEY_ID --env staging
   pnpm exec wrangler secret put R2_SECRET_ACCESS_KEY --env staging
   pnpm exec wrangler secret put OTP_PEPPER --env staging
   pnpm exec wrangler secret put TOKEN_ENCRYPTION_KEY --env staging
   ```
4. Build Astro static assets & deploy Worker:
   ```bash
   pnpm deploy:staging
   ```

## Publishing to the Shopify App Store

1. Set `client_id` and URLs in `shopify.app.toml`.
2. Set `SHOPIFY_API_KEY` and `SHOPIFY_API_SECRET` via `wrangler secret put`.
3. Deploy using Shopify CLI (`shopify app deploy`) or register the endpoints in your Shopify Partner Dashboard:
   - App URL: `https://<your-domain>/app`
   - Allowed redirection URL: `https://<your-domain>/shopify/auth/callback`
   - Compliance webhooks: `https://<your-domain>/webhooks/shopify/compliance`
