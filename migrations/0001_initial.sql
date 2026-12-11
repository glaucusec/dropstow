-- RevSoliq Digital Delivery — Initial D1 Schema (SQLite)
-- All IDs are internal UUID/random strings; timestamps are UTC ISO-8601 TEXT; Shopify IDs are TEXT.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  shop_domain TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'suspended', 'uninstalled')),
  sender_email TEXT NOT NULL,
  support_email TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  storage_quota_bytes INTEGER NOT NULL DEFAULT 107374182400 CHECK (storage_quota_bytes >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memberships (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  verified_identity TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'operator', 'viewer')),
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, verified_identity)
);

CREATE TABLE IF NOT EXISTS shopify_app_installations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  shop_domain TEXT NOT NULL UNIQUE,
  encrypted_access_token TEXT NOT NULL,
  scopes TEXT NOT NULL,
  installed_at TEXT NOT NULL,
  uninstalled_at TEXT
);

CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  endpoint_id TEXT NOT NULL UNIQUE,
  secret_ref TEXT NOT NULL,
  allowed_topics TEXT NOT NULL, -- JSON array
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_inbox (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  topic TEXT NOT NULL,
  event_key TEXT NOT NULL,
  delivery_id TEXT,
  api_version TEXT,
  payload_hash TEXT NOT NULL,
  normalized_payload TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'processing', 'processed', 'failed', 'dlq', 'ignored')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_until TEXT,
  last_error TEXT,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  UNIQUE (tenant_id, topic, event_key)
);

CREATE INDEX IF NOT EXISTS idx_webhook_inbox_state_lease ON webhook_inbox(state, lease_until, received_at);
CREATE INDEX IF NOT EXISTS idx_webhook_inbox_tenant_delivery ON webhook_inbox(tenant_id, delivery_id);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  external_variant_id TEXT NOT NULL,
  external_product_id TEXT,
  title TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, external_variant_id)
);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  version TEXT NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  sha256 TEXT,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'quarantined', 'archived')),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_assets_tenant_state ON assets(tenant_id, state);

CREATE TABLE IF NOT EXISTS product_assets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  UNIQUE (tenant_id, product_id, asset_id)
);

CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  r2_upload_id TEXT NOT NULL,
  expected_size INTEGER NOT NULL CHECK (expected_size > 0),
  part_size INTEGER NOT NULL CHECK (part_size >= 5242880),
  state TEXT NOT NULL DEFAULT 'initiated' CHECK (state IN ('initiated', 'completed', 'aborted', 'expired', 'failed')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_uploads_tenant_state ON uploads(tenant_id, state, expires_at);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shopify_order_id TEXT NOT NULL,
  display_number TEXT NOT NULL,
  email TEXT,
  currency TEXT NOT NULL DEFAULT 'USD',
  payment_state TEXT NOT NULL CHECK (payment_state IN ('paid', 'partially_refunded', 'refunded', 'cancelled', 'review')),
  is_test INTEGER NOT NULL DEFAULT 0 CHECK (is_test IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, shopify_order_id)
);

CREATE INDEX IF NOT EXISTS idx_orders_tenant_created ON orders(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS order_lines (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  shopify_line_id TEXT NOT NULL,
  variant_id TEXT,
  title TEXT NOT NULL,
  purchased_qty INTEGER NOT NULL CHECK (purchased_qty >= 0),
  refunded_qty INTEGER NOT NULL DEFAULT 0 CHECK (refunded_qty >= 0),
  price_minor INTEGER NOT NULL DEFAULT 0 CHECK (price_minor >= 0),
  state TEXT NOT NULL CHECK (state IN ('active', 'unmapped', 'refunded', 'cancelled', 'review')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, order_id, shopify_line_id)
);

CREATE TABLE IF NOT EXISTS refund_records (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shopify_order_id TEXT NOT NULL,
  external_refund_id TEXT NOT NULL,
  shopify_line_id TEXT,
  qty INTEGER NOT NULL DEFAULT 0 CHECK (qty >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('refund', 'cancel')),
  state TEXT NOT NULL CHECK (state IN ('applied', 'tombstone', 'ambiguous')),
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, external_refund_id, shopify_line_id)
);

CREATE INDEX IF NOT EXISTS idx_refund_records_order ON refund_records(tenant_id, shopify_order_id);

CREATE TABLE IF NOT EXISTS entitlements (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  line_id TEXT NOT NULL REFERENCES order_lines(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('active', 'expired', 'revoked', 'suspended')),
  expires_at TEXT NOT NULL,
  policy_snapshot TEXT NOT NULL,
  revoked_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, line_id)
);

CREATE INDEX IF NOT EXISTS idx_entitlements_state_expiry ON entitlements(tenant_id, state, expires_at);

CREATE TABLE IF NOT EXISTS entitlement_assets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  entitlement_id TEXT NOT NULL REFERENCES entitlements(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  max_sessions_override INTEGER CHECK (max_sessions_override IS NULL OR max_sessions_override >= 1),
  UNIQUE (tenant_id, entitlement_id, asset_id)
);

CREATE TABLE IF NOT EXISTS portal_tokens (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS otp_challenges (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  code_mac TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  consumed_at TEXT,
  cooldown_until TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_otp_challenges_order ON otp_challenges(tenant_id, order_id, created_at DESC);

CREATE TABLE IF NOT EXISTS customer_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS download_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  entitlement_id TEXT NOT NULL REFERENCES entitlements(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
  request_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'expired', 'revoked')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_renewed_at TEXT,
  UNIQUE (tenant_id, entitlement_id, asset_id, request_key)
);

CREATE INDEX IF NOT EXISTS idx_download_sessions_quota ON download_sessions(tenant_id, entitlement_id, asset_id);

CREATE TABLE IF NOT EXISTS email_outbox (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('delivery', 'resend')),
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'failed', 'ambiguous', 'suppressed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  provider_id TEXT,
  encrypted_payload TEXT, -- Transiently holds encrypted portal token until email send resolves
  lease_until TEXT,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, order_id, kind, generation)
);

CREATE INDEX IF NOT EXISTS idx_email_outbox_due ON email_outbox(state, next_attempt_at, lease_until);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('system', 'admin', 'customer', 'webhook')),
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  safe_metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_events_tenant_time ON audit_events(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  window_expires_at TEXT NOT NULL
);
