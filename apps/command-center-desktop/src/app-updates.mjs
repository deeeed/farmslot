// The app-update menu items, dialogs and page requests, over the release check and the installer.
import { createAppUpdater, validateReleaseUrl } from './app-updater.mjs';
import { createUpdateInstaller } from './update-installer.mjs';

/** Menu and tray items for the current update state. */
export function updateMenuItems({ release, install }, actions) {
  const page = { label: 'Open Release Page', click: actions.openReleasePage };
  switch (install.phase) {
    case 'downloading': {
      const progress = install.percent === null ? '' : ` ${install.percent}%`;
      return [{ label: `Downloading v${install.version}…${progress}`, enabled: false }];
    }
    case 'verifying':
      return [{ label: `Verifying v${install.version}…`, enabled: false }];
    case 'ready':
      return [{ label: `Restart to Update to v${install.version}`, click: actions.restart }];
  }
  if (release.status !== 'update-available' || !release.releaseUrl) return [];
  const label = install.phase === 'error' ? 'Retry Update to' : 'Download and Install';
  return [{ label: `${label} v${release.latestVersion}`, click: actions.install }, page];
}

function createPrompts(showMessageBox, openReleasePage) {
  /** Show a message whose last button is the default and first button dismisses it. */
  async function ask(message, detail, buttons, type = 'info') {
    const { response } = await showMessageBox({
      type,
      message,
      detail,
      buttons,
      defaultId: buttons.length - 1,
      cancelId: 0,
      noLink: true,
    });
    return buttons[response];
  }

  async function offerReleasePage(message, detail, { type, url } = {}) {
    const choice = await ask(message, detail, ['Close', 'Open Release Page'], type);
    if (choice === 'Open Release Page') await openReleasePage(url);
  }

  /** Report a failed install. The release check may have failed, so the link comes from the version. */
  const reportFailure = ({ version, error }) =>
    offerReleasePage(`Could not install v${version}.`, error, {
      type: 'error',
      url: `https://github.com/deeeed/farmslot/releases/tag/desktop-v${version}`,
    });

  return { ask, offerReleasePage, reportFailure };
}

/** Explain why this app cannot install the update itself. Returns whether it is blocked. */
async function explainBlockedUpdate({ profileName, updater, installer, offerReleasePage }) {
  const { assets, assetsError, latestVersion } = updater.getState();
  const { reason } = await installer.inspectTarget();
  if (!reason && assets) return false;
  await offerReleasePage(
    `${profileName} v${latestVersion} is available, but cannot be installed from here.`,
    `${reason ?? assetsError}\n\nYou can download the update from its release page.`,
  );
  return true;
}

/** Electron shows a value above 1 as an indeterminate bar and removes the bar at -1. */
function progressBarValue({ phase, percent }) {
  if (phase !== 'downloading' && phase !== 'verifying') return -1;
  return percent === null ? 2 : percent / 100;
}

/** Wrap menu and startup actions, which have no caller to handle a rejection. */
function createGuard(reportError) {
  return (title, action) => async () => {
    try {
      await action();
    } catch (error) {
      reportError(title, error);
    }
  };
}

function registerUpdateIpc(ipcMain, assertSender, actions) {
  ipcMain.handle('desktop:check-app-update', async (event) => {
    assertSender(event);
    await actions.checkNow();
    return actions.getState();
  });
  ipcMain.handle('desktop:open-release-url', async (event) => {
    assertSender(event);
    await actions.openReleasePage();
  });
  ipcMain.handle('desktop:install-app-update', async (event) => {
    assertSender(event);
    // Command Center pages come from the gateway; only the app's own page may replace the app.
    if (new URL(event.senderFrame.url).pathname !== '/settings') {
      throw new Error('Install app updates from Connection Settings.');
    }
    await actions.install();
    return actions.getState();
  });
}

export function createAppUpdates({
  profileName,
  currentVersion,
  installer: installerOptions,
  showMessageBox,
  openExternal,
  setProgress,
  isQuitting,
  quit,
  reportError,
  onStateChange,
}) {
  let relaunch = false;
  const installer = createUpdateInstaller({
    ...installerOptions,
    currentVersion,
    onStateChange: (state) => {
      setProgress(progressBarValue(state));
      onStateChange();
    },
  });
  const updater = createAppUpdater({ currentVersion, onStateChange });

  function getState() {
    const { assets: _assets, ...release } = updater.getState();
    return { ...release, install: installer.getState() };
  }

  async function openReleasePage(url = updater.getState().releaseUrl) {
    if (url) await openExternal(validateReleaseUrl(url));
  }

  const { ask, offerReleasePage, reportFailure } = createPrompts(showMessageBox, openReleasePage);

  function restart() {
    if (installer.getState().phase !== 'ready') return;
    relaunch = true;
    quit();
  }

  const explainBlocked = () =>
    explainBlockedUpdate({ profileName, updater, installer, offerReleasePage });

  /** The one-click action: download, verify, then offer the restart that installs the update. */
  async function install() {
    const { phase } = installer.getState();
    if (phase === 'ready') return restart();
    if (phase === 'downloading' || phase === 'verifying') return;
    const { assets, status } = updater.getState();
    if (status !== 'update-available' || (await explainBlocked())) return;
    const result = await installer.install(assets);
    if (isQuitting()) return;
    if (result.phase === 'error') {
      await reportFailure(result);
    } else if (result.phase === 'ready') {
      const choice = await ask(
        `${profileName} v${result.version} is ready to install.`,
        'Restart now, or keep working and the update is installed when you quit.',
        ['Later', 'Restart Now'],
      );
      if (choice === 'Restart Now') restart();
    }
  }

  /** The dialog after a manual check. */
  async function offerUpdate() {
    const { currentVersion: current, latestVersion, status } = updater.getState();
    const { phase } = installer.getState();
    if (status !== 'update-available' || !['idle', 'error'].includes(phase)) return;
    if (await explainBlocked()) return;
    const choice = await ask(
      `${profileName} v${latestVersion} is available (current: v${current}).`,
      'The update is downloaded and verified, then installed when Farmslot restarts.',
      ['Later', 'Open Release Page', 'Download and Install'],
    );
    if (choice === 'Open Release Page') await openReleasePage();
    if (choice === 'Download and Install') await install();
  }

  async function start() {
    updater.start();
    const [failed] = await Promise.all([installer.reportLastSwap(), updater.checkNow()]);
    if (failed && !isQuitting()) await reportFailure(failed);
  }

  const guard = createGuard(reportError);

  return {
    checkNow: updater.checkNow,
    getState,
    menuItems: () =>
      updateMenuItems(
        { release: updater.getState(), install: installer.getState() },
        {
          install: guard('Could not install the update', install),
          openReleasePage: guard('Could not open release page', openReleasePage),
          restart,
        },
      ),
    offerUpdate,
    start: guard('Could not check for updates', start),
    /** Stop checking and, when an update is verified, start its swap helper. Call last on quit. */
    async finish() {
      updater.stop();
      await installer.finish({ relaunch });
    },
    registerIpc: (ipcMain, assertSender) =>
      registerUpdateIpc(ipcMain, assertSender, {
        checkNow: updater.checkNow,
        getState,
        install,
        openReleasePage,
      }),
  };
}
