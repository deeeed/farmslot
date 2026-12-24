import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  powerMonitor,
  safeStorage,
  screen,
  session,
  shell,
  Tray,
} from 'electron';

import { buildAppMenuItem, buildEditMenuItem, buildViewMenuItem } from './app-menus.mjs';
import { createAppUpdater, validateReleaseUrl } from './app-updater.mjs';
import { formatBuildLabel, readBuildInfo, shortCommitSha } from './build-info.mjs';
import { createConnectionStore, validateConnection } from './connection.mjs';
import { routeFromDeepLink } from './deep-links.mjs';
import { menuAccelerators, parseMenuShortcuts } from './menu-shortcuts.mjs';
import { attachHistoryNavigation, buildHistoryMenuItem } from './navigation-history.mjs';
import {
  attentionBadge,
  attentionLabel,
  createPreferencesStore,
  DEFAULT_SHORTCUT,
  restoreBounds,
  savedRoute,
  validateAttention,
  validateShortcut,
} from './preferences.mjs';
import { desktopProfile } from './profile.mjs';
import { createQuitController } from './quit-controller.mjs';
import {
  allowsPermission,
  assertTrustedSender,
  contentSecurityPolicyForConnection,
  gatewayViewRoute,
  isAppPage,
  isUiPage,
  linkAction,
  shouldReloadUiForCspChange,
} from './security.mjs';
import { startUiServer } from './server.mjs';
import { uiUrl, validateDevelopmentSource } from './ui-source.mjs';
import { DEFAULT_SYNC_INTERVAL_MS, resolveCachedUiRoot, syncUiBundle } from './ui-sync.mjs';
import { desktopViewLinkFromUrl, resolveCopyCurrentViewLink } from './view-links.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const metadata = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const buildInfo = readBuildInfo(root, metadata.version);
const profile = desktopProfile(
  app.isPackaged ? metadata.desktopProfile : process.env.FARMSLOT_DESKTOP_PROFILE,
);
app.setName(profile.name);
app.setPath('userData', join(app.getPath('appData'), profile.name));
if (process.env.FARMSLOT_DESKTOP_USER_DATA) {
  app.setPath('userData', resolve(process.env.FARMSLOT_DESKTOP_USER_DATA));
}
if (process.env.FARMSLOT_DESKTOP_CDP_PORT) {
  const port = Number(process.env.FARMSLOT_DESKTOP_CDP_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error('Invalid desktop CDP port.');
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
  app.commandLine.appendSwitch('remote-debugging-port', String(port));
}

let window;
let clientSession;
let server;
let store;
let connection = null;
let preferencesStore;
let preferences = {
  shortcut: DEFAULT_SHORTCUT,
  route: '#fleet',
  development: validateDevelopmentSource({ enabled: profile.development }),
};
let registeredShortcut = '';
/** Chords Command Center reported for the menu items; the defaults until it does. */
let menuShortcuts = {};
let shortcutError = '';
let tray;
let attention = { connected: false, ready: false, decisions: 0 };
let boundsTimer;
let desktopReady = false;
let pendingRoute = null;
let openingDeepLink = false;
let developmentRecovery = null;
let uiSyncTimer = null;
let uiSyncInFlight = null;
let uiSyncAbortController = null;
let connectionGeneration = 0;
let uiSyncState = {
  source: 'baked',
  activeHash: null,
  activeCommitSha: buildInfo.commitSha,
  builtAt: buildInfo.builtAt,
  pendingHash: null,
  pendingUiRoot: null,
  pendingCommitSha: null,
  lastCheckedAt: null,
  lastStatus: 'baked',
  lastError: null,
};
let appUpdater = null;

function publicUiSyncState() {
  return {
    source: uiSyncState.source,
    activeHash: uiSyncState.activeHash,
    activeCommitSha: uiSyncState.activeCommitSha,
    builtAt: uiSyncState.builtAt,
    pendingHash: uiSyncState.pendingHash,
    pendingCommitSha: uiSyncState.pendingCommitSha,
    updateReady: Boolean(uiSyncState.pendingUiRoot),
    lastCheckedAt: uiSyncState.lastCheckedAt,
    lastStatus: uiSyncState.lastStatus,
    lastError: uiSyncState.lastError,
  };
}

function appUpdateState() {
  return (
    appUpdater?.getState() ?? {
      status: 'idle',
      currentVersion: buildInfo.version,
      latestVersion: null,
      releaseUrl: null,
      releaseName: null,
      checkedAt: null,
      error: null,
    }
  );
}

function developmentUrl() {
  return profile.development && preferences.development.enabled
    ? preferences.development.url
    : null;
}

const quitController = createQuitController({
  isReady: () => Boolean(server),
  confirmQuit: confirmQuitDialog,
  cleanup: cleanupForExit,
  exit: (code) => app.exit(code),
  reportError: reportQuitError,
});

function showDevelopmentUnavailable() {
  if (quitController.isQuitting()) return Promise.resolve();
  if (!developmentRecovery) {
    developmentRecovery = loadPage('/settings?developmentUnavailable=1').finally(() => {
      developmentRecovery = null;
    });
  }
  return developmentRecovery;
}

async function loadUi(route) {
  const target = uiUrl(server.origin, developmentUrl()) + route;
  try {
    await window.loadURL(target);
    return true;
  } catch (error) {
    // Another navigation can supersede an in-flight load.
    if (error.code === 'ERR_ABORTED') return false;
    if (!developmentUrl()) throw error;
    await showDevelopmentUnavailable();
    return false;
  }
}

function profileRoute(value) {
  if (typeof value !== 'string' || !value.toLowerCase().startsWith(`${profile.scheme}:`))
    return null;
  return routeFromDeepLink('farmslot:' + value.slice(profile.scheme.length + 1));
}

function receiveDeepLink(value) {
  if (quitController.isQuitting()) return;
  const route = profileRoute(value);
  if (!route) {
    console.warn('Ignored unsupported Farmslot link.');
    return;
  }
  openRoute(route);
}

function openRoute(route) {
  if (quitController.isQuitting()) return;
  pendingRoute = route;
  flushDeepLink().catch((error) => reportError('Could not open Farmslot link', error));
}

async function flushDeepLink() {
  if (!desktopReady || openingDeepLink || quitController.isQuitting()) return;
  openingDeepLink = true;
  try {
    while (pendingRoute && !quitController.isQuitting()) {
      const route = pendingRoute;
      const opened = await showWindow(connection ? route : undefined);
      // Connection Settings consumes the pending route after login. Do not
      // reload that form when another link arrives while the user is typing.
      if (!connection || opened === false) break;
      if (pendingRoute === route) pendingRoute = null;
    }
  } finally {
    openingDeepLink = false;
  }
}

app.on('open-url', (event, url) => {
  event.preventDefault();
  receiveDeepLink(url);
});

function currentViewLink(url = window?.webContents.getURL()) {
  return desktopViewLinkFromUrl(url, server.origin, developmentUrl(), profile.scheme);
}

async function copyCurrentViewLink() {
  const url = window?.webContents.getURL();
  const link = resolveCopyCurrentViewLink(url, server.origin, developmentUrl(), profile.scheme);
  await clipboard.writeText(link);
  return link;
}

function updateCopyLink(url) {
  const item = Menu.getApplicationMenu()?.getMenuItemById('copy-desktop-link');
  if (item) item.enabled = Boolean(currentViewLink(url));
}

function savePreferences(change) {
  const next = { ...preferences, ...change };
  preferencesStore.save(next);
  preferences = next;
}

function saveWindowBounds() {
  clearTimeout(boundsTimer);
  if (preferencesStore && window && !window.isDestroyed()) {
    savePreferences({ bounds: window.getNormalBounds() });
  }
}

async function showWindow(route) {
  if (!window || window.isDestroyed()) await createWindow();
  if (window.isMinimized()) window.restore();
  let opened = true;
  if (route && connection) {
    const current = window.webContents.getURL();
    if (
      isUiPage(current, server.origin, developmentUrl()) &&
      !window.webContents.isLoadingMainFrame()
    ) {
      // loadURL waits for a full document load, which a fragment change may
      // never produce. The preload receives this even before the UI boots.
      window.webContents.send('desktop:navigate', route);
    } else {
      opened = await loadUi(route);
    }
  }
  window.show();
  window.focus();
  return opened;
}

function toggleWindow() {
  if (window && window.isVisible() && window.isFocused()) window.hide();
  else showWindow().catch((error) => reportError('Could not open Farmslot', error));
}

function setShortcut(value, persist = true) {
  const next = validateShortcut(value);
  const previous = registeredShortcut;
  if (next === previous) {
    if (persist) savePreferences({ shortcut: next });
    shortcutError = '';
    return;
  }
  if (next && !globalShortcut.register(next, toggleWindow))
    throw new Error('That shortcut is unavailable. Choose another combination.');
  try {
    if (persist) savePreferences({ shortcut: next });
  } catch (error) {
    if (next) globalShortcut.unregister(next);
    throw error;
  }
  if (previous) globalShortcut.unregister(previous);
  registeredShortcut = next;
  shortcutError = '';
}

async function openVerifiedReleaseUrl() {
  const state = appUpdateState();
  if (state.status !== 'update-available' || !state.releaseUrl) return;
  const safeUrl = validateReleaseUrl(state.releaseUrl);
  await shell.openExternal(safeUrl);
}

async function resetUiToBaked({ reload = false } = {}) {
  connectionGeneration += 1;
  uiSyncAbortController?.abort();
  uiSyncAbortController = null;
  uiSyncInFlight = null;
  const wasServingSynced = Boolean(server && server.getUiRoot() !== server.bakedUiRoot);
  if (server) {
    await server.setUiRoot(null);
  }
  uiSyncState = {
    source: 'baked',
    activeHash: null,
    activeCommitSha: buildInfo.commitSha,
    builtAt: buildInfo.builtAt,
    pendingHash: null,
    pendingUiRoot: null,
    pendingCommitSha: null,
    lastCheckedAt: null,
    lastStatus: 'baked',
    lastError: null,
  };
  updateTray();
  updateApplicationMenu();
  if (reload && wasServingSynced && window && !window.isDestroyed() && !developmentUrl()) {
    const currentUrl = window.webContents.getURL();
    if (isUiPage(currentUrl, server.origin, null)) {
      window.webContents.reloadIgnoringCache();
      return true;
    }
  }
  return false;
}

function reloadUiDocumentIgnoringCache(contents) {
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

async function applyPendingUiUpdate() {
  if (!server || !uiSyncState.pendingUiRoot) return false;
  const targetUiRoot = uiSyncState.pendingUiRoot;
  const targetHash = uiSyncState.pendingHash;
  const targetCommitSha = uiSyncState.pendingCommitSha;
  const previousUiRoot = server.getUiRoot();
  const generation = connectionGeneration;
  const isCurrent = () => generation === connectionGeneration;

  const applied = await server.setUiRoot(targetUiRoot, { isCurrent });
  if (!applied || !isCurrent()) return false;
  try {
    if (window && !window.isDestroyed() && connection && !developmentUrl()) {
      const currentUrl = window.webContents.getURL();
      if (!isCurrent()) return false;
      if (isUiPage(currentUrl, server.origin, null)) {
        // Force a full document reload so Chromium fetches the new index.html even
        // when the URL and fragment hash are identical.
        await reloadUiDocumentIgnoringCache(window.webContents);
      } else {
        await loadUi(preferences.route);
      }
    }
  } catch (error) {
    if (isCurrent()) {
      await server.setUiRoot(previousUiRoot === server.bakedUiRoot ? null : previousUiRoot, {
        isCurrent,
      });
    }
    throw error;
  }

  if (!isCurrent()) return false;
  uiSyncState = {
    ...uiSyncState,
    source: 'synced',
    activeHash: targetHash,
    activeCommitSha: targetCommitSha ?? uiSyncState.activeCommitSha,
    pendingHash: null,
    pendingUiRoot: null,
    pendingCommitSha: null,
    lastStatus: 'applied',
    lastError: null,
  };
  updateTray();
  updateApplicationMenu();
  return true;
}

async function checkUiUpdate({ applyImmediately = false, notify = true } = {}) {
  if (!server || !connection || connection.pending) {
    return publicUiSyncState();
  }
  if (uiSyncInFlight) return uiSyncInFlight;
  const generation = connectionGeneration;
  const targetConnection = connection;
  const isCurrent = () =>
    generation === connectionGeneration && connection?.url === targetConnection.url;
  const syncAbort = new AbortController();
  uiSyncAbortController = syncAbort;
  const request = syncUiBundle({
    connection: targetConnection,
    userDataDir: app.getPath('userData'),
    bakedBuildInfo: buildInfo,
    currentActiveHash: uiSyncState.pendingHash ?? uiSyncState.activeHash,
    pinnedHash: uiSyncState.activeHash,
    currentActiveDir: server.getUiRoot(),
    signal: syncAbort.signal,
    shouldCommit: isCurrent,
  })
    .then(async (result) => {
      if (!isCurrent() || result.status === 'aborted') {
        return publicUiSyncState();
      }
      const checkedAt = new Date().toISOString();
      if (result.status === 'updated') {
        if (applyImmediately || !window || window.isDestroyed()) {
          const applied = await server.setUiRoot(result.uiRoot, { isCurrent });
          if (!applied || !isCurrent()) return publicUiSyncState();
          uiSyncState = {
            ...uiSyncState,
            source: 'synced',
            activeHash: result.hash,
            activeCommitSha: result.manifest?.commitSha ?? uiSyncState.activeCommitSha,
            builtAt: result.manifest?.builtAt ?? uiSyncState.builtAt,
            pendingHash: null,
            pendingUiRoot: null,
            pendingCommitSha: null,
            lastCheckedAt: checkedAt,
            lastStatus: 'updated',
            lastError: null,
          };
        } else {
          const isNewPending = uiSyncState.pendingHash !== result.hash;
          uiSyncState = {
            ...uiSyncState,
            pendingHash: result.hash,
            pendingUiRoot: result.uiRoot,
            pendingCommitSha: result.manifest?.commitSha ?? null,
            lastCheckedAt: checkedAt,
            lastStatus: 'update-ready',
            lastError: null,
          };
          if (notify && isNewPending && Notification.isSupported()) {
            const note = new Notification({
              title: `${profile.name} UI update ready`,
              body: 'Click to reload Command Center with the latest UI from your gateway.',
            });
            note.on('click', () => {
              applyPendingUiUpdate().catch((error) =>
                reportError('Could not reload updated UI', error),
              );
            });
            note.show();
          }
        }
      } else {
        uiSyncState = {
          ...uiSyncState,
          lastCheckedAt: checkedAt,
          lastStatus: result.status,
          lastError: result.error ?? null,
        };
      }
      updateTray();
      updateApplicationMenu();
      return publicUiSyncState();
    })
    .finally(() => {
      if (uiSyncInFlight === request) {
        uiSyncInFlight = null;
      }
      if (uiSyncAbortController === syncAbort) {
        uiSyncAbortController = null;
      }
    });
  uiSyncInFlight = request;
  return request;
}

async function checkAllUpdatesManual() {
  const [uiResult, appResult] = await Promise.all([
    checkUiUpdate({ notify: false }),
    appUpdater ? appUpdater.checkNow() : Promise.resolve(appUpdateState()),
  ]);
  updateTray();
  updateApplicationMenu();
  if (uiResult.updateReady) {
    const parent = window && !window.isDestroyed() ? window : null;
    const options = {
      type: 'info',
      title: `${profile.name} UI update ready`,
      message: 'A newer Command Center UI was synced from your gateway.',
      buttons: ['Later', 'Reload Now'],
      defaultId: 1,
      cancelId: 0,
      noLink: true,
    };
    const { response } = parent
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);
    if (response === 1) await applyPendingUiUpdate();
    return;
  }
  if (appResult.status === 'update-available' && appResult.releaseUrl) {
    const parent = window && !window.isDestroyed() ? window : null;
    const options = {
      type: 'info',
      title: `Update available: v${appResult.latestVersion}`,
      message: `${profile.name} v${appResult.latestVersion} is available (current: v${appResult.currentVersion}).`,
      detail: 'Open the GitHub release page to download the update.',
      buttons: ['Later', 'Open Release Page'],
      defaultId: 1,
      cancelId: 0,
      noLink: true,
    };
    const { response } = parent
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);
    if (response === 1) await openVerifiedReleaseUrl();
  }
}

function updateTray() {
  app.dock?.setBadge(attentionBadge(attention));
  if (!tray) return;
  const label = attentionLabel(attention);
  const buildLabel = formatBuildLabel(buildInfo);
  tray.setToolTip(`${profile.name} ${buildLabel}: ${label}`);
  tray.setTitle(attentionBadge(attention));

  const updateItems = [];
  if (uiSyncState.pendingUiRoot) {
    updateItems.push({
      label: 'UI update ready — Reload',
      click: () =>
        applyPendingUiUpdate().catch((error) => reportError('Could not reload updated UI', error)),
    });
  }
  const release = appUpdateState();
  if (release.status === 'update-available' && release.latestVersion) {
    updateItems.push({
      label: `Update available: v${release.latestVersion}`,
      click: () =>
        openVerifiedReleaseUrl().catch((error) =>
          reportError('Could not open release page', error),
        ),
    });
  }

  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label, enabled: false },
      { label: `Build ${buildLabel}`, enabled: false },
      ...(updateItems.length > 0 ? [{ type: 'separator' }, ...updateItems] : []),
      { type: 'separator' },
      {
        label: `Show ${profile.name}`,
        click: () => showWindow().catch((error) => reportError('Could not open Farmslot', error)),
      },
      {
        label: 'Pending Decisions',
        enabled: attention.connected && attention.ready,
        click: () =>
          showWindow('#decisions').catch((error) => reportError('Could not open decisions', error)),
      },
      {
        label: 'Check for UI update',
        enabled: Boolean(connection && !connection.pending) && !developmentUrl(),
        click: () =>
          checkUiUpdate({ notify: true }).catch((error) =>
            reportError('Could not check for UI update', error),
          ),
      },
      {
        label: 'Check for Updates…',
        click: () =>
          checkAllUpdatesManual().catch((error) =>
            reportError('Could not check for updates', error),
          ),
      },
      {
        label: 'Connection Settings…',
        click: () =>
          loadPage('/settings').catch((error) => reportError('Could not open settings', error)),
      },
      { type: 'separator' },
      {
        label: `Quit ${profile.name}`,
        click: () => {
          void quitController.requestConfirmedQuit();
        },
      },
    ]),
  );
}

/** Command Center's chords for the menu items; the menu is rebuilt only when one changed. */
function setMenuShortcuts(event, value) {
  assertCommandCenterSender(event, 'Shortcuts must come from Command Center.');
  const next = parseMenuShortcuts(value);
  if (JSON.stringify(next) === JSON.stringify(menuShortcuts)) return;
  menuShortcuts = next;
  updateApplicationMenu();
}

function updateAttention(event, value) {
  assertCommandCenterSender(event, 'Status must come from Command Center.');
  attention = validateAttention(value);
  updateTray();
}

function assertCommandCenterSender(event, message) {
  assertTrustedSender(event, window, server.origin, developmentUrl());
  if (!isUiPage(event.senderFrame.url, server.origin, developmentUrl())) throw new Error(message);
}

function menuTarget() {
  return BrowserWindow.getFocusedWindow() ?? window;
}

function updateApplicationMenu() {
  const accelerators = menuAccelerators(menuShortcuts);
  const release = appUpdateState();
  const updateMenuItems = [];
  if (uiSyncState.pendingUiRoot) {
    updateMenuItems.push({
      label: 'UI update ready — Reload',
      click: () =>
        applyPendingUiUpdate().catch((error) => reportError('Could not reload updated UI', error)),
    });
  }
  if (release.status === 'update-available' && release.latestVersion) {
    updateMenuItems.push({
      label: `Update available: v${release.latestVersion}`,
      click: () =>
        openVerifiedReleaseUrl().catch((error) =>
          reportError('Could not open release page', error),
        ),
    });
  }
  updateMenuItems.push({
    label: 'Check for Updates…',
    click: () =>
      checkAllUpdatesManual().catch((error) => reportError('Could not check for updates', error)),
  });

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      buildAppMenuItem({
        name: profile.name,
        updateItems: updateMenuItems,
        canCopyLink: Boolean(currentViewLink()),
        openSettings: () =>
          loadPage('/settings').catch((error) => reportError('Could not open settings', error)),
        copyLink: () => {
          const link = currentViewLink();
          if (link)
            clipboard.writeText(link).catch((error) => reportError('Could not copy link', error));
        },
        quit: () => void quitController.requestConfirmedQuit(),
      }),
      buildEditMenuItem(menuTarget, accelerators),
      buildViewMenuItem(menuTarget, accelerators),
      buildHistoryMenuItem(menuTarget, accelerators),
      { role: 'windowMenu' },
    ]),
  );
}

function createTray() {
  const source = nativeImage.createFromPath(join(root, 'build', profile.trayIcon));
  const icon = nativeImage.createEmpty();
  for (const scaleFactor of [1, 2]) {
    icon.addRepresentation({
      scaleFactor,
      buffer: source.resize({ width: 18 * scaleFactor, height: 18 * scaleFactor }).toPNG(),
    });
  }
  // Dedicated transparent Monolith F tray glyph preserves prod vs. dev profile color.
  icon.setTemplateImage(false);
  tray = new Tray(icon);
  updateTray();
}

function reportError(title, error) {
  dialog.showErrorBox(title, error instanceof Error ? error.message : String(error));
}

function reportQuitError(title, error, { interactive = false } = {}) {
  if (interactive) {
    reportError(title, error);
    return;
  }
  console.error(`${title}:`, error);
}

async function confirmQuitDialog() {
  const parent = window && !window.isDestroyed() ? window : null;
  if (parent) {
    if (parent.isMinimized()) parent.restore();
    parent.show();
    parent.focus();
  }
  const options = {
    type: 'question',
    title: `Quit ${profile.name}?`,
    message: `Quit ${profile.name}?`,
    detail: 'Gateway work will keep running. You can reopen this app from the Dock.',
    buttons: ['Cancel', 'Quit'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const { response } = parent
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);
  return response === 1;
}

async function loadPage(path) {
  if (quitController.isQuitting()) return;
  if (!window || window.isDestroyed()) await createWindow();
  await window.loadURL(`${server.origin}${path}`);
  window.show();
  window.focus();
}

async function openLink(url) {
  if (profileRoute(url)) {
    receiveDeepLink(url);
    return;
  }
  switch (linkAction(url, server.origin, connection, developmentUrl())) {
    case 'internal':
      await window.loadURL(url);
      break;
    case 'view':
      openRoute(gatewayViewRoute(url, connection));
      break;
    case 'download':
      window.webContents.downloadURL(url);
      break;
    case 'external':
      await shell.openExternal(url);
      break;
  }
}

async function cleanupForExit({ interactive = false } = {}) {
  clearInterval(uiSyncTimer);
  uiSyncTimer = null;
  uiSyncAbortController?.abort();
  uiSyncAbortController = null;
  appUpdater?.stop();
  try {
    saveWindowBounds();
  } catch (error) {
    reportQuitError('Could not save window position', error, { interactive });
  }
  app.dock?.setBadge('');
  if (app.isReady()) {
    globalShortcut.unregisterAll();
  }
  tray?.destroy();
  tray = null;
  if (server) {
    await server.close();
  }
}

async function createWindow() {
  window = new BrowserWindow({
    title: profile.name,
    ...restoreBounds(
      preferences.bounds,
      screen.getAllDisplays().map((display) => display.workArea),
    ),
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#11141b',
    show: false,
    webPreferences: {
      session: clientSession,
      preload: join(root, 'src/preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      navigateOnDragDrop: false,
      backgroundThrottling: false,
    },
  });
  const contents = window.webContents;
  contents.on('page-title-updated', (event, title) => {
    event.preventDefault();
    window.setTitle(
      profile.development
        ? `${profile.name}: ${title}${developmentUrl() ? ' [Live]' : ' [Bundled]'}`
        : title,
    );
  });
  contents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
    if (
      isMainFrame &&
      code !== -3 &&
      developmentUrl() &&
      isUiPage(url, server.origin, developmentUrl())
    ) {
      showDevelopmentUnavailable().catch((error) =>
        reportError('Could not open recovery settings', error),
      );
    }
  });

  contents.setWindowOpenHandler(({ url }) => {
    openLink(url).catch((error) => reportError('Could not open link', error));
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (isAppPage(url, server.origin, developmentUrl())) return;
    event.preventDefault();
    openLink(url).catch((error) => reportError('Could not open link', error));
  });
  contents.on('will-redirect', (event, url) => {
    if (!isAppPage(url, server.origin, developmentUrl())) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  window.on('close', (event) => {
    try {
      saveWindowBounds();
    } catch (error) {
      reportError('Could not save window position', error);
    }
    if (!quitController.isQuitting()) {
      event.preventDefault();
      window.hide();
    }
  });
  for (const event of ['resize', 'move'])
    window.on(event, () => {
      clearTimeout(boundsTimer);
      boundsTimer = setTimeout(() => {
        try {
          saveWindowBounds();
        } catch (error) {
          reportError('Could not save window position', error);
        }
      }, 300);
    });
  const rememberRoute = (url) => {
    updateCopyLink(url);
    if (!isUiPage(url, server.origin, developmentUrl())) return;
    try {
      const route = savedRoute(new URL(url).hash);
      savePreferences({ route });
      if (pendingRoute === route) pendingRoute = null;
    } catch (error) {
      reportError('Could not save last view', error);
    }
  };
  contents.on('did-navigate', (_event, url) => rememberRoute(url));
  contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame) rememberRoute(url);
  });
  contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      attention = { connected: false, ready: false, decisions: 0 };
      updateTray();
    }
  });
  contents.on('render-process-gone', () => {
    attention = { connected: false, ready: false, decisions: 0 };
    updateTray();
  });
  window.on('closed', () => {
    window = null;
  });
  attachHistoryNavigation(window, () => Menu.getApplicationMenu());
  window.once('ready-to-show', () => window?.show());
  if (connection) await loadUi(pendingRoute ?? preferences.route);
  else await window.loadURL(`${server.origin}/settings`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  for (const value of process.argv.filter((arg) => profileRoute(arg))) receiveDeepLink(value);
  app.on('second-instance', (_event, argv) => {
    if (quitController.isQuitting()) return;
    const link = argv.find((arg) => profileRoute(arg));
    if (link) {
      receiveDeepLink(link);
      return;
    }
    if (window) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    } else if (server)
      createWindow().catch((error) => reportError('Could not open Farmslot', error));
  });
  app
    .whenReady()
    .then(async () => {
      if (quitController.isQuitting()) return;
      app.setAboutPanelOptions({
        applicationName: profile.name,
        applicationVersion: buildInfo.version,
        version: `${shortCommitSha(buildInfo.commitSha)}${buildInfo.dirty ? '-dirty' : ''}`,
        credits: buildInfo.builtAt ? `Built ${buildInfo.builtAt}` : undefined,
      });
      // Isolated validation profiles must not replace the installed URL handler.
      if (
        app.isPackaged &&
        !process.env.FARMSLOT_DESKTOP_USER_DATA &&
        !app.setAsDefaultProtocolClient(profile.scheme)
      ) {
        reportError(
          'Could not register Farmslot links',
          new Error('Install Farmslot in Applications and reopen it to enable farmslot:// links.'),
        );
      }
      // Remove cached credential-bearing URLs from earlier builds before loading the UI.
      await session.defaultSession.clearCache();
      // Keep preferences persistent, but never write credential-bearing resource URLs to HTTP cache.
      clientSession = session.fromPartition('persist:command-center', { cache: false });
      await clientSession.clearCache();
      const bakedUiDir = join(root, 'ui-dist');
      let lastServedUiCsp = null;
      const resolveUiDocumentCsp = (requestPath) => {
        const csp = contentSecurityPolicyForConnection(connection);
        if (requestPath === '/cc/' || requestPath === '/cc/index.html') {
          lastServedUiCsp = csp;
        }
        return csp;
      };
      server = await startUiServer(
        bakedUiDir,
        join(root, 'settings'),
        app.getPath('userData'),
        resolveUiDocumentCsp,
      );
      preferencesStore = createPreferencesStore(app.getPath('userData'), profile.development);
      try {
        preferences = preferencesStore.load();
      } catch (error) {
        reportError('Could not read desktop preferences', error);
      }
      try {
        setShortcut(preferences.shortcut, false);
      } catch (error) {
        shortcutError = error instanceof Error ? error.message : String(error);
      }
      appUpdater = createAppUpdater({
        currentVersion: buildInfo.version,
        onStateChange: () => {
          updateTray();
          updateApplicationMenu();
        },
      });
      store = createConnectionStore(app.getPath('userData'), safeStorage);
      try {
        connection = await store.load();
      } catch (error) {
        // A damaged or inaccessible credential record is recoverable through Connection Settings.
        reportError('Could not read saved connection', error);
      }
      const initialUi = await resolveCachedUiRoot({
        userDataDir: app.getPath('userData'),
        bakedUiDir,
        bakedBuildInfo: buildInfo,
        connection,
      });
      if (initialUi.source === 'synced' && initialUi.active) {
        try {
          await server.setUiRoot(initialUi.uiRoot);
          uiSyncState = {
            ...uiSyncState,
            source: 'synced',
            activeHash: initialUi.active.hash,
            activeCommitSha: initialUi.active.commitSha ?? buildInfo.commitSha,
            builtAt: initialUi.active.builtAt ?? buildInfo.builtAt,
            lastStatus: 'cached',
          };
        } catch {
          // Corrupt cached directory falls back automatically to baked ui-dist/.
          await server.setUiRoot(null);
        }
      }
      app.dock?.setIcon(join(root, 'build', profile.icon));
      createTray();
      ipcMain.handle('desktop:load-connection', (event) => {
        assertTrustedSender(event, window, server.origin, developmentUrl());
        return connection;
      });
      ipcMain.handle('desktop:save-connection', async (event, value) => {
        assertTrustedSender(event, window, server.origin, developmentUrl());
        const candidate = validateConnection(value);
        if (candidate.pending && connection?.personSession)
          throw new Error('Sign out this device before switching accounts.');
        const previousUrl = connection?.url ?? null;
        connection = candidate.pending ? candidate : await store.save(candidate);
        let reloaded = false;
        if (candidate.pending) {
          // Keep the renderer alive so an in-progress password/pairing sign-in exchange can complete.
          await resetUiToBaked({ reload: false });
        } else if (candidate.personSession === null || previousUrl !== connection.url) {
          reloaded = await resetUiToBaked({ reload: true });
        } else {
          updateTray();
        }
        const nextCsp = contentSecurityPolicyForConnection(connection);
        if (
          !reloaded &&
          window &&
          !window.isDestroyed() &&
          shouldReloadUiForCspChange({
            isPending: connection.pending === true,
            previousCsp: lastServedUiCsp,
            nextCsp,
            isOnUiPage: isUiPage(window.webContents.getURL(), server.origin, developmentUrl()),
          })
        ) {
          window.webContents.reloadIgnoringCache();
        }
        if (!connection.pending && !developmentUrl()) {
          void checkUiUpdate({ notify: true });
        }
      });
      ipcMain.handle('desktop:load-preferences', (event) => {
        assertTrustedSender(event, window, server.origin, developmentUrl());
        return {
          shortcut: preferences.shortcut,
          shortcutError,
          route: pendingRoute ?? preferences.route,
          development: preferences.development,
          profile: profile.name,
          supportsDevelopment: profile.development,
          uiUrl: uiUrl(server.origin, developmentUrl()),
          buildInfo,
          uiSync: publicUiSyncState(),
          appUpdate: appUpdateState(),
        };
      });
      ipcMain.handle('desktop:save-development', (event, value) => {
        assertTrustedSender(event, window, server.origin, developmentUrl());
        if (!profile.development) throw new Error('Use Farmslot Dev for the Development UI.');
        if (new URL(event.senderFrame.url).pathname !== '/settings')
          throw new Error('Change Development UI from Connection Settings.');
        savePreferences({ development: validateDevelopmentSource(value) });
        updateTray();
      });
      ipcMain.handle('desktop:open-ui', (event) => {
        assertTrustedSender(event, window, server.origin, developmentUrl());
        const route = pendingRoute ?? preferences.route;
        // Acknowledge before navigation replaces the settings frame.
        const opening = connection ? loadUi(route) : loadPage('/settings');
        opening.catch((error) => reportError('Could not open Command Center', error));
      });
      ipcMain.handle('desktop:copy-current-link', async (event) => {
        assertTrustedSender(event, window, server.origin, developmentUrl());
        return copyCurrentViewLink();
      });
      ipcMain.handle('desktop:save-shortcut', (event, value) => {
        assertTrustedSender(event, window, server.origin, developmentUrl());
        setShortcut(value);
      });
      ipcMain.handle('desktop:set-menu-shortcuts', setMenuShortcuts);
      ipcMain.handle('desktop:update-attention', updateAttention);
      ipcMain.handle('desktop:check-ui-update', async (event) => {
        assertTrustedSender(event, window, server.origin, developmentUrl());
        return checkUiUpdate({ notify: false });
      });
      ipcMain.handle('desktop:apply-ui-update', async (event) => {
        assertTrustedSender(event, window, server.origin, developmentUrl());
        return applyPendingUiUpdate();
      });
      ipcMain.handle('desktop:check-app-update', async (event) => {
        assertTrustedSender(event, window, server.origin, developmentUrl());
        return appUpdater ? appUpdater.checkNow() : appUpdateState();
      });
      ipcMain.handle('desktop:open-release-url', async (event) => {
        assertTrustedSender(event, window, server.origin, developmentUrl());
        await openVerifiedReleaseUrl();
      });
      clientSession.webRequest.onHeadersReceived((details, callback) => {
        if (
          details.resourceType !== 'mainFrame' ||
          !developmentUrl() ||
          !isUiPage(details.url, server.origin, developmentUrl())
        ) {
          callback({});
          return;
        }
        const headers = { ...details.responseHeaders };
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === 'content-security-policy') delete headers[key];
        }
        const csp = contentSecurityPolicyForConnection(connection);
        lastServedUiCsp = csp;
        headers['Content-Security-Policy'] = [csp];
        callback({ responseHeaders: headers });
      });
      clientSession.setPermissionRequestHandler((contents, permission, callback, details) =>
        callback(
          allowsPermission(window, contents, permission, details, server.origin, developmentUrl()),
        ),
      );
      clientSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
        allowsPermission(window, contents, permission, details, server.origin, developmentUrl()),
      );
      clientSession.on('will-download', (event, item, contents) => {
        const action = linkAction(item.getURL(), server.origin, connection, developmentUrl());
        if (!window || contents !== window.webContents || action !== 'download') {
          event.preventDefault();
          return;
        }
        item.once('done', (_event, state) => {
          if (state === 'interrupted')
            reportError('Download failed', new Error('The download was interrupted. Try again.'));
        });
        // Electron's native Save dialog lets the user choose the destination.
      });
      updateApplicationMenu();
      powerMonitor.on('resume', () => {
        if (window && isAppPage(window.webContents.getURL(), server.origin, developmentUrl())) {
          window.webContents.send('desktop:resume');
        }
        if (connection && !connection.pending && !developmentUrl()) {
          void checkUiUpdate({ notify: true });
        }
      });
      if (quitController.isQuitting()) return;
      await createWindow();
      desktopReady = true;
      await flushDeepLink();
      if (connection && !connection.pending && !developmentUrl()) {
        void checkUiUpdate({ notify: true });
      }
      uiSyncTimer = setInterval(() => {
        if (
          connection &&
          !connection.pending &&
          !developmentUrl() &&
          !quitController.isQuitting()
        ) {
          void checkUiUpdate({ notify: true });
        }
      }, DEFAULT_SYNC_INTERVAL_MS);
      uiSyncTimer.unref?.();
      appUpdater.start();
      void appUpdater.checkNow();
      app.on('activate', () => {
        if (quitController.isQuitting()) return;
        if (!window) createWindow().catch((error) => reportError('Could not open Farmslot', error));
        else window.show();
      });
    })
    .catch((error) => {
      reportError('Could not start Farmslot', error);
      app.exit(1);
    });
}

// Allow deployment tooling, OS restarts, and signals to stop the app cleanly without a modal dialog.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    void quitController.handleSignal(signal);
  });
}

// Closing a window keeps the client available in the Dock. Interactive Cmd+Q,
// Application Menu Quit, and Tray Quit ask for confirmation via quitController;
// programmatic/OS/update before-quit events clean up and exit directly.
app.on('window-all-closed', () => {});
app.on('before-quit', (event) => {
  void quitController.handleBeforeQuit(event);
});
