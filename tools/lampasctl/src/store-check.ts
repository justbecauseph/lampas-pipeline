import { withAbortTimeout } from "./utils";

export const DEFAULT_MS_STORE_PRODUCT_ID = "9P9WWSV7L7RS";
const DEFAULT_STORE_TIMEOUT_MS = 15_000;
const STORE_FETCH_ATTEMPTS = 2;

function parseDotVersion(raw: string): number[] {
  const trimmed = raw.trim().replace(/^v/i, "");
  const core = trimmed.split(/[-+]/, 1)[0] ?? "";
  if (!/^\d+(?:\.\d+)*$/.test(core)) {
    throw new Error(`Invalid dotted version '${raw}'`);
  }
  return core.split(".").map((part) => Number.parseInt(part, 10));
}

/**
 * Compares two dotted numeric versions (e.g. "1.12.0.0" vs "1.9.0"), padding missing trailing
 * components with 0 so "1.9.0" === "1.9.0.0".
 */
export function compareDotVersions(a: string, b: string): number {
  const left = parseDotVersion(a);
  const right = parseDotVersion(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    if (l < r) return -1;
    if (l > r) return 1;
  }
  return 0;
}

export interface MsStoreCatalogState {
  highestVersion: string | null;
  versions: string[];
  installable: boolean;
}

export function parseMsStoreCatalog(payload: unknown): MsStoreCatalogState {
  const root = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  const products = Array.isArray(root?.Products) ? root.Products : null;
  if (!products || products.length !== 1) {
    throw new Error(
      `Unexpected Microsoft Store Display Catalog response: expected 1 product, found ${products ? products.length : 0}.`,
    );
  }

  const product = products[0] as Record<string, unknown>;
  const skus = Array.isArray(product?.DisplaySkuAvailabilities)
    ? product.DisplaySkuAvailabilities
    : [];

  const versionSet = new Set<string>();
  let installable = false;

  for (const skuEntry of skus) {
    if (!skuEntry || typeof skuEntry !== "object") continue;
    const entryObj = skuEntry as Record<string, unknown>;
    const sku = entryObj.Sku as Record<string, unknown> | undefined;
    const props = sku?.Properties as Record<string, unknown> | undefined;
    const packages = Array.isArray(props?.Packages) ? props.Packages : [];

    for (const pkg of packages) {
      const fullName =
        pkg && typeof pkg === "object"
          ? (pkg as Record<string, unknown>).PackageFullName
          : undefined;
      if (typeof fullName !== "string") continue;
      const versionPart = fullName.split("_")[1];
      if (!versionPart) continue;
      try {
        parseDotVersion(versionPart);
        versionSet.add(versionPart);
      } catch {
        // Ignore unparseable package name segments
      }
    }

    const availabilities = Array.isArray(entryObj.Availabilities) ? entryObj.Availabilities : [];
    for (const avail of availabilities) {
      const actions =
        avail &&
        typeof avail === "object" &&
        Array.isArray((avail as Record<string, unknown>).Actions)
          ? ((avail as Record<string, unknown>).Actions as unknown[])
          : [];
      if (actions.some((action) => action === "Purchase" || action === "Fulfill")) {
        installable = true;
      }
    }
  }

  const versions = Array.from(versionSet).sort(compareDotVersions);
  const highestVersion = versions.length > 0 ? versions[versions.length - 1] : null;
  return { highestVersion, versions, installable };
}

export interface VerifyStoreOptions {
  productId?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface VerifiedStoreLauncher {
  productId: string;
  storeVersion: string;
}

/**
 * Verifies that the public Microsoft Store Display Catalog currently serves an installable
 * Lampas Launcher version >= `minimumLauncherVersion`.
 */
export async function verifyMinimumLauncherInStore(
  minimumLauncherVersion: string,
  options: VerifyStoreOptions = {},
): Promise<VerifiedStoreLauncher> {
  // Validate the requested minimum format before making network calls.
  parseDotVersion(minimumLauncherVersion);

  const productId = (options.productId || DEFAULT_MS_STORE_PRODUCT_ID).trim();
  const timeoutMs = options.timeoutMs ?? DEFAULT_STORE_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;
  const url = `https://displaycatalog.mp.microsoft.com/v7.0/products?bigIds=${encodeURIComponent(productId)}&market=US&languages=en-US`;

  let lastError: unknown;
  for (let attempt = 1; attempt <= STORE_FETCH_ATTEMPTS; attempt++) {
    try {
      const payload = await withAbortTimeout(
        `querying Microsoft Store catalog for ${productId}`,
        async (signal) => {
          const res = await fetchFn(url, {
            signal,
            headers: { Accept: "application/json" },
          });
          if (!res.ok) {
            const err = new Error(
              `Microsoft Store catalog query returned HTTP ${res.status} ${res.statusText}`,
            );
            (err as any).retryable = res.status >= 500 || res.status === 429;
            throw err;
          }
          return (await res.json()) as unknown;
        },
        timeoutMs,
      );

      const state = parseMsStoreCatalog(payload);
      if (!state.installable || !state.highestVersion) {
        throw new Error(
          `Microsoft Store listing for product ${productId} has no installable package (installable=${state.installable}, version=${state.highestVersion ?? "none"}). Pass --skip-store-check to override.`,
        );
      }

      if (compareDotVersions(state.highestVersion, minimumLauncherVersion) < 0) {
        throw new Error(
          `Refusing to publish: pack requires minimumLauncherVersion ${minimumLauncherVersion}, but Microsoft Store (${productId}) currently serves ${state.highestVersion}. Wait for Store certification to finish so Store users are not locked out, or pass --skip-store-check to override.`,
        );
      }

      return { productId, storeVersion: state.highestVersion };
    } catch (err: any) {
      lastError = err;
      const isRetryable =
        err?.retryable === true ||
        err?.name === "TypeError" ||
        /Timed out/i.test(String(err?.message));
      if (!isRetryable || attempt >= STORE_FETCH_ATTEMPTS) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
  }

  throw lastError;
}
