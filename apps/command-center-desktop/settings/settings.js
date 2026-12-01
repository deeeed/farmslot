const form = document.querySelector('#connection-form');
const gatewayUrl = document.querySelector('#gateway-url');
const auth = document.querySelector('#auth-mode');
const secret = document.querySelector('#secret');
const error = document.querySelector('#error');
const rememberMe = document.querySelector('#remember-me');
const button = form.querySelector('button');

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

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  error.textContent = '';
  button.disabled = true;
  try {
    const connection = {
      url: gatewayUrl.value.trim(),
      rememberMe: rememberMe.checked,
      pending: true,
    };
    if (auth.value === 'token') connection.token = secret.value;
    await window.farmslotDesktop.saveConnection(connection);
    await window.farmslotDesktop.openUi();
  } catch (cause) {
    error.textContent = cause.message;
    button.disabled = false;
  }
});

const desktopForm = document.querySelector('#desktop-form');
const shortcut = document.querySelector('#shortcut');
const shortcutStatus = document.querySelector('#shortcut-status');
const shortcutButton = desktopForm.querySelector('button');
shortcutButton.disabled = true;
try {
  const preferences = await window.farmslotDesktop.loadPreferences();
  shortcut.value = preferences.shortcut;
  document.title = `${preferences.profile} settings`;
  shortcutStatus.textContent = preferences.shortcutError;
} catch (cause) {
  shortcutStatus.textContent = cause.message;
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

const developmentForm = document.querySelector('#development-form');
const developmentEnabled = document.querySelector('#development-enabled');
const developmentUrl = document.querySelector('#development-url');
const developmentStatus = document.querySelector('#development-status');
try {
  const preferences = await window.farmslotDesktop.loadPreferences();
  developmentForm.hidden = !preferences.supportsDevelopment;
  developmentEnabled.checked = preferences.development.enabled;
  developmentUrl.value = preferences.development.url;
  document.querySelector('#development-recovery').hidden = !new URLSearchParams(
    location.search,
  ).has('developmentUnavailable');
} catch (cause) {
  error.textContent = cause.message;
}
async function openDevelopment(enabled) {
  const buttons = developmentForm.querySelectorAll('button');
  buttons.forEach((button) => {
    button.disabled = true;
  });
  developmentStatus.textContent = '';
  try {
    await window.farmslotDesktop.saveDevelopment({ enabled, url: developmentUrl.value.trim() });
    developmentEnabled.checked = enabled;
    await window.farmslotDesktop.openUi();
  } catch (cause) {
    developmentStatus.textContent = cause.message;
  } finally {
    buttons.forEach((button) => {
      button.disabled = false;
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
  void openDevelopment(false);
});

const buildSummary = document.querySelector('#build-summary');
const buildTime = document.querySelector('#build-time');
const uiSyncSummary = document.querySelector('#ui-sync-summary');
const updateStatus = document.querySelector('#update-status');
const checkUiUpdateButton = document.querySelector('#check-ui-update');
const applyUiUpdateButton = document.querySelector('#apply-ui-update');
const checkAppUpdateButton = document.querySelector('#check-app-update');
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
  if (available) {
    openReleaseButton.textContent = `Update available: v${appUpdate.latestVersion}`;
    updateStatus.textContent = `Farmslot v${appUpdate.latestVersion} is available (current: v${appUpdate.currentVersion}).`;
  } else if (appUpdate.status === 'up-to-date' && appUpdate.checkedAt) {
    updateStatus.textContent = `Farmslot v${appUpdate.currentVersion} is up to date.`;
  } else if (appUpdate.status === 'error' && appUpdate.error) {
    updateStatus.textContent = `App update check failed: ${appUpdate.error}`;
  }
}

try {
  const preferences = await window.farmslotDesktop.loadPreferences();
  renderBuildAndUpdateState(preferences);
} catch {
  // Initial preferences failure is already surfaced in the main settings sections.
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

openReleaseButton.addEventListener('click', async () => {
  if (!window.farmslotDesktop.openReleaseUrl) return;
  try {
    await window.farmslotDesktop.openReleaseUrl();
  } catch (cause) {
    updateStatus.textContent = cause.message;
  }
});
