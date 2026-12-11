import { z } from "zod";

export const TenantPolicySchema = z.object({
  entitlementExpiryDays: z.number().int().min(1).max(365).default(7),
  maxDownloadSessionsPerAsset: z.number().int().min(1).max(50).default(3),
  downloadSessionWindowHours: z.number().int().min(1).max(168).default(24),
  signedUrlTtlSeconds: z.number().int().min(60).max(86400).default(7200),
  customerSessionTtlHours: z.number().int().min(1).max(72).default(12),
  otpTtlMinutes: z.number().int().min(1).max(60).default(10),
  otpMaxAttempts: z.number().int().min(1).max(10).default(5),
  otpResendCooldownSeconds: z.number().int().min(10).max(300).default(60),
  allowZeroPriceOrders: z.boolean().default(true),
  grantPerQuantity: z.boolean().default(false),
});

export type TenantPolicy = z.infer<typeof TenantPolicySchema>;

export const DEFAULT_TENANT_POLICY: TenantPolicy = TenantPolicySchema.parse({});

export const ErrorCode = {
  BAD_REQUEST: "BAD_REQUEST",
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  RATE_LIMITED: "RATE_LIMITED",
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  UNPROCESSABLE: "UNPROCESSABLE",
  SERVICE_UNAVAILABLE: "SERVICE_UNAVAILABLE",
  INVALID_SIGNATURE: "INVALID_SIGNATURE",
  ENTITLEMENT_EXPIRED: "ENTITLEMENT_EXPIRED",
  ENTITLEMENT_REVOKED: "ENTITLEMENT_REVOKED",
  QUOTA_EXHAUSTED: "QUOTA_EXHAUSTED",
  OTP_INVALID: "OTP_INVALID",
  OTP_EXPIRED: "OTP_EXPIRED",
  OTP_LOCKED: "OTP_LOCKED",
  OTP_COOLDOWN: "OTP_COOLDOWN",
} as const;

export type ErrorCodeType = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface ApiErrorResponse {
  error: {
    code: ErrorCodeType;
    message: string;
    correlationId: string;
  };
}

export const QueueMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("process_inbox"),
    inboxId: z.string().min(1),
    tenantId: z.string().min(1),
  }),
  z.object({
    type: z.literal("send_email"),
    outboxId: z.string().min(1),
    tenantId: z.string().min(1),
  }),
]);

export type QueueMessage = z.infer<typeof QueueMessageSchema>;

export const NormalizedOrderLineSchema = z.object({
  shopifyLineId: z.string().min(1),
  variantId: z.string().min(1).nullable(),
  productId: z.string().min(1).nullable(),
  title: z.string(),
  quantity: z.number().int().nonnegative(),
  priceMinor: z.number().int().nonnegative(),
});

export const NormalizedPaidOrderSchema = z.object({
  shopifyOrderId: z.string().min(1),
  displayNumber: z.string().min(1),
  email: z.string().email().nullable(),
  currency: z.string().min(3).max(10),
  financialStatus: z.string().min(1),
  test: z.boolean().default(false),
  lines: z.array(NormalizedOrderLineSchema),
});

export type NormalizedPaidOrder = z.infer<typeof NormalizedPaidOrderSchema>;

export const NormalizedRefundLineSchema = z.object({
  shopifyLineId: z.string().min(1),
  quantity: z.number().int().nonnegative(),
});

export const NormalizedRefundSchema = z.object({
  shopifyRefundId: z.string().min(1),
  shopifyOrderId: z.string().min(1),
  refundLines: z.array(NormalizedRefundLineSchema),
  fullOrderRefund: z.boolean().default(false),
});

export type NormalizedRefund = z.infer<typeof NormalizedRefundSchema>;

export const NormalizedCancelSchema = z.object({
  shopifyOrderId: z.string().min(1),
  cancelReason: z.string().nullable(),
});

export type NormalizedCancel = z.infer<typeof NormalizedCancelSchema>;

// Admin API schemas
export const CreateProductMappingSchema = z.object({
  externalVariantId: z.string().min(1).max(64),
  externalProductId: z.string().min(1).max(64).optional(),
  title: z.string().min(1).max(255),
  active: z.boolean().default(true),
  deliveryMode: z.enum(["auto", "manual"]).default("auto"),
  // null = inherit tenant default, 0 = unlimited, >= 1 = specific cap
  accessLimit: z.number().int().min(0).max(1000).nullable().default(null),
  expiryDaysOverride: z.number().int().min(1).max(3650).nullable().default(null),
  assetIds: z.array(z.string().min(1)).max(50).default([]),
});

export const CreateExternalAssetSchema = z.object({
  displayName: z.string().min(1).max(255),
  version: z.string().min(1).max(64).default("v1.0.0"),
  externalUrl: z
    .string()
    .url()
    .refine((u) => u.startsWith("https://"), { message: "External URL must use https://" }),
});

export const EmailTemplateSchema = z.object({
  subject: z.string().min(1).max(200),
  heading: z.string().min(1).max(200),
  bodyText: z.string().min(1).max(4000),
  buttonText: z.string().min(1).max(80).default("Open Download Portal"),
});

export type EmailTemplateConfig = z.infer<typeof EmailTemplateSchema>;

export const AdminLoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1).max(256),
});

export const ReplaceAssetSchema = z.object({
  newAssetId: z.string().min(1),
  applyToExistingOrders: z.boolean().default(true),
});

export const ExtendEntitlementSchema = z.object({
  expiresAt: z.string().datetime(),
  reason: z.string().min(3).max(500),
});

export const ResetEntitlementSchema = z.object({
  reason: z.string().min(3).max(500),
  maxDownloadSessionsPerAsset: z.number().int().min(1).max(50).optional(),
});

export const RevokeEntitlementSchema = z.object({
  reason: z.string().min(3).max(500),
});

export const InitUploadSchema = z.object({
  displayName: z.string().min(1).max(255),
  version: z.string().min(1).max(64),
  expectedSize: z.number().int().positive(),
  contentType: z.string().min(1).max(128).default("application/octet-stream"),
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  partSize: z.number().int().min(5 * 1024 * 1024).max(512 * 1024 * 1024).default(64 * 1024 * 1024),
});

export const SignUploadPartSchema = z.object({
  partNumber: z.number().int().min(1).max(10000),
});

export const CompleteUploadSchema = z.object({
  parts: z.array(
    z.object({
      partNumber: z.number().int().min(1).max(10000),
      etag: z.string().min(1),
    })
  ).min(1),
});

// Portal API schemas
export const OtpRequestSchema = z.object({
  locator: z.string().min(16),
});

export const OtpVerifySchema = z.object({
  locator: z.string().min(16),
  code: z.string().regex(/^\d{6}$/),
});

export const CreateDownloadSessionSchema = z.object({
  idempotencyKey: z.string().min(8).max(128),
});

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const k = 1024;
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), units.length - 1);
  const value = bytes / Math.pow(k, i);
  return `${value.toFixed(i >= 2 ? 2 : 0)} ${units[i]}`;
}
