import {
  checkForUiBundleUpdate,
  getCurrentLoadedEntryAsset,
  normalizeEntryAssetKey,
} from './ui-update-check.js';

export const STALE_CHUNK_RELOAD_KEY = 'farmslot.cc.staleChunkReload';

/** Vite's `vite:preloadError`. */
export interface ChunkFailure extends Event {
  /** Set by who holds what a reload would lose. The load itself still fails. */
  held?: boolean;
}

/** A `vite:preloadError` listener for as long as a reload would lose what the user made. */
export const keepPage = (failure: ChunkFailure): void => {
  failure.held = true;
};

export interface StaleChunkReloadOptions {
  currentAsset: string | null;
  getStorage?: () => Pick<Storage, 'getItem' | 'setItem'>;
  reload?: () => void;
  fetchImpl?: typeof fetch;
  indexUrl?: string;
}

/**
 * A lazy chunk of an older deploy 404s once the server holds a newer build.
 * The returned handler reloads once per build when `index.html` confirms a
 * newer entry asset, keeping the URL and hash, and resolves `true` when it
 * reloaded. The session stamp holds the build that failed, so a reload that
 * lands on the same build cannot loop; any other case keeps the lazy-view
 * error UI. So does a
 * failure that a listener marked `held`. Returns `null` for dev builds without a fingerprinted entry.
 */
export function createStaleChunkReloadHandler({
  currentAsset,
  getStorage = () => sessionStorage,
  reload = () => window.location.reload(),
  fetchImpl,
  indexUrl,
}: StaleChunkReloadOptions): ((failure: ChunkFailure) => Promise<boolean>) | null {
  const build = normalizeEntryAssetKey(currentAsset);
  if (!build) return null;
  let checking = false;
  return async (failure) => {
    if (checking) return false;
    try {
      if (getStorage().getItem(STALE_CHUNK_RELOAD_KEY) === build) return false;
    } catch {
      // Storage blocked: without a stamp a reload could loop, so keep the error UI.
      return false;
    }
    checking = true;
    const result = await checkForUiBundleUpdate({ currentAsset, fetchImpl, indexUrl });
    checking = false;
    if (result.status !== 'update-available' || failure.held) return false;
    try {
      getStorage().setItem(STALE_CHUNK_RELOAD_KEY, build);
    } catch {
      // Same as above: no stamp, no reload.
      return false;
    }
    reload();
    return true;
  };
}

/** Wires the handler to Vite's `vite:preloadError` for the loaded build. */
export function installStaleChunkReload(): void {
  const handler = createStaleChunkReloadHandler({ currentAsset: getCurrentLoadedEntryAsset() });
  if (handler) window.addEventListener('vite:preloadError', handler);
}
