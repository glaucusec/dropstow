import * as React from "react";
import { CreateExternalAssetSchema, CreateProductMappingSchema, formatBytes } from "@dropstow/contracts";
import { uploadAsset } from "@/lib/multipart-upload";
import { shopifyAppRequest } from "@/lib/shopify-app-api";

interface Asset {
  id: string;
  kind: string;
  display_name: string;
  bytes: number;
  version: string;
  state: string;
}

interface Variant {
  id: string;
  external_variant_id: string;
  title: string;
  active: number;
  delivery_mode: "auto" | "manual";
  access_limit: number | null;
  expiry_days_override: number | null;
}

interface VariantCatalog {
  products: Variant[];
  mappings: Array<{ product_id: string; asset_id: string }>;
}

export function ShopifyCatalog({ revision }: { revision: number }) {
  const [view, setView] = React.useState<"files" | "products">("files");
  const [catalog, setCatalog] = React.useState<VariantCatalog | null>(null);
  const [assets, setAssets] = React.useState<Asset[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const pending = React.useRef(false);
  const [file, setFile] = React.useState<File | null>(null);
  const [progress, setProgress] = React.useState<number | null>(null);
  const [productId, setProductId] = React.useState("");
  const [assetIds, setAssetIds] = React.useState<string[]>([]);
  const [replacementSource, setReplacementSource] = React.useState("");
  const product = catalog?.products.find((item) => item.id === productId);
  const readyAssets = assets.filter((item) => item.state === "ready");

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const [nextCatalog, files] = await Promise.all([
        shopifyAppRequest<VariantCatalog>("/catalog/products"),
        shopifyAppRequest<{ assets: Asset[] }>("/catalog/assets"),
      ]);
      setCatalog(nextCatalog);
      setAssets(files.assets);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not load files and products.");
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => { void load(); }, [load, revision]);

  function selectProduct(id: string) {
    setProductId(id);
    setAssetIds(catalog?.mappings.filter((item) => item.product_id === id).map((item) => item.asset_id) ?? []);
  }

  async function submit(
    event: React.SubmitEvent<HTMLFormElement>,
    save: (data: FormData) => Promise<string>,
  ) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    const form = event.currentTarget;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const message = await save(new FormData(form));
      form.reset();
      setNotice(message);
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not save your changes.");
    } finally {
      pending.current = false;
      setBusy(false);
      setProgress(null);
    }
  }

  return (
    <>
      <s-section accessibilityLabel="Catalog navigation">
        <s-stack direction="inline" gap="small">
          <s-button variant={view === "files" ? "primary" : "secondary"} aria-pressed={view === "files"}
            disabled={busy} onClick={() => setView("files")}>Files</s-button>
          <s-button variant={view === "products" ? "primary" : "secondary"} aria-pressed={view === "products"}
            disabled={busy} onClick={() => setView("products")}>Product mapping</s-button>
        </s-stack>
      </s-section>
      {error && <s-banner tone="critical" heading="Catalog request failed">{error}</s-banner>}
      {notice && <s-banner tone="success">{notice}</s-banner>}
      {loading && <s-section><s-spinner accessibilityLabel="Loading files and products" /></s-section>}
      {!catalog && !loading && (
        <s-section><s-button onClick={() => { setError(""); void load(); }}>Retry loading catalog</s-button></s-section>
      )}
      {catalog && view === "files" && (
        <>
          <s-section heading="Add files">
            <div className="grid gap-5 sm:grid-cols-2">
              <form onSubmit={(event) => void submit(event, async (data) => {
                if (!file) throw new Error("Choose a file to upload.");
                await uploadAsset(file, String(data.get("version") ?? ""), (path, body) =>
                  shopifyAppRequest(`/catalog${path}`, "POST", body), setProgress);
                setFile(null);
                return `Uploaded ${file.name}.`;
              })}>
                <s-stack gap="base">
                  <s-heading>Upload a file</s-heading>
                  <s-drop-zone label="File" disabled={busy} onChange={(event) =>
                    setFile(event.currentTarget.files?.[0] ?? null)} />
                  <s-text-field name="version" label="Version" value="v1.0.0" maxLength={64} required />
                  {progress !== null && <p role="status">{progress === 100 ? "Finalizing upload…" : `Uploading… ${progress}%`}</p>}
                  <s-button type="submit" variant="primary" disabled={busy || loading || !file}>Upload file</s-button>
                </s-stack>
              </form>

              <form onSubmit={(event) => void submit(event, async (data) => {
                const asset = CreateExternalAssetSchema.parse({
                  displayName: String(data.get("name") ?? "").trim(),
                  externalUrl: String(data.get("url") ?? "").trim(),
                });
                await shopifyAppRequest("/catalog/assets/external", "POST", asset);
                return `Added ${asset.displayName}.`;
              })}>
                <s-stack gap="base">
                  <s-heading>Add an external link</s-heading>
                  <s-text-field name="name" label="Display name" maxLength={255} required />
                  <s-url-field name="url" label="File URL" placeholder="https://example.com/file.zip" required />
                  <s-button type="submit" disabled={busy || loading}>Add link</s-button>
                </s-stack>
              </form>
            </div>
          </s-section>

          <s-section heading="File library">
            {assets.length ? (
              <s-table>
                <s-table-header-row>
                  <s-table-header listSlot="primary">File</s-table-header>
                  <s-table-header listSlot="labeled">Size</s-table-header>
                  <s-table-header listSlot="labeled">Status</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {assets.map((asset) => (
                    <s-table-row key={asset.id}>
                      <s-table-cell>
                        <s-stack gap="small">
                          <s-text type="strong">{asset.display_name}</s-text>
                          <s-text color="subdued">{asset.version}</s-text>
                        </s-stack>
                      </s-table-cell>
                      <s-table-cell>{asset.kind === "external_url" ? "External link" : formatBytes(asset.bytes)}</s-table-cell>
                      <s-table-cell><s-badge tone={asset.state === "ready" ? "success" : "neutral"}>{asset.state}</s-badge></s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            ) : <s-paragraph color="subdued">Upload a file or add a link to start your library.</s-paragraph>}
          </s-section>

          {readyAssets.length > 1 && (
            <s-section heading="Replace a file">
              <form onSubmit={(event) => void submit(event, async (data) => {
                const newAssetId = String(data.get("replacement") ?? "");
                if (!replacementSource || !newAssetId || replacementSource === newAssetId) {
                  throw new Error("Choose a different file for the replacement.");
                }
                await shopifyAppRequest(`/catalog/assets/${encodeURIComponent(replacementSource)}/replace`, "POST", {
                  newAssetId,
                  applyToExistingOrders: data.has("existingOrders"),
                });
                setReplacementSource("");
                selectProduct("");
                return "Updated product mappings and archived the original file.";
              })}>
                <s-stack gap="base">
                  <s-paragraph>Replacement updates the files attached to product variants and archives the original file.</s-paragraph>
                  <s-select label="File to replace" placeholder="Choose a file" value={replacementSource}
                    onChange={(event) => setReplacementSource(event.currentTarget.value)}>
                    {readyAssets.map((asset) => <s-option key={asset.id} value={asset.id}>{asset.display_name} · {asset.version}</s-option>)}
                  </s-select>
                  <s-select key={replacementSource} name="replacement" label="Replacement file" placeholder="Choose a replacement" required>
                    {readyAssets.filter((asset) => asset.id !== replacementSource).map((asset) =>
                      <s-option key={asset.id} value={asset.id}>{asset.display_name} · {asset.version}</s-option>)}
                  </s-select>
                  <s-checkbox name="existingOrders" label="Also update active download access for existing orders" />
                  <s-button type="submit" disabled={busy || loading || !replacementSource}>Replace file</s-button>
                </s-stack>
              </form>
            </s-section>
          )}
        </>
      )}

      {catalog && view === "products" && (
        <s-section heading="Attach files to products">
          {catalog.products.length ? (
            <s-stack gap="base">
              <s-select label="Product variant" placeholder="Choose a variant" value={productId}
                disabled={busy || loading} onChange={(event) => selectProduct(event.currentTarget.value)}>
                {catalog.products.map((variant) => (
                  <s-option key={variant.id} value={variant.id}>{variant.title} · {variant.external_variant_id}</s-option>
                ))}
              </s-select>
              {product && (
                <form key={product.id} onSubmit={(event) => void submit(event, async (data) => {
                  if (!assetIds.length) throw new Error("Select at least one file to attach.");
                  const accessLimit = String(data.get("accessLimit") ?? "");
                  const mapping = CreateProductMappingSchema.parse({
                    externalVariantId: product.external_variant_id,
                    title: product.title,
                    active: Boolean(product.active),
                    deliveryMode: data.get("deliveryMode"),
                    accessLimit: accessLimit ? Number(accessLimit) : null,
                    expiryDaysOverride: product.expiry_days_override,
                    assetIds,
                  });
                  await shopifyAppRequest("/catalog/products", "POST", mapping);
                  setProductId("");
                  setAssetIds([]);
                  return `Saved files for ${product.title}.`;
                })}>
                  <s-stack gap="base">
                    <s-select label="Delivery method" name="deliveryMode" value={product.delivery_mode}>
                      <s-option value="auto">Send access automatically after payment</s-option>
                      <s-option value="manual">Release access manually</s-option>
                    </s-select>
                    <s-number-field name="accessLimit" label="Download limit" min={0} max={1000} step={1}
                      value={product.access_limit == null ? "" : String(product.access_limit)}
                      details="Leave blank to use your store default. Enter 0 for unlimited downloads." />
                    <s-heading>Files</s-heading>
                    {assets.filter((asset) => asset.state === "ready" || assetIds.includes(asset.id)).map((asset) => (
                      <s-checkbox key={asset.id} checked={assetIds.includes(asset.id)} disabled={busy}
                        label={`${asset.display_name} · ${asset.version}`}
                        onChange={(event) => {
                          const checked = event.currentTarget.checked;
                          setAssetIds((ids) => {
                            if (!checked) return ids.filter((id) => id !== asset.id);
                            return ids.includes(asset.id) ? ids : [...ids, asset.id];
                          });
                        }} />
                    ))}
                    {!readyAssets.length && <s-paragraph>Add a file to the library before mapping a variant.</s-paragraph>}
                    <s-button type="submit" variant="primary" disabled={busy || loading || !assetIds.length}>Save mapping</s-button>
                  </s-stack>
                </form>
              )}
            </s-stack>
          ) : <s-paragraph color="subdued">Sync products to start attaching files to variants.</s-paragraph>}
        </s-section>
      )}
    </>
  );
}
