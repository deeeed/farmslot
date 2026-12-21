// The application menu's Edit and View menus.
/** Channel the Edit menu's Find items use to ask the page to find. */
export const FIND_CHANNEL = 'desktop:find';
export const FIND_ACTIONS = ['open', 'next', 'previous'];

/** Sends a Find item's action to the page in `browserWindow`, if it is still open. */
export function sendFind(browserWindow, action) {
  const contents = browserWindow?.webContents;
  if (!contents || contents.isDestroyed?.()) return false;
  contents.send(FIND_CHANNEL, action);
  return true;
}

/**
 * The standard Edit menu plus Find, Find Next and Find Previous. The page's own key handler sees
 * these keys first; the items run the same find for a menu click or a key the page left alone.
 */
export function buildEditMenuItem(getTarget) {
  const findItem = (label, accelerator, action) => ({
    label,
    accelerator,
    click: (_menuItem, browserWindow) => {
      sendFind(browserWindow ?? getTarget(), action);
    },
  });
  return {
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'pasteAndMatchStyle' },
      { role: 'delete' },
      { role: 'selectAll' },
      { type: 'separator' },
      {
        label: 'Find',
        submenu: [
          findItem('Find…', 'CmdOrCtrl+F', 'open'),
          findItem('Find Next', 'CmdOrCtrl+G', 'next'),
          findItem('Find Previous', 'CmdOrCtrl+Shift+G', 'previous'),
        ],
      },
    ],
  };
}

export const VIEW_MENU_ITEM = {
  label: 'View',
  submenu: [
    { role: 'reload' },
    { role: 'toggleDevTools' },
    { type: 'separator' },
    { role: 'resetZoom' },
    { role: 'zoomIn' },
    { role: 'zoomOut' },
    { type: 'separator' },
    { role: 'togglefullscreen' },
  ],
};
