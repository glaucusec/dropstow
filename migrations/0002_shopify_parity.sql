-- Migration 0002: Shopify Digital Downloads Parity
-- Adds per-variant delivery_mode & access_limit, external_url assets, pending_manual entitlements, and custom email templates.

PRAGMA foreign_keys = OFF;

-- 1. Extend tenants with custom email template JSON
ALTER TABLE tenants ADD COLUMN email_template_json TEXT;

-- 2. Extend products with per-variant delivery_mode, access_limit (NULL=inherit, 0=unlimited, >=1=cap), expiry_days_override
ALTER TABLE products ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'auto' CHECK (delivery_mode IN ('auto', 'manual'));
ALTER TABLE products ADD COLUMN access_limit INTEGER DEFAULT NULL CHECK (access_limit IS NULL OR access_limit >= 0);
ALTER TABLE products ADD COLUMN expiry_days_override INTEGER DEFAULT NULL CHECK (expiry_days_override IS NULL OR expiry_days_override >= 1);

-- 3. Recreate assets table to support kind ('r2' | 'external_url'), external_url, and nullable object_key
CREATE TABLE assets_new (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'r2' CHECK (kind IN ('r2', 'external_url')),
  display_name TEXT NOT NULL,
  version TEXT NOT NULL,
  object_key TEXT UNIQUE,
  external_url TEXT,
  bytes INTEGER NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  sha256 TEXT,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'quarantined', 'archived')),
  created_at TEXT NOT NULL
);

INSERT INTO assets_new (id, tenant_id, kind, display_name, version, object_key, external_url, bytes, sha256, content_type, state, created_at)
SELECT id, tenant_id, 'r2', display_name, version, object_key, NULL, bytes, sha256, content_type, state, created_at FROM assets;

DROP TABLE assets;
ALTER TABLE assets_new RENAME TO assets;
CREATE INDEX idx_assets_tenant_state ON assets(tenant_id, state);

-- 4. Recreate entitlements table to allow 'pending_manual' state
CREATE TABLE entitlements_new (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  line_id TEXT NOT NULL REFERENCES order_lines(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('active', 'pending_manual', 'expired', 'revoked', 'suspended')),
  expires_at TEXT NOT NULL,
  policy_snapshot TEXT NOT NULL,
  revoked_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, line_id)
);

INSERT INTO entitlements_new (id, tenant_id, order_id, line_id, state, expires_at, policy_snapshot, revoked_reason, created_at, updated_at)
SELECT id, tenant_id, order_id, line_id, state, expires_at, policy_snapshot, revoked_reason, created_at, updated_at FROM entitlements;

DROP TABLE entitlements;
ALTER TABLE entitlements_new RENAME TO entitlements;
CREATE INDEX idx_entitlements_state_expiry ON entitlements(tenant_id, state, expires_at);

-- 5. Recreate entitlement_assets to allow max_sessions_override = 0 (unlimited)
CREATE TABLE entitlement_assets_new (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  entitlement_id TEXT NOT NULL REFERENCES entitlements(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  max_sessions_override INTEGER CHECK (max_sessions_override IS NULL OR max_sessions_override >= 0),
  UNIQUE (tenant_id, entitlement_id, asset_id)
);

INSERT INTO entitlement_assets_new (id, tenant_id, entitlement_id, asset_id, max_sessions_override)
SELECT id, tenant_id, entitlement_id, asset_id, max_sessions_override FROM entitlement_assets;

DROP TABLE entitlement_assets;
ALTER TABLE entitlement_assets_new RENAME TO entitlement_assets;

PRAGMA foreign_keys = ON;
