import type { QueueMessage } from "@dropstow/contracts";

export interface Env {
  ENVIRONMENT: string;
  PUBLIC_BASE_URL: string;
  ADMIN_ORIGIN: string;
  DELIVERY_ENABLED: string;

  // Cloudflare Access (optional)
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUDIENCE?: string;

  // Single-user Admin Login
  ADMIN_EMAIL?: string;
  ADMIN_PASSWORD?: string;
  ADMIN_SESSION_SECRET?: string;

  // Bindings
  DB: D1Database;
  ASSETS: R2Bucket;
  STATIC_ASSETS?: Fetcher;
  EVENT_QUEUE: Queue<QueueMessage>;

  // R2 S3 Presigning
  R2_ACCOUNT_ID?: string;
  R2_BUCKET_NAME: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;

  // Shopify
  SHOPIFY_WEBHOOK_SECRET_DEFAULT?: string;
  SHOPIFY_API_KEY?: string;
  SHOPIFY_API_SECRET?: string;
  SHOPIFY_SCOPES?: string;

  // Resend
  RESEND_API_KEY?: string;
  RESEND_WEBHOOK_SECRET?: string;

  // Security
  OTP_PEPPER?: string;
  TOKEN_ENCRYPTION_KEY?: string;
}

export interface AppVariables {
  correlationId: string;
  adminIdentity?: string;
  tenantId?: string;
  tenantRole?: "owner" | "operator" | "viewer";
  customerSession?: {
    sessionId: string;
    tenantId: string;
    orderId: string;
  };
}
