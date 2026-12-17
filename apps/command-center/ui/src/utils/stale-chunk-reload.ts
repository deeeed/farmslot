import {
  checkForUiBundleUpdate,
  getCurrentLoadedEntryAsset,
  normalizeEntryAssetKey,
} from './ui-update-check.js';

export const STALE_CHUNK_RELOAD_KEY = 'farmslot.cc.staleChunkReload';

/**
 * A lazy chunk of an older deploy 404s once the server holds a newer build.
 * Vite reports that as `vite:preloadError`; reload once per build when
 * `index.html` confirms a newer entry asset, keeping the URL and hash. The
 * session stamp holds the build that failed, so a reload that lands on the same
 * build cannot loop; any other case keeps the lazy-view error UI.
 */
export function installStaleChunkReload(): void {
  const currentAsset = getCurrentLoadedEntryAsset();
  const build = normalizeEntryAssetKey(currentAsset);
  if (!build) return;
  let checking = false;
  window.addEventListener('vite:preloadError', () => {
    if (checking) return;
    try {
      if (sessionStorage.getItem(STALE_CHUNK_RELOAD_KEY) === build) return;
    } catch {
      return;
    }
    checking = true;
    void checkForUiBundleUpdate({ currentAsset }).then((result) => {
      checking = false;
      if (result.status !== 'update-available') return;
      try {
        sessionStorage.setItem(STALE_CHUNK_RELOAD_KEY, build);
      } catch {
        return;
      }
      window.location.reload();
    });
  });
}
