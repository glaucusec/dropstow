-- Local development seed for demo tenant
INSERT OR IGNORE INTO tenants (
  id, slug, name, shop_domain, state, sender_email, support_email, policy_json, created_at, updated_at
) VALUES (
  'tenant-demo',
  'demo-store',
  'Demo Studio',
  'demo-store.myshopify.com',
  'active',
  'downloads@example.com',
  'support@example.com',
  '{"entitlementExpiryDays":7,"maxDownloadSessionsPerAsset":3,"downloadSessionWindowHours":24,"signedUrlTtlSeconds":7200,"customerSessionTtlHours":12,"otpTtlMinutes":10,"otpMaxAttempts":5,"otpResendCooldownSeconds":60,"allowZeroPriceOrders":true,"grantPerQuantity":false}',
  '2026-12-11T00:00:00.000Z',
  '2026-12-11T00:00:00.000Z'
);

INSERT OR IGNORE INTO memberships (
  id, tenant_id, verified_identity, role, created_at
) VALUES (
  'mem-dev-1',
  'tenant-demo',
  'dev-operator@example.com',
  'owner',
  '2026-12-11T00:00:00.000Z'
);

INSERT OR IGNORE INTO webhook_endpoints (
  id, tenant_id, endpoint_id, secret_ref, allowed_topics, enabled, created_at
) VALUES (
  'we-demo',
  'tenant-demo',
  'demo-webhook-v1',
  'SHOPIFY_WEBHOOK_SECRET_DEFAULT',
  '["orders/paid","orders/cancelled","refunds/create"]',
  1,
  '2026-12-11T00:00:00.000Z'
);
