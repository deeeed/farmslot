const form = document.querySelector('#connection-form');
const gatewayUrl = document.querySelector('#gateway-url');
const auth = document.querySelector('#auth-mode');
const secret = document.querySelector('#secret');
const connectionStatus = document.querySelector('#connection-status');
const error = document.querySelector('#error');
const rememberMe = document.querySelector('#remember-me');
const button = form.querySelector('button');

function normalizeGatewayUrl(raw) {
  const trimmed = raw.trim();
  if (!trimmed) {
    return trimmed;
  }
  try {
    const url = new URL(trimmed);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return trimmed;
    }
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    if (url.pathname === '/' || url.pathname === '') {
      url.pathname = '/ws';
    }
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return trimmed;
  }
}

let hasSavedConnection = false;

function updateAuth() {
  secret.hidden = auth.value !== 'token';
  secret.required = auth.value === 'token';
  document.querySelector('#secret-label').hidden = secret.hidden;
  document.querySelector('#secret-label').textContent = 'Service token';
}
auth.addEventListener('change', () => {
  secret.value = '';
  updateAuth();
});
updateAuth();
button.disabled = true;
try {
  const connection = await window.farmslotDesktop.loadConnection();
  if (connection) {
    hasSavedConnection = true;
    gatewayUrl.value = connection.url;
    rememberMe.checked = connection.rememberMe !== false;
    auth.value = connection.token ? 'token' : 'none';
    secret.value = connection.token ?? '';
    document.querySelector('#cancel').hidden = false;
    updateAuth();
  } else {
    auth.value = 'none';
    updateAuth();
  }
} catch (cause) {
  error.textContent = `Could not read the saved connection. Enter it again to replace it. ${cause.message}`;
}
button.disabled = false;

/** One click connects to a gateway saved earlier. Naming and removal live in Command Center. */
async function renderSavedGateways() {
  const { activeProfileId, profiles } = await window.farmslotDesktop.listProfiles();
  const others = profiles.filter(({ id }) => id !== activeProfileId);
  document.querySelector('#saved-gateways').hidden = others.length === 0;
  document.querySelector('#saved-gateway-list').replaceChildren(
    ...others.map(({ id, name, url }) => {
      const item = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = `${name} (${url})`;
      const connect = document.createElement('button');
      connect.type = 'button';
      connect.textContent = `Connect to ${name}`;
      connect.addEventListener('click', async () => {
        connect.disabled = true;
        try {
          await window.farmslotDesktop.switchProfile(id);
          await window.farmslotDesktop.openUi();
        } catch (cause) {
          error.textContent = cause.message;
          connect.disabled = false;
        }
      });
      item.append(label, connect);
      return item;
    }),
  );
}
await renderSavedGateways().catch((cause) => {
  error.textContent = `Could not read the saved gateways. ${cause.message}`;
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  error.textContent = '';
  connectionStatus.textContent = 'Connecting...';
  button.disabled = true;
  try {
    const normalizedUrl = normalizeGatewayUrl(gatewayUrl.value);
    gatewayUrl.value = normalizedUrl;
    const connection = {
      url: normalizedUrl,
      rememberMe: rememberMe.checked,
      pending: true,
    };
    if (auth.value === 'token') connection.token = secret.value;
    await window.farmslotDesktop.saveConnection(connection);
    hasSavedConnection = true;
    await window.farmslotDesktop.openUi();
  } catch (cause) {
    connectionStatus.textContent = '';
    error.textContent = cause.message;
  } finally {
    button.disabled = false;
  }
});

const developmentBanner = document.querySelector('#development-banner');
const developmentBannerTitle = document.querySelector('#development-banner-title');
const developmentBannerMessage = document.querySelector('#development-banner-message');
const developmentBannerBundled = document.querySelector('#development-banner-bundled');
const developmentBannerRetry = document.querySelector('#development-banner-retry');
const developmentBannerStatus = document.querySelector('#development-banner-status');

const desktopForm = document.querySelector('#desktop-form');
const shortcut = document.querySelector('#shortcut');
const shortcutStatus = document.querySelector('#shortcut-status');
const shortcutButton = desktopForm.querySelector('button');
const developmentForm = document.querySelector('#development-form');
const developmentEnabled = document.querySelector('#development-enabled');
const developmentUrl = document.querySelector('#development-url');
const developmentStatus = document.querySelector('#development-status');
const developmentRecovery = document.querySelector('#development-recovery');
const isDevelopmentUnavailable = new URLSearchParams(location.search).has('developmentUnavailable');

function updateDevelopmentBanner(preferences) {
  const supportsDevelopment = Boolean(preferences?.supportsDevelopment);
  const devEnabled = Boolean(preferences?.development?.enabled);
  const showBanner = isDevelopmentUnavailable || (supportsDevelopment && devEnabled);
  developmentBanner.hidden = !showBanner;
  if (!showBanner) return;

  const devTarget = preferences?.development?.url || developmentUrl.value.trim();
  if (isDevelopmentUnavailable) {
    developmentBanner.className = 'callout callout-alert';
    developmentBannerTitle.textContent = 'Development UI server is unavailable';
    developmentBannerMessage.textContent = devTarget
      ? `Could not reach the local Vite dev server at ${devTarget}. Start it and retry, or switch to the bundled UI to connect right away.`
      : 'Could not reach the local Vite dev server. Start it and retry, or switch to the bundled UI to connect right away.';
    developmentBannerRetry.hidden = false;
  } else {
    developmentBanner.className = 'callout callout-info';
    developmentBannerTitle.textContent = 'Development UI is enabled';
    developmentBannerMessage.textContent = devTarget
      ? `This dev build loads Command Center from ${devTarget}. If Vite is not running, switch to the bundled UI.`
      : 'This dev build loads Command Center from a local Vite dev server. If Vite is not running, switch to the bundled UI.';
    developmentBannerRetry.hidden = true;
  }
}

let loadedPreferences = null;
let savedDevelopmentUrl = '';
shortcutButton.disabled = true;
try {
  loadedPreferences = await window.farmslotDesktop.loadPreferences();
  shortcut.value = loadedPreferences.shortcut;
  document.title = `${loadedPreferences.profile} settings`;
  shortcutStatus.textContent = loadedPreferences.shortcutError;
  developmentForm.hidden = !loadedPreferences.supportsDevelopment;
  developmentEnabled.checked = loadedPreferences.development.enabled;
  savedDevelopmentUrl = loadedPreferences.development.url;
  developmentUrl.value = loadedPreferences.development.url;
  developmentRecovery.hidden = !isDevelopmentUnavailable;
  updateDevelopmentBanner(loadedPreferences);
} catch (cause) {
  shortcutStatus.textContent = cause.message;
  error.textContent = cause.message;
  developmentRecovery.hidden = !isDevelopmentUnavailable;
  updateDevelopmentBanner(null);
}
shortcutButton.disabled = false;
desktopForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  shortcutButton.disabled = true;
  try {
    await window.farmslotDesktop.saveShortcut(shortcut.value);
    shortcutStatus.textContent = shortcut.value.trim() ? 'Shortcut saved.' : 'Shortcut disabled.';
  } catch (cause) {
    shortcutStatus.textContent = cause.message;
  } finally {
    shortcutButton.disabled = false;
  }
});

document.querySelector('#cancel').addEventListener('click', async (event) => {
  event.preventDefault();
  try {
    await window.farmslotDesktop.openUi();
  } catch (cause) {
    error.textContent = cause.message;
  }
});

async function openDevelopment(enabled, { useSavedUrl = false } = {}) {
  const buttons = [
    ...developmentForm.querySelectorAll('button'),
    developmentBannerBundled,
    developmentBannerRetry,
  ].filter(Boolean);
  buttons.forEach((btn) => {
    btn.disabled = true;
  });
  const statusText = enabled ? 'Opening development UI...' : 'Switching to bundled UI...';
  developmentStatus.textContent = statusText;
  developmentBannerStatus.textContent = statusText;
  try {
    const targetDevUrl = (useSavedUrl ? savedDevelopmentUrl : developmentUrl.value).trim();
    const payload = targetDevUrl ? { enabled, url: targetDevUrl } : { enabled };
    await window.farmslotDesktop.saveDevelopment(payload);
    if (targetDevUrl) {
      savedDevelopmentUrl = targetDevUrl;
    }
    developmentEnabled.checked = enabled;
    if (!enabled) {
      developmentBanner.hidden = true;
      developmentRecovery.hidden = true;
      if (!hasSavedConnection) {
        connectionStatus.textContent =
          'Switched to bundled UI — enter your Gateway URL and token below.';
        developmentStatus.textContent = 'Switched to bundled UI.';
        developmentBannerStatus.textContent = '';
        return;
      }
    }
    await window.farmslotDesktop.openUi();
  } catch (cause) {
    developmentStatus.textContent = cause.message;
    developmentBannerStatus.textContent = cause.message;
  } finally {
    buttons.forEach((btn) => {
      btn.disabled = false;
    });
  }
}
developmentForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void openDevelopment(developmentEnabled.checked);
});
document.querySelector('#development-retry').addEventListener('click', () => {
  void openDevelopment(true);
});
document.querySelector('#development-bundled').addEventListener('click', () => {
  void openDevelopment(false, { useSavedUrl: true });
});
developmentBannerRetry.addEventListener('click', () => {
  void openDevelopment(true, { useSavedUrl: true });
});
developmentBannerBundled.addEventListener('click', () => {
  void openDevelopment(false, { useSavedUrl: true });
});

const buildSummary = document.querySelector('#build-summary');
const buildTime = document.querySelector('#build-time');
const uiSyncSummary = document.querySelector('#ui-sync-summary');
const updateStatus = document.querySelector('#update-status');
const checkUiUpdateButton = document.querySelector('#check-ui-update');
const applyUiUpdateButton = document.querySelector('#apply-ui-update');
const checkAppUpdateButton = document.querySelector('#check-app-update');
const installAppUpdateButton = document.querySelector('#install-app-update');
const openReleaseButton = document.querySelector('#open-release-url');

function renderBuildAndUpdateState(preferences) {
  const info = preferences?.buildInfo;
  if (info) {
    const sha =
      typeof info.commitSha === 'string' && info.commitSha !== 'unknown'
        ? info.commitSha.slice(0, 7)
        : 'dev';
    buildSummary.textContent = `v${info.version} (${sha}${info.dirty ? '-dirty' : ''})`;
    buildTime.textContent = info.builtAt ? new Date(info.builtAt).toLocaleString() : '—';
  }
  renderUiSync(preferences?.uiSync);
  renderAppUpdate(preferences?.appUpdate);
}

function renderUiSync(uiSync) {
  if (!uiSync) return;
  if (uiSync.source === 'synced' && uiSync.activeHash) {
    const label = uiSync.activeCommitSha
      ? `${uiSync.activeCommitSha.slice(0, 7)} / ${uiSync.activeHash.slice(0, 8)}`
      : uiSync.activeHash.slice(0, 8);
    uiSyncSummary.textContent = `Synced from gateway (${label})`;
  } else {
    uiSyncSummary.textContent = 'Bundled';
  }
  applyUiUpdateButton.hidden = !uiSync.updateReady;
  if (uiSync.updateReady) {
    updateStatus.textContent = 'A newer Command Center UI is ready to reload.';
  } else if (uiSync.lastStatus === 'unsupported') {
    updateStatus.textContent = 'Connected gateway does not publish a UI bundle; using bundled UI.';
  } else if (uiSync.lastStatus === 'baked-newer') {
    updateStatus.textContent = 'Bundled UI is newer than the connected gateway.';
  } else if (uiSync.lastStatus === 'up-to-date') {
    updateStatus.textContent = 'Command Center UI is up to date.';
  } else if (uiSync.lastError) {
    updateStatus.textContent = uiSync.lastError;
  }
}

function renderAppUpdate(appUpdate) {
  if (!appUpdate) return;
  const available = appUpdate.status === 'update-available' && Boolean(appUpdate.releaseUrl);
  openReleaseButton.hidden = !available;
  const install = appUpdate.install ?? { phase: 'idle' };
  const busy = ['downloading', 'verifying'].includes(install.phase);
  installAppUpdateButton.hidden = !available && install.phase !== 'ready';
  installAppUpdateButton.disabled = busy;
  installAppUpdateButton.textContent =
    install.phase === 'ready' ? 'Restart to Update' : 'Download and Install';
  if (install.phase === 'downloading') {
    const progress = install.percent === null ? '' : ` ${install.percent}%`;
    updateStatus.textContent = `Downloading Farmslot v${install.version}…${progress}`;
  } else if (install.phase === 'verifying') {
    updateStatus.textContent = `Verifying Farmslot v${install.version}…`;
  } else if (install.phase === 'ready') {
    updateStatus.textContent = `Farmslot v${install.version} is ready. It is installed when you restart or quit.`;
  } else if (install.phase === 'error') {
    updateStatus.textContent = `Could not install Farmslot v${install.version}: ${install.error}`;
  } else if (available) {
    updateStatus.textContent = `Farmslot v${appUpdate.latestVersion} is available (current: v${appUpdate.currentVersion}).`;
  } else if (appUpdate.status === 'up-to-date' && appUpdate.checkedAt) {
    updateStatus.textContent = `Farmslot v${appUpdate.currentVersion} is up to date.`;
  } else if (appUpdate.status === 'error' && appUpdate.error) {
    updateStatus.textContent = `App update check failed: ${appUpdate.error}`;
  }
}

if (loadedPreferences) {
  renderBuildAndUpdateState(loadedPreferences);
}

checkUiUpdateButton.addEventListener('click', async () => {
  if (!window.farmslotDesktop.checkUiUpdate) return;
  checkUiUpdateButton.disabled = true;
  updateStatus.textContent = 'Checking gateway for UI updates…';
  try {
    renderUiSync(await window.farmslotDesktop.checkUiUpdate());
  } catch (cause) {
    updateStatus.textContent = cause.message;
  } finally {
    checkUiUpdateButton.disabled = false;
  }
});

applyUiUpdateButton.addEventListener('click', async () => {
  if (!window.farmslotDesktop.applyUiUpdate) return;
  applyUiUpdateButton.disabled = true;
  try {
    await window.farmslotDesktop.applyUiUpdate();
  } catch (cause) {
    updateStatus.textContent = cause.message;
    applyUiUpdateButton.disabled = false;
  }
});

checkAppUpdateButton.addEventListener('click', async () => {
  if (!window.farmslotDesktop.checkAppUpdate) return;
  checkAppUpdateButton.disabled = true;
  updateStatus.textContent = 'Checking GitHub Releases for app updates…';
  try {
    renderAppUpdate(await window.farmslotDesktop.checkAppUpdate());
  } catch (cause) {
    updateStatus.textContent = cause.message;
  } finally {
    checkAppUpdateButton.disabled = false;
  }
});

installAppUpdateButton.addEventListener('click', async () => {
  if (!window.farmslotDesktop.installAppUpdate) return;
  try {
    renderAppUpdate(await window.farmslotDesktop.installAppUpdate());
  } catch (cause) {
    updateStatus.textContent = cause.message;
  }
});

window.farmslotDesktop.onAppUpdateState?.(renderAppUpdate);

openReleaseButton.addEventListener('click', async () => {
  if (!window.farmslotDesktop.openReleaseUrl) return;
  try {
    await window.farmslotDesktop.openReleaseUrl();
  } catch (cause) {
    updateStatus.textContent = cause.message;
  }
});
