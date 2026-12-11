export async function shopifyAppRequest<T>(path: string, method: "GET" | "POST" = "GET", body?: unknown): Promise<T> {
  const bridge = (window as Window & { shopify?: { idToken?: () => Promise<string> } }).shopify;
  const token = await bridge?.idToken?.();
  if (!token) throw new Error("Reopen Dropstow from Shopify Admin and try again.");

  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`/shopify/api${path}`, { method, headers, body: JSON.stringify(body) });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error?.message ?? "The store request could not be completed.");
  return data as T;
}
