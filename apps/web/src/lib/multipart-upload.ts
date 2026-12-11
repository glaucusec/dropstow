import { InitUploadSchema } from "@dropstow/contracts";

export async function uploadAsset(
  file: File,
  version: string,
  post: <T>(path: string, body?: unknown) => Promise<T>,
  onProgress: (percent: number) => void,
) {
  const partSize = 64 * 1024 * 1024;
  const totalParts = Math.ceil(file.size / partSize);
  if (totalParts > 10000) throw new Error("This file is too large to upload.");
  const upload = InitUploadSchema.safeParse({
    displayName: file.name,
    version: version.trim(),
    expectedSize: file.size,
    contentType: file.type || "application/octet-stream",
    partSize,
  });
  if (!upload.success) throw new Error(upload.error.issues[0]?.message ?? "Invalid upload details.");

  const { uploadId } = await post<{ uploadId: string }>("/uploads/init", upload.data);
  const uploadPath = `/uploads/${encodeURIComponent(uploadId)}`;
  const parts: Array<{ partNumber: number; etag: string }> = [];
  try {
    onProgress(0);
    for (let partNumber = 1; partNumber <= totalParts; partNumber++) {
      const { signedUrl } = await post<{ signedUrl: string }>(`${uploadPath}/parts`, { partNumber });
      const start = (partNumber - 1) * partSize;
      const response = await fetch(signedUrl, { method: "PUT", body: file.slice(start, start + partSize) });
      if (!response.ok) throw new Error(`Part ${partNumber} upload failed (${response.status})`);
      const etag = response.headers.get("etag");
      if (!etag) throw new Error("The upload service did not return a part identifier.");
      parts.push({ partNumber, etag: etag.replace(/"/g, "") });
      onProgress(Math.round(partNumber / totalParts * 100));
    }
    await post(`${uploadPath}/complete`, { parts });
  } catch (error) {
    await post(`${uploadPath}/abort`).catch(() => {});
    throw error;
  }
}
