const { contextBridge, ipcRenderer } = require('electron');

// Main-process navigation changes only the current document's fragment.
ipcRenderer.on('desktop:navigate', (_event, route) => {
  if (
    typeof route === 'string' &&
    route.startsWith('#') &&
    ['/cc/', '/'].includes(location.pathname)
  ) {
    location.hash = route;
  }
});

contextBridge.exposeInMainWorld('farmslotDesktop', {
  loadConnection: () => ipcRenderer.invoke('desktop:load-connection'),
  saveConnection: (connection) => ipcRenderer.invoke('desktop:save-connection', connection),
  // Saved gateways, by id, name and address. No credential crosses this bridge.
  listProfiles: () => ipcRenderer.invoke('desktop:list-profiles'),
  saveProfile: (profile) => ipcRenderer.invoke('desktop:save-profile', profile),
  switchProfile: (id) => ipcRenderer.invoke('desktop:switch-profile', id),
  // Opens the gateway in a window of its own, or shows the window that already has it.
  openProfileWindow: (id) => ipcRenderer.invoke('desktop:open-profile-window', id),
  renameProfile: (id, name) => ipcRenderer.invoke('desktop:rename-profile', id, name),
  deleteProfile: (id) => ipcRenderer.invoke('desktop:delete-profile', id),
  openUi: () => ipcRenderer.invoke('desktop:open-ui'),
  saveDevelopment: (value) => ipcRenderer.invoke('desktop:save-development', value),
  copyCurrentLink: () => ipcRenderer.invoke('desktop:copy-current-link'),
  loadPreferences: () => ipcRenderer.invoke('desktop:load-preferences'),
  saveShortcut: (shortcut) => ipcRenderer.invoke('desktop:save-shortcut', shortcut),
  updateAttention: (state) => ipcRenderer.invoke('desktop:update-attention', state),
  // Chords of the menu items, as the operator chose them in Command Center.
  setMenuShortcuts: (shortcuts) => ipcRenderer.invoke('desktop:set-menu-shortcuts', shortcuts),
  checkUiUpdate: () => ipcRenderer.invoke('desktop:check-ui-update'),
  applyUiUpdate: () => ipcRenderer.invoke('desktop:apply-ui-update'),
  checkAppUpdate: () => ipcRenderer.invoke('desktop:check-app-update'),
  openReleaseUrl: () => ipcRenderer.invoke('desktop:open-release-url'),
  // Downloads and verifies the update, or restarts into one that is ready.
  installAppUpdate: () => ipcRenderer.invoke('desktop:install-app-update'),
  // What macOS says of the microphone, and the settings page where the user changes it.
  microphoneAccess: () => ipcRenderer.invoke('desktop:microphone-access'),
  openMicrophoneSettings: () => ipcRenderer.invoke('desktop:open-microphone-settings'),
  onAppUpdateState: (listener) => {
    const handler = (_event, state) => listener(state);
    ipcRenderer.on('desktop:app-update-state', handler);
    return () => ipcRenderer.removeListener('desktop:app-update-state', handler);
  },
  onResume: (listener) => {
    const handler = () => listener();
    ipcRenderer.on('desktop:resume', handler);
    return () => ipcRenderer.removeListener('desktop:resume', handler);
  },
  // The Edit menu's Find, Find Next and Find Previous.
  onFind: (listener) => {
    const handler = (_event, action) => {
      if (['open', 'next', 'previous'].includes(action)) listener(action);
    };
    ipcRenderer.on('desktop:find', handler);
    return () => ipcRenderer.removeListener('desktop:find', handler);
  },
  // The View menu's Toggle Sidebar.
  onShortcut: (listener) => {
    const handler = (_event, action) => {
      if (action === 'toggle-sidebar') listener(action);
    };
    ipcRenderer.on('desktop:shortcut', handler);
    return () => ipcRenderer.removeListener('desktop:shortcut', handler);
  },
});
