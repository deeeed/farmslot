// The Command Center UI one window serves: the bundled one, or a newer one synced from its gateway.
import { isUiPage } from './security.mjs';
import { resolveCachedUiRoot, syncUiBundle } from './ui-sync.mjs';

function reloadDocumentIgnoringCache(contents) {
  return new Promise((resolveReload, rejectReload) => {
    const cleanup = () => {
      contents.removeListener('did-finish-load', onFinish);
      contents.removeListener('did-fail-load', onFail);
      contents.removeListener('destroyed', onDestroyed);
    };
    const onFinish = () => {
      cleanup();
      resolveReload();
    };
    const onFail = (_event, code, description, _url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      cleanup();
      rejectReload(new Error(`Could not reload updated UI (${description || code}).`));
    };
    const onDestroyed = () => {
      cleanup();
      rejectReload(new Error('Window closed before UI reload completed.'));
    };
    contents.on('did-finish-load', onFinish);
    contents.on('did-fail-load', onFail);
    contents.once('destroyed', onDestroyed);
    contents.reloadIgnoringCache();
  });
}

/**
 * `directory` holds this window's UI cache, so a window never serves or prunes the UI of another
 * window's gateway. `getContents` is null while the window is closed.
 */
export class UiUpdates {
  #server;
  #directory;
  #buildInfo;
  #getContents;
  #getConnection;
  #developmentUrl;
  #openLastRoute;
  #notifyReady;
  #onStateChange;
  #generation = 0;
  #inFlight = null;
  #abortController = null;
  #state;

  constructor(options) {
    this.#server = options.server;
    this.#directory = options.directory;
    this.#buildInfo = options.buildInfo;
    this.#getContents = options.getContents;
    this.#getConnection = options.getConnection;
    this.#developmentUrl = options.developmentUrl;
    this.#openLastRoute = options.openLastRoute;
    this.#notifyReady = options.notifyReady;
    this.#onStateChange = options.onStateChange;
    this.#state = this.#bakedState();
  }

  #bakedState() {
    return {
      source: 'baked',
      activeHash: null,
      activeCommitSha: this.#buildInfo.commitSha,
      builtAt: this.#buildInfo.builtAt,
      pendingHash: null,
      pendingUiRoot: null,
      pendingCommitSha: null,
      lastCheckedAt: null,
      lastStatus: 'baked',
      lastError: null,
    };
  }

  isReady() {
    return Boolean(this.#state.pendingUiRoot);
  }

  getState() {
    const { pendingUiRoot, ...shown } = this.#state;
    return { ...shown, updateReady: Boolean(pendingUiRoot) };
  }

  stop() {
    this.#generation += 1;
    this.#abortController?.abort();
    this.#abortController = null;
    this.#inFlight = null;
  }

  async restoreCached() {
    const cached = await resolveCachedUiRoot({
      userDataDir: this.#directory,
      bakedUiDir: this.#server.bakedUiRoot,
      bakedBuildInfo: this.#buildInfo,
      connection: this.#getConnection(),
    });
    if (cached.source !== 'synced' || !cached.active) return;
    try {
      await this.#server.setUiRoot(cached.uiRoot);
      this.#state = {
        ...this.#state,
        source: 'synced',
        activeHash: cached.active.hash,
        activeCommitSha: cached.active.commitSha ?? this.#buildInfo.commitSha,
        builtAt: cached.active.builtAt ?? this.#buildInfo.builtAt,
        lastStatus: 'cached',
      };
    } catch {
      // Corrupt cached directory falls back automatically to baked ui-dist/.
      await this.#server.setUiRoot(null);
    }
  }

  /** Back to the bundled UI. Returns whether it reloaded the page. */
  async reset({ reload = false } = {}) {
    this.stop();
    const wasServingSynced = this.#server.getUiRoot() !== this.#server.bakedUiRoot;
    await this.#server.setUiRoot(null);
    this.#state = this.#bakedState();
    this.#onStateChange();
    const contents = this.#getContents();
    if (!reload || !wasServingSynced || !contents || this.#developmentUrl()) return false;
    if (!isUiPage(contents.getURL(), this.#server.origin, null)) return false;
    contents.reloadIgnoringCache();
    return true;
  }

  async #showUpdatedUi(isCurrent) {
    const contents = this.#getContents();
    if (!contents || !this.#getConnection() || this.#developmentUrl() || !isCurrent()) return;
    // Force a full document reload so Chromium fetches the new index.html even
    // when the URL and fragment hash are identical.
    if (isUiPage(contents.getURL(), this.#server.origin, null))
      await reloadDocumentIgnoringCache(contents);
    else await this.#openLastRoute();
  }

  async apply() {
    if (!this.isReady()) return false;
    const { pendingUiRoot, pendingHash, pendingCommitSha } = this.#state;
    const previousUiRoot = this.#server.getUiRoot();
    const started = this.#generation;
    const isCurrent = () => started === this.#generation;
    const applied = await this.#server.setUiRoot(pendingUiRoot, { isCurrent });
    if (!applied || !isCurrent()) return false;
    try {
      await this.#showUpdatedUi(isCurrent);
    } catch (error) {
      if (isCurrent())
        await this.#server.setUiRoot(
          previousUiRoot === this.#server.bakedUiRoot ? null : previousUiRoot,
          {
            isCurrent,
          },
        );
      throw error;
    }
    if (!isCurrent()) return false;
    this.#state = {
      ...this.#state,
      source: 'synced',
      activeHash: pendingHash,
      activeCommitSha: pendingCommitSha ?? this.#state.activeCommitSha,
      pendingHash: null,
      pendingUiRoot: null,
      pendingCommitSha: null,
      lastStatus: 'applied',
      lastError: null,
    };
    this.#onStateChange();
    return true;
  }

  /** A synced bundle: served at once while the window is closed, else offered for a reload. */
  async #receive(result, { notify, isCurrent }) {
    const checkedAt = new Date().toISOString();
    if (this.#getContents()) {
      const isNew = this.#state.pendingHash !== result.hash;
      this.#state = {
        ...this.#state,
        pendingHash: result.hash,
        pendingUiRoot: result.uiRoot,
        pendingCommitSha: result.manifest?.commitSha ?? null,
        lastCheckedAt: checkedAt,
        lastStatus: 'update-ready',
        lastError: null,
      };
      if (notify && isNew) this.#notifyReady();
      return;
    }
    const applied = await this.#server.setUiRoot(result.uiRoot, { isCurrent });
    if (!applied || !isCurrent()) return;
    this.#state = {
      ...this.#state,
      source: 'synced',
      activeHash: result.hash,
      activeCommitSha: result.manifest?.commitSha ?? this.#state.activeCommitSha,
      builtAt: result.manifest?.builtAt ?? this.#state.builtAt,
      pendingHash: null,
      pendingUiRoot: null,
      pendingCommitSha: null,
      lastCheckedAt: checkedAt,
      lastStatus: 'updated',
      lastError: null,
    };
  }

  async #sync(connection, notify, abort) {
    const started = this.#generation;
    const isCurrent = () =>
      started === this.#generation && this.#getConnection()?.url === connection.url;
    const result = await syncUiBundle({
      connection,
      userDataDir: this.#directory,
      bakedBuildInfo: this.#buildInfo,
      currentActiveHash: this.#state.pendingHash ?? this.#state.activeHash,
      pinnedHash: this.#state.activeHash,
      currentActiveDir: this.#server.getUiRoot(),
      signal: abort.signal,
      shouldCommit: isCurrent,
    });
    if (!isCurrent() || result.status === 'aborted') return this.getState();
    if (result.status === 'updated') await this.#receive(result, { notify, isCurrent });
    else
      this.#state = {
        ...this.#state,
        lastCheckedAt: new Date().toISOString(),
        lastStatus: result.status,
        lastError: result.error ?? null,
      };
    this.#onStateChange();
    return this.getState();
  }

  check({ notify = true } = {}) {
    const connection = this.#getConnection();
    if (!connection || connection.pending) return Promise.resolve(this.getState());
    if (this.#inFlight) return this.#inFlight;
    const abort = new AbortController();
    this.#abortController = abort;
    const request = this.#sync(connection, notify, abort).finally(() => {
      if (this.#inFlight === request) this.#inFlight = null;
      if (this.#abortController === abort) this.#abortController = null;
    });
    this.#inFlight = request;
    return request;
  }
}
