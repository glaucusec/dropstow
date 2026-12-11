import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const tenants = sqliteTable("tenants", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  shopDomain: text("shop_domain").notNull().unique(),
  state: text("state").notNull().default("active"),
  senderEmail: text("sender_email").notNull(),
  supportEmail: text("support_email").notNull(),
  policyJson: text("policy_json").notNull(),
  emailTemplateJson: text("email_template_json"),
  storageQuotaBytes: integer("storage_quota_bytes").notNull().default(107374182400),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const memberships = sqliteTable(
  "memberships",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    verifiedIdentity: text("verified_identity").notNull(),
    role: text("role").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [uniqueIndex("memberships_tenant_identity_idx").on(table.tenantId, table.verifiedIdentity)]
);

export const shopifyAppInstallations = sqliteTable("shopify_app_installations", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull().unique(),
  shopDomain: text("shop_domain").notNull().unique(),
  encryptedAccessToken: text("encrypted_access_token").notNull(),
  scopes: text("scopes").notNull(),
  installedAt: text("installed_at").notNull(),
  uninstalledAt: text("uninstalled_at"),
});

export const webhookEndpoints = sqliteTable("webhook_endpoints", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  endpointId: text("endpoint_id").notNull().unique(),
  secretRef: text("secret_ref").notNull(),
  allowedTopics: text("allowed_topics").notNull(),
  enabled: integer("enabled").notNull().default(1),
  createdAt: text("created_at").notNull(),
});

export const webhookInbox = sqliteTable(
  "webhook_inbox",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    topic: text("topic").notNull(),
    eventKey: text("event_key").notNull(),
    deliveryId: text("delivery_id"),
    apiVersion: text("api_version"),
    payloadHash: text("payload_hash").notNull(),
    normalizedPayload: text("normalized_payload").notNull(),
    state: text("state").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    leaseUntil: text("lease_until"),
    lastError: text("last_error"),
    receivedAt: text("received_at").notNull(),
    processedAt: text("processed_at"),
  },
  (table) => [uniqueIndex("webhook_inbox_dedupe_idx").on(table.tenantId, table.topic, table.eventKey)]
);

export const products = sqliteTable(
  "products",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    externalVariantId: text("external_variant_id").notNull(),
    externalProductId: text("external_product_id"),
    title: text("title").notNull(),
    active: integer("active").notNull().default(1),
    deliveryMode: text("delivery_mode").notNull().default("auto"),
    accessLimit: integer("access_limit"),
    expiryDaysOverride: integer("expiry_days_override"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [uniqueIndex("products_tenant_variant_idx").on(table.tenantId, table.externalVariantId)]
);

export const assets = sqliteTable("assets", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  kind: text("kind").notNull().default("r2"),
  displayName: text("display_name").notNull(),
  version: text("version").notNull(),
  objectKey: text("object_key").unique(),
  externalUrl: text("external_url"),
  bytes: integer("bytes").notNull().default(0),
  sha256: text("sha256"),
  contentType: text("content_type").notNull().default("application/octet-stream"),
  state: text("state").notNull().default("pending"),
  createdAt: text("created_at").notNull(),
});

export const productAssets = sqliteTable(
  "product_assets",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    productId: text("product_id").notNull(),
    assetId: text("asset_id").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
  },
  (table) => [uniqueIndex("product_assets_unique_idx").on(table.tenantId, table.productId, table.assetId)]
);

export const uploads = sqliteTable("uploads", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  assetId: text("asset_id").notNull(),
  r2UploadId: text("r2_upload_id").notNull(),
  expectedSize: integer("expected_size").notNull(),
  partSize: integer("part_size").notNull(),
  state: text("state").notNull().default("initiated"),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const orders = sqliteTable(
  "orders",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    shopifyOrderId: text("shopify_order_id").notNull(),
    displayNumber: text("display_number").notNull(),
    email: text("email"),
    currency: text("currency").notNull().default("USD"),
    paymentState: text("payment_state").notNull(),
    isTest: integer("is_test").notNull().default(0),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [uniqueIndex("orders_tenant_shopify_idx").on(table.tenantId, table.shopifyOrderId)]
);

export const orderLines = sqliteTable(
  "order_lines",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    orderId: text("order_id").notNull(),
    shopifyLineId: text("shopify_line_id").notNull(),
    variantId: text("variant_id"),
    title: text("title").notNull(),
    purchasedQty: integer("purchased_qty").notNull(),
    refundedQty: integer("refunded_qty").notNull().default(0),
    priceMinor: integer("price_minor").notNull().default(0),
    state: text("state").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [uniqueIndex("order_lines_unique_idx").on(table.tenantId, table.orderId, table.shopifyLineId)]
);

export const refundRecords = sqliteTable(
  "refund_records",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    shopifyOrderId: text("shopify_order_id").notNull(),
    externalRefundId: text("external_refund_id").notNull(),
    shopifyLineId: text("shopify_line_id"),
    qty: integer("qty").notNull().default(0),
    kind: text("kind").notNull(),
    state: text("state").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [uniqueIndex("refund_records_unique_idx").on(table.tenantId, table.externalRefundId, table.shopifyLineId)]
);

export const entitlements = sqliteTable(
  "entitlements",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    orderId: text("order_id").notNull(),
    lineId: text("line_id").notNull(),
    state: text("state").notNull(),
    expiresAt: text("expires_at").notNull(),
    policySnapshot: text("policy_snapshot").notNull(),
    revokedReason: text("revoked_reason"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [uniqueIndex("entitlements_tenant_line_idx").on(table.tenantId, table.lineId)]
);

export const entitlementAssets = sqliteTable(
  "entitlement_assets",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    entitlementId: text("entitlement_id").notNull(),
    assetId: text("asset_id").notNull(),
    maxSessionsOverride: integer("max_sessions_override"),
  },
  (table) => [uniqueIndex("entitlement_assets_unique_idx").on(table.tenantId, table.entitlementId, table.assetId)]
);

export const portalTokens = sqliteTable("portal_tokens", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  orderId: text("order_id").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: text("expires_at").notNull(),
  revokedAt: text("revoked_at"),
  createdAt: text("created_at").notNull(),
});

export const otpChallenges = sqliteTable("otp_challenges", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  orderId: text("order_id").notNull(),
  codeMac: text("code_mac").notNull(),
  expiresAt: text("expires_at").notNull(),
  attempts: integer("attempts").notNull().default(0),
  consumedAt: text("consumed_at"),
  cooldownUntil: text("cooldown_until").notNull(),
  createdAt: text("created_at").notNull(),
});

export const customerSessions = sqliteTable("customer_sessions", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  orderId: text("order_id").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: text("expires_at").notNull(),
  revokedAt: text("revoked_at"),
  createdAt: text("created_at").notNull(),
});

export const downloadSessions = sqliteTable(
  "download_sessions",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    entitlementId: text("entitlement_id").notNull(),
    assetId: text("asset_id").notNull(),
    attemptNumber: integer("attempt_number").notNull(),
    requestKey: text("request_key").notNull(),
    state: text("state").notNull(),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    lastRenewedAt: text("last_renewed_at"),
  },
  (table) => [
    uniqueIndex("download_sessions_idempotency_idx").on(
      table.tenantId,
      table.entitlementId,
      table.assetId,
      table.requestKey
    ),
  ]
);

export const emailOutbox = sqliteTable(
  "email_outbox",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    orderId: text("order_id").notNull(),
    kind: text("kind").notNull(),
    generation: integer("generation").notNull().default(1),
    state: text("state").notNull(),
    attempts: integer("attempts").notNull().default(0),
    providerId: text("provider_id"),
    encryptedPayload: text("encrypted_payload"),
    leaseUntil: text("lease_until"),
    nextAttemptAt: text("next_attempt_at").notNull(),
    lastError: text("last_error"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [uniqueIndex("email_outbox_unique_idx").on(table.tenantId, table.orderId, table.kind, table.generation)]
);

export const auditEvents = sqliteTable("audit_events", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  actorType: text("actor_type").notNull(),
  actorId: text("actor_id").notNull(),
  action: text("action").notNull(),
  targetType: text("target_type").notNull(),
  targetId: text("target_id").notNull(),
  safeMetadata: text("safe_metadata").notNull().default("{}"),
  createdAt: text("created_at").notNull(),
});

export const rateLimits = sqliteTable("rate_limits", {
  key: text("key").primaryKey(),
  count: integer("count").notNull().default(0),
  windowExpiresAt: text("window_expires_at").notNull(),
});

export const adminSessions = sqliteTable("admin_sessions", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  expiresAt: text("expires_at").notNull(),
  revokedAt: text("revoked_at"),
  createdAt: text("created_at").notNull(),
});
