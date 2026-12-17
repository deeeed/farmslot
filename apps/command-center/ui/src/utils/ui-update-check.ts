export const UI_UPDATE_FOCUS_MIN_INTERVAL_MS = 300_000;
export const UI_UPDATE_PERIODIC_INTERVAL_MS = 900_000;
export const FALLBACK_UI_INDEX_URL = './index.html';

interface ImportMetaWithBaseEnv extends ImportMeta {
  env?: {
    BASE_URL?: string;
  };
}

export type UiBundleUpdateCheckResult =
  | { status: 'update-available'; nextAsset: string }
  | { status: 'current' }
  | { status: 'error'; error: string };

export interface CheckForUiBundleUpdateOptions {
  currentAsset: string | null;
  fetchImpl?: typeof fetch;
  indexUrl?: string;
}

export interface DocumentScriptElementLike {
  getAttribute: (name: string) => string | null;
}

export interface DocumentQueryLike {
  querySelectorAll: (selector: string) => ArrayLike<DocumentScriptElementLike>;
}

export interface WindowFocusTargetLike {
  addEventListener: (type: 'focus', listener: () => void) => void;
  removeEventListener: (type: 'focus', listener: () => void) => void;
}

export interface DocumentVisibilityTargetLike {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener: (type: 'visibilitychange', listener: () => void) => void;
  removeEventListener: (type: 'visibilitychange', listener: () => void) => void;
}

export type UiUpdateTimerHandle = ReturnType<typeof setInterval> | number;

export interface CreateUiUpdatePollerOptions {
  currentAsset: string | null;
  onUpdateAvailable: (nextAsset: string) => void;
  onError?: (error: string) => void;
  fetchImpl?: typeof fetch;
  indexUrl?: string;
  focusThrottleMs?: number;
  periodicIntervalMs?: number;
  now?: () => number;
  win?: WindowFocusTargetLike;
  doc?: DocumentVisibilityTargetLike;
  setIntervalFn?: (callback: () => void, ms: number) => UiUpdateTimerHandle;
  clearIntervalFn?: (handle: UiUpdateTimerHandle) => void;
}

export interface UiUpdatePoller {
  checkNow: () => Promise<UiBundleUpdateCheckResult>;
  dispose: () => void;
}

const SCRIPT_TAG_RE = /<script\b([^>]*)>/gi;
const ATTR_TYPE_MODULE_RE = /\btype\s*=\s*(?:"module"|'module'|module(?:\s|$))/i;
const ATTR_SRC_RE = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i;
const ENTRY_ASSET_SEGMENT_RE = /(?:^|\/)(assets\/index-[^/?#\s]+\.js)(?:[?#].*)?$/;

/**
 * Resolves the `index.html` URL for a configured Vite `BASE_URL` (e.g.
 * `/cc/` -> `/cc/index.html`, `/` -> `/index.html`), falling back to
 * `./index.html` when `BASE_URL` is absent (such as in Node test runners).
 * Desktop serves a synced gateway bundle built with base `/` at `/cc/` and
 * returns 404 for `/index.html`, so a root base under a `/cc` document
 * resolves `/cc/index.html`.
 */
export function resolveUiIndexUrl(
  baseUrl?: string | null,
  locationPathname?: string | null,
): string {
  if (typeof baseUrl !== 'string') return FALLBACK_UI_INDEX_URL;
  const trimmed = baseUrl.trim();
  if (!trimmed) return FALLBACK_UI_INDEX_URL;
  const desktopDocument =
    locationPathname === '/cc' || locationPathname?.startsWith('/cc/') === true;
  if ((trimmed === '/' || trimmed === './') && desktopDocument) return '/cc/index.html';
  const normalizedBase = trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
  return `${normalizedBase}index.html`;
}

/**
 * Returns the default `index.html` URL derived from Vite's `import.meta.env.BASE_URL`
 * and the current document path.
 */
export function getDefaultUiIndexUrl(): string {
  const meta = import.meta as ImportMetaWithBaseEnv;
  const pathname = typeof location === 'undefined' ? undefined : location.pathname;
  return resolveUiIndexUrl(meta.env?.BASE_URL, pathname);
}

/**
 * Normalizes a Vite entry asset path or URL down to its fingerprinted
 * `assets/index-<hash>.js` key, returning `null` for non-built dev paths.
 */
export function normalizeEntryAssetKey(asset: string | null | undefined): string | null {
  if (typeof asset !== 'string') return null;
  const trimmed = asset.trim();
  if (!trimmed) return null;
  const match = ENTRY_ASSET_SEGMENT_RE.exec(trimmed);
  return match ? match[1] : null;
}

/**
 * Extracts the primary fingerprinted Vite module entry script `src` from an
 * `index.html` document string (e.g. `/assets/index-OgucMT7B.js` or
 * `./assets/index-OgucMT7B.js`). Returns `null` for Vite dev HTML.
 */
export function extractIndexEntryAsset(html: string): string | null {
  SCRIPT_TAG_RE.lastIndex = 0;
  for (let match = SCRIPT_TAG_RE.exec(html); match; match = SCRIPT_TAG_RE.exec(html)) {
    const attrs = match[1] ?? '';
    if (!ATTR_TYPE_MODULE_RE.test(attrs)) continue;
    const srcMatch = ATTR_SRC_RE.exec(attrs);
    const src = srcMatch ? (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '').trim() : '';
    if (src && normalizeEntryAssetKey(src) !== null) {
      return src;
    }
  }
  return null;
}

/**
 * Reads the currently loaded page's built Vite entry script asset.
 * Returns `null` in Vite dev server mode (where `/src/main.ts` is loaded),
 * so HMR dev sessions are never falsely flagged as stale builds.
 */
export function getCurrentLoadedEntryAsset(
  doc: DocumentQueryLike | undefined = typeof document !== 'undefined' ? document : undefined,
): string | null {
  if (!doc) return null;
  const scripts = doc.querySelectorAll('script[type="module"][src]');
  for (let index = 0; index < scripts.length; index += 1) {
    const src = scripts[index]?.getAttribute('src')?.trim() ?? '';
    if (src && normalizeEntryAssetKey(src) !== null) {
      return src;
    }
  }
  return null;
}

/**
 * Fetches the hosted `index.html` with `cache: 'no-store'` and compares its
 * fingerprinted Vite entry asset against the currently loaded asset.
 */
export async function checkForUiBundleUpdate({
  currentAsset,
  fetchImpl = globalThis.fetch,
  indexUrl = getDefaultUiIndexUrl(),
}: CheckForUiBundleUpdateOptions): Promise<UiBundleUpdateCheckResult> {
  const currentKey = normalizeEntryAssetKey(currentAsset);
  if (!currentKey) {
    return { status: 'current' };
  }

  try {
    const response = await fetchImpl(indexUrl, {
      cache: 'no-store',
      headers: { accept: 'text/html' },
    });
    if (!response.ok) {
      return {
        status: 'error',
        error: `Failed to check UI build (${response.status} ${response.statusText || 'HTTP error'}).`,
      };
    }
    const html = await response.text();
    const nextAsset = extractIndexEntryAsset(html);
    const nextKey = normalizeEntryAssetKey(nextAsset);
    if (!nextAsset || !nextKey) {
      return {
        status: 'error',
        error: 'Could not find a fingerprinted Vite entry asset in index.html.',
      };
    }
    if (nextKey !== currentKey) {
      return { status: 'update-available', nextAsset };
    }
    return { status: 'current' };
  } catch (error: unknown) {
    return {
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Creates a throttled focus/visibility + periodic Command Center UI build poller.
 * Automatically disables itself when `currentAsset` is `null` (Vite dev mode).
 */
export function createUiUpdatePoller({
  currentAsset,
  onUpdateAvailable,
  onError,
  fetchImpl = globalThis.fetch,
  indexUrl = getDefaultUiIndexUrl(),
  focusThrottleMs = UI_UPDATE_FOCUS_MIN_INTERVAL_MS,
  periodicIntervalMs = UI_UPDATE_PERIODIC_INTERVAL_MS,
  now = Date.now,
  win = typeof window !== 'undefined' ? window : undefined,
  doc = typeof document !== 'undefined' ? document : undefined,
  setIntervalFn = (callback, ms) => setInterval(callback, ms),
  clearIntervalFn = (handle) => clearInterval(handle),
}: CreateUiUpdatePollerOptions): UiUpdatePoller {
  const currentKey = normalizeEntryAssetKey(currentAsset);
  if (!currentKey) {
    return {
      checkNow: async () => ({ status: 'current' }),
      dispose: () => undefined,
    };
  }

  let disposed = false;
  let lastCheckedAtMs: number | null = null;
  let inFlight: Promise<UiBundleUpdateCheckResult> | null = null;

  const reportError = (error: string): void => {
    if (onError) {
      onError(error);
    } else {
      console.warn('[ui-update-check] failed to check for UI bundle update:', error);
    }
  };

  const checkNow = (): Promise<UiBundleUpdateCheckResult> => {
    if (disposed) return Promise.resolve({ status: 'current' });
    if (inFlight) return inFlight;

    // Record check start timestamp so periodic 15-minute polls stay on cadence
    // even when network responses take hundreds of milliseconds.
    lastCheckedAtMs = now();

    inFlight = (async () => {
      const result = await checkForUiBundleUpdate({
        currentAsset,
        fetchImpl,
        indexUrl,
      });
      if (!disposed) {
        if (result.status === 'update-available') {
          try {
            onUpdateAvailable(result.nextAsset);
          } catch (callbackError: unknown) {
            reportError(
              callbackError instanceof Error ? callbackError.message : String(callbackError),
            );
          }
        } else if (result.status === 'error') {
          reportError(result.error);
        }
      }
      return result;
    })().finally(() => {
      inFlight = null;
    });

    return inFlight;
  };

  const shouldCheckWithInterval = (minIntervalMs: number): boolean => {
    if (disposed || inFlight !== null) return false;
    if (lastCheckedAtMs === null) return true;
    const elapsedMs = now() - lastCheckedAtMs;
    return elapsedMs >= Math.max(0, minIntervalMs);
  };

  const handleFocus = (): void => {
    if (shouldCheckWithInterval(focusThrottleMs)) {
      void checkNow();
    }
  };

  const handleVisibilityChange = (): void => {
    if (doc && doc.visibilityState !== 'visible') return;
    if (shouldCheckWithInterval(focusThrottleMs)) {
      void checkNow();
    }
  };

  win?.addEventListener('focus', handleFocus);
  doc?.addEventListener('visibilitychange', handleVisibilityChange);

  const timerHandle = setIntervalFn(() => {
    if (doc && doc.visibilityState === 'hidden') return;
    if (shouldCheckWithInterval(periodicIntervalMs)) {
      void checkNow();
    }
  }, periodicIntervalMs);

  return {
    checkNow,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      win?.removeEventListener('focus', handleFocus);
      doc?.removeEventListener('visibilitychange', handleVisibilityChange);
      clearIntervalFn(timerHandle);
    },
  };
}
