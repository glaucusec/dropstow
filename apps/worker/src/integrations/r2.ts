import { AwsClient } from "aws4fetch";
import type { Env } from "../types.js";

function sanitizeFilename(name: string): string {
  return name.replace(/[^\w.\- ()]/g, "_").slice(0, 180) || "download.bin";
}

function getAwsClient(env: Env): AwsClient {
  if (!env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY || !env.R2_ACCOUNT_ID) {
    throw new Error("R2 S3 presigning credentials are not configured");
  }
  return new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    service: "s3",
    region: "auto",
  });
}

export async function createPresignedR2GetUrl(
  env: Env,
  params: {
    objectKey: string;
    downloadFilename: string;
    ttlSeconds: number;
  }
): Promise<string> {
  const client = getAwsClient(env);
  const safeName = sanitizeFilename(params.downloadFilename);
  const ttl = Math.max(60, Math.min(86400, Math.floor(params.ttlSeconds)));

  const url = new URL(
    `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET_NAME}/${params.objectKey}`
  );
  url.searchParams.set("X-Amz-Expires", String(ttl));
  url.searchParams.set(
    "response-content-disposition",
    `attachment; filename="${safeName}"`
  );

  const signed = await client.sign(
    new Request(url.toString(), { method: "GET" }),
    { aws: { signQuery: true } }
  );
  return signed.url;
}

export async function createPresignedR2UploadPartUrl(
  env: Env,
  params: {
    objectKey: string;
    uploadId: string;
    partNumber: number;
    ttlSeconds?: number;
  }
): Promise<string> {
  const client = getAwsClient(env);
  const ttl = Math.max(60, Math.min(3600, params.ttlSeconds ?? 900));

  const url = new URL(
    `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET_NAME}/${params.objectKey}`
  );
  url.searchParams.set("partNumber", String(params.partNumber));
  url.searchParams.set("uploadId", params.uploadId);
  url.searchParams.set("X-Amz-Expires", String(ttl));

  const signed = await client.sign(
    new Request(url.toString(), { method: "PUT" }),
    { aws: { signQuery: true } }
  );
  return signed.url;
}
