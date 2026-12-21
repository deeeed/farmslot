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
  openUi: () => ipcRenderer.invoke('desktop:open-ui'),
  saveDevelopment: (value) => ipcRenderer.invoke('desktop:save-development', value),
  copyCurrentLink: () => ipcRenderer.invoke('desktop:copy-current-link'),
  loadPreferences: () => ipcRenderer.invoke('desktop:load-preferences'),
  saveShortcut: (shortcut) => ipcRenderer.invoke('desktop:save-shortcut', shortcut),
  updateAttention: (state) => ipcRenderer.invoke('desktop:update-attention', state),
  checkUiUpdate: () => ipcRenderer.invoke('desktop:check-ui-update'),
  applyUiUpdate: () => ipcRenderer.invoke('desktop:apply-ui-update'),
  checkAppUpdate: () => ipcRenderer.invoke('desktop:check-app-update'),
  openReleaseUrl: () => ipcRenderer.invoke('desktop:open-release-url'),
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
});
