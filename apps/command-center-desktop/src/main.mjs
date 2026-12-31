import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  app,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  powerMonitor,
  safeStorage,
  session,
  shell,
  systemPreferences,
  Tray,
} from 'electron';

import {
  buildAppMenuItem,
  buildEditMenuItem,
  buildGatewayMenuItem,
  buildViewMenuItem,
} from './app-menus.mjs';
import { createAppUpdates } from './app-updates.mjs';
import { formatBuildLabel, readBuildInfo, shortCommitSha } from './build-info.mjs';
import { createConnections, registerConnectionIpc } from './connection-ipc.mjs';
import { createConnectionStore } from './connection-profiles.mjs';
import { routeFromProfileLink } from './deep-links.mjs';
import { GatewayWindow } from './gateway-window.mjs';
import { combineAttention, createGatewayWindows } from './gateway-windows.mjs';
import { menuAccelerators, parseMenuShortcuts } from './menu-shortcuts.mjs';
import { createMicrophone } from './microphone.mjs';
import { buildHistoryMenuItem } from './navigation-history.mjs';
import { createPreferencesStore, DEFAULT_SHORTCUT, validateShortcut } from './preferences.mjs';
import { desktopProfile } from './profile.mjs';
import { createQuitController } from './quit-controller.mjs';
import { validateDevelopmentSource } from './ui-source.mjs';
import { DEFAULT_SYNC_INTERVAL_MS } from './ui-sync.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const metadata = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const buildInfo = readBuildInfo(root, metadata.version, process.resourcesPath);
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

const windows = createGatewayWindows(app.getPath('userData'));
let store;
let connections;
let preferencesStore;
let preferences = {
  shortcut: DEFAULT_SHORTCUT,
  route: '#fleet',
  development: validateDevelopmentSource({ enabled: profile.development }),
};
let registeredShortcut = '';
/** Chords each window's Command Center reported for the menu items; the defaults until it does. */
const menuShortcuts = new WeakMap();
let shortcutError = '';
let tray;
/** A link that arrived before the first window exists. */
let earlyRoute = null;
let uiSyncTimer = null;

const developmentUrl = () =>
  profile.development && preferences.development.enabled ? preferences.development.url : null;

const quitController = createQuitController({
  isReady: () => windows.all().length > 0,
  confirmQuit: confirmQuitDialog,
  cleanup: cleanupForExit,
  exit: (code) => app.exit(code),
  reportError: reportQuitError,
});

const appUpdates = createAppUpdates({
  profileName: profile.name,
  currentVersion: buildInfo.version,
  installer: {
    executable: app.getPath('exe'),
    isPackaged: app.isPackaged,
    development: profile.development,
    resultPath: join(app.getPath('userData'), 'app-update-result'),
  },
  showMessageBox,
  openExternal: (url) => shell.openExternal(url),
  setProgress: (value) => windows.all()[0]?.getBrowserWindow()?.setProgressBar(value),
  isQuitting: quitController.isQuitting,
  quit: () => void quitController.cleanupAndExit(0, { interactive: true }),
  reportError,
  onStateChange: () => {
    if (quitController.isQuitting()) return;
    refresh();
    for (const window of windows.all())
      window
        .getBrowserWindow()
        ?.webContents.send('desktop:app-update-state', appUpdates.getState());
  },
});

/** Runs a menu, tray or link action, which has no caller to handle a rejection. */
const attempt = (title, action) => () => {
  Promise.resolve()
    .then(action)
    .catch((error) => reportError(title, error));
};

const profileRoute = (value) => routeFromProfileLink(value, profile.scheme);

/** A link shows its view in the window used last. It never changes a window's gateway. */
function receiveDeepLink(value) {
  if (quitController.isQuitting()) return;
  const route = profileRoute(value);
  if (!route) {
    console.warn('Ignored unsupported Farmslot link.');
    return;
  }
  const window = windows.current();
  if (window) window.openRoute(route);
  else earlyRoute = route;
}

app.on('open-url', (event, url) => {
  event.preventDefault();
  receiveDeepLink(url);
});

function gatewayName(connection) {
  if (!connection) return null;
  const saved = store.list().profiles.find(({ url }) => url === connection.url);
  return saved?.name ?? new URL(connection.url).host;
}

function updateCopyLink(window, url) {
  if (window !== windows.current()) return;
  const item = Menu.getApplicationMenu()?.getMenuItemById('copy-desktop-link');
  if (item) item.enabled = Boolean(window.viewLink(url));
}

function savePreferences(change) {
  const next = { ...preferences, ...change };
  preferencesStore.save(next);
  preferences = next;
}

/** The first window's route and bounds are the ones a launch restores. */
const primaryView = {
  get route() {
    return preferences.route;
  },
  get bounds() {
    return preferences.bounds;
  },
  save: savePreferences,
};

/** Another window opens on Home beside the one it came from, and is not restored. */
function secondaryView() {
  const from = windows.current()?.getBrowserWindow()?.getNormalBounds();
  return {
    route: '#home',
    bounds: from && { ...from, x: from.x + 32, y: from.y + 32 },
    save(change) {
      Object.assign(this, change);
    },
  };
}

async function showAll() {
  const current = windows.current();
  for (const window of windows.all()) if (window !== current) await window.show();
  await current?.show();
}

function toggleWindows() {
  const shown = windows.all().map((window) => window.getBrowserWindow());
  if (shown.some((window) => window?.isVisible() && window.isFocused()))
    for (const window of shown) window?.hide();
  else attempt('Could not open Farmslot', showAll)();
}

function setShortcut(value, persist = true) {
  const next = validateShortcut(value);
  const previous = registeredShortcut;
  if (next === previous) {
    if (persist) savePreferences({ shortcut: next });
    shortcutError = '';
    return;
  }
  if (next && !globalShortcut.register(next, toggleWindows))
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

const applyUiUpdate = (window) =>
  attempt('Could not reload updated UI', () => window.updates.apply());

function notifyUiUpdate(window) {
  if (!Notification.isSupported()) return;
  const note = new Notification({
    title: `${profile.name} UI update ready`,
    body: `Click to reload Command Center with the latest UI from ${gatewayName(window.getConnection())}.`,
  });
  note.on('click', applyUiUpdate(window));
  note.show();
}

async function checkAllUpdatesManual() {
  const window = windows.current();
  const [uiResult] = await Promise.all([
    checkUiUpdate(window, { notify: false }),
    appUpdates.checkNow(),
  ]);
  refresh();
  if (uiResult.updateReady) {
    const { response } = await showMessageBox({
      type: 'info',
      title: `${profile.name} UI update ready`,
      message: 'A newer Command Center UI was synced from your gateway.',
      buttons: ['Later', 'Reload Now'],
      defaultId: 1,
      cancelId: 0,
      noLink: true,
    });
    if (response === 1) await window.updates.apply();
    return;
  }
  await appUpdates.offerUpdate();
}

const checkUiUpdate = (window, options) => window.updates.check(options);

function showMessageBox(options) {
  const parent = windows.current()?.getBrowserWindow();
  return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
}

function refresh() {
  updateTray();
  updateApplicationMenu();
}

function uiUpdateItems() {
  const ready = windows.all().filter((window) => window.updates.isReady());
  return ready.map((window) => ({
    label:
      windows.all().length > 1
        ? `UI update ready for ${gatewayName(window.getConnection())} — Reload`
        : 'UI update ready — Reload',
    click: applyUiUpdate(window),
  }));
}

/** The window with the most decisions waiting, else the one used last. */
function decisionsWindow() {
  const waiting = (window) => window.getAttention().decisions;
  return windows
    .all()
    .reduce((best, window) => (waiting(window) > waiting(best) ? window : best), windows.current());
}

function updateTray() {
  const attention = combineAttention(
    windows.all().map((window) => ({
      name: gatewayName(window.getConnection()) ?? 'No gateway',
      attention: window.getAttention(),
    })),
  );
  app.dock?.setBadge(attention.badge);
  if (!tray) return;
  const buildLabel = formatBuildLabel(buildInfo);
  const connection = windows.current()?.getConnection();
  tray.setToolTip(`${profile.name} ${buildLabel}: ${attention.labels.join(', ')}`);
  tray.setTitle(attention.badge);

  const updateItems = [...uiUpdateItems(), ...appUpdates.menuItems()];

  tray.setContextMenu(
    Menu.buildFromTemplate([
      ...attention.labels.map((label) => ({ label, enabled: false })),
      { label: `Build ${buildLabel}`, enabled: false },
      ...(updateItems.length > 0 ? [{ type: 'separator' }, ...updateItems] : []),
      { type: 'separator' },
      { label: `Show ${profile.name}`, click: attempt('Could not open Farmslot', showAll) },
      {
        label: 'Pending Decisions',
        enabled: attention.total.connected && attention.total.ready,
        click: attempt('Could not open decisions', () => decisionsWindow().show('#decisions')),
      },
      {
        label: 'Check for UI update',
        enabled: Boolean(connection && !connection.pending) && !developmentUrl(),
        click: attempt('Could not check for UI update', () => checkUiUpdate(windows.current())),
      },
      {
        label: 'Check for Updates…',
        click: attempt('Could not check for updates', checkAllUpdatesManual),
      },
      { label: 'Connection Settings…', click: openSettings },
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

const openSettings = attempt('Could not open settings', () =>
  windows.current()?.openPage('/settings'),
);

/** Command Center's chords for the menu items; the menu is rebuilt only when one changed. */
function setMenuShortcuts(event, value) {
  const window = windows.ofSender(event);
  window.assertUiSender(event, 'Shortcuts must come from Command Center.');
  const next = parseMenuShortcuts(value);
  if (JSON.stringify(next) === JSON.stringify(menuShortcuts.get(window) ?? {})) return;
  menuShortcuts.set(window, next);
  updateApplicationMenu();
}

const menuTarget = () => windows.current()?.getBrowserWindow() ?? null;

function gatewayMenu(window) {
  return buildGatewayMenuItem({
    gateways: connections.list(window),
    switchTo: (id) =>
      attempt('Could not switch gateway', async () => {
        await connections.switchTo(window, id);
      })(),
    openWindow: (id) => attempt('Could not open gateway', () => connections.open(id))(),
  });
}

function updateApplicationMenu() {
  const window = windows.current();
  if (!window || !connections) return;
  const accelerators = menuAccelerators(menuShortcuts.get(window));
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      buildAppMenuItem({
        name: profile.name,
        updateItems: [
          ...uiUpdateItems(),
          ...appUpdates.menuItems(),
          {
            label: 'Check for Updates…',
            click: attempt('Could not check for updates', checkAllUpdatesManual),
          },
        ],
        canCopyLink: Boolean(window.viewLink()),
        openSettings,
        copyLink: attempt('Could not copy link', async () => {
          const link = windows.current()?.viewLink();
          if (link) await clipboard.writeText(link);
        }),
        quit: () => void quitController.requestConfirmedQuit(),
      }),
      buildEditMenuItem(menuTarget, accelerators),
      buildViewMenuItem(menuTarget, accelerators),
      buildHistoryMenuItem(menuTarget, accelerators),
      gatewayMenu(window),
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
  const parent = menuTarget();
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
  const { response } = await showMessageBox(options);
  return response === 1;
}

async function cleanupForExit({ interactive = false } = {}) {
  clearInterval(uiSyncTimer);
  uiSyncTimer = null;
  const open = windows.all();
  for (const window of open) {
    window.updates.stop();
    try {
      window.saveBounds();
    } catch (error) {
      reportQuitError('Could not save window position', error, { interactive });
    }
  }
  app.dock?.setBadge('');
  if (app.isReady()) {
    globalShortcut.unregisterAll();
  }
  tray?.destroy();
  tray = null;
  await Promise.all(open.map((window) => window.dispose()));
  await appUpdates.finish();
}

const microphone = createMicrophone({ systemPreferences, shell, reportError });

/** What every window needs of the app. A connection is never part of it. */
const windowHost = {
  root,
  profile,
  buildInfo,
  microphone,
  developmentUrl,
  gatewayName,
  isQuitting: quitController.isQuitting,
  notifyUiUpdate,
  profileRoute,
  refresh,
  refreshTray: updateTray,
  reportError,
  updateCopyLink,
  /** The menu shows the state of one window: a page loading in another leaves it alone. */
  menuFor: (window) => (windows.current() === window ? Menu.getApplicationMenu() : null),
  onFocus(window) {
    if (windows.current() === window) return;
    windows.focus(window);
    refresh();
  },
  onDisposed(window) {
    windows.remove(window);
    if (!quitController.isQuitting()) refresh();
  },
  onReleased: windows.release,
};

const createWindow = (options) => GatewayWindow.create(windowHost, options);

/** An extra window, on the storage that is already signed in to the gateway when that is free. */
const addGatewayWindow = (profileId) =>
  windows.add(
    (slot) =>
      createWindow({
        slot,
        primary: false,
        connection: store.get(profileId, slot.number),
        view: secondaryView(),
      }),
    store.loginSlots(profileId),
  );

async function loadSavedConnection() {
  try {
    return await store.load();
  } catch (error) {
    // A damaged or inaccessible credential record is recoverable through Connection Settings.
    reportError('Could not read saved connection', error);
    return null;
  }
}

function loadPreferences() {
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
}

function registerIpc() {
  registerConnectionIpc(ipcMain, connections, windows.ofSender);
  /** Handles `channel` for the window whose page asked. */
  const handle = (channel, handler) =>
    ipcMain.handle(channel, async (event, value) => handler(windows.ofSender(event), value, event));
  handle('desktop:load-preferences', (window) => ({
    shortcut: preferences.shortcut,
    shortcutError,
    route: window.getRoute(),
    development: preferences.development,
    profile: profile.name,
    supportsDevelopment: profile.development,
    uiUrl: window.uiUrl(),
    buildInfo,
    uiSync: window.updates.getState(),
    appUpdate: appUpdates.getState(),
  }));
  handle('desktop:save-development', (window, value, event) => {
    if (!profile.development) throw new Error('Use Farmslot Dev for the Development UI.');
    if (new URL(event.senderFrame.url).pathname !== '/settings')
      throw new Error('Change Development UI from Connection Settings.');
    savePreferences({ development: validateDevelopmentSource(value) });
    updateTray();
    // The settings page opens the new UI itself. The other windows still show the old one, whose
    // address no longer counts as the app's own.
    for (const other of windows.all())
      if (other !== window && other.getBrowserWindow())
        attempt('Could not open Command Center', () => other.openUi())();
  });
  // Acknowledged before navigation replaces the settings frame.
  handle('desktop:open-ui', (window) =>
    attempt('Could not open Command Center', () => window.openUi())(),
  );
  handle('desktop:copy-current-link', async (window) => {
    const link = window.copyableViewLink();
    await clipboard.writeText(link);
    return link;
  });
  handle('desktop:save-shortcut', (_window, value) => setShortcut(value));
  handle('desktop:update-attention', (window, value, event) => {
    window.assertUiSender(event, 'Status must come from Command Center.');
    window.updateAttention(value);
  });
  handle('desktop:check-ui-update', (window) => checkUiUpdate(window, { notify: false }));
  handle('desktop:apply-ui-update', (window) => window.updates.apply());
  ipcMain.handle('desktop:set-menu-shortcuts', setMenuShortcuts);
  appUpdates.registerIpc(ipcMain, windows.ofSender);
  microphone.registerIpc(ipcMain, windows.ofSender);
}

async function start() {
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
  loadPreferences();
  store = createConnectionStore(app.getPath('userData'), safeStorage);
  connections = createConnections({
    store,
    windows: windows.all,
    createWindow: addGatewayWindow,
    onProfilesChanged() {
      for (const window of windows.all()) window.refreshTitle();
      refresh();
    },
  });
  const connection = await loadSavedConnection();
  const primary = await windows.add((slot) =>
    createWindow({ slot, primary: true, connection, view: primaryView }),
  );
  if (earlyRoute) primary.openRoute(earlyRoute);
  app.dock?.setIcon(join(root, 'build', profile.icon));
  createTray();
  registerIpc();
  updateApplicationMenu();
  powerMonitor.on('resume', () => {
    for (const window of windows.all()) window.resume();
  });
  if (quitController.isQuitting()) return;
  await primary.start();
  uiSyncTimer = setInterval(() => {
    for (const window of windows.all()) window.checkUiUpdate();
  }, DEFAULT_SYNC_INTERVAL_MS);
  uiSyncTimer.unref?.();
  void appUpdates.start();
  app.on('activate', () => {
    if (quitController.isQuitting()) return;
    const window = windows.current()?.getBrowserWindow();
    if (window) window.show();
    else attempt('Could not open Farmslot', showAll)();
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  for (const value of process.argv.filter((arg) => profileRoute(arg))) receiveDeepLink(value);
  app.on('second-instance', (_event, argv) => {
    if (quitController.isQuitting()) return;
    const link = argv.find((arg) => profileRoute(arg));
    if (link) receiveDeepLink(link);
    else attempt('Could not open Farmslot', () => windows.current()?.show())();
  });
  app
    .whenReady()
    .then(start)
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
