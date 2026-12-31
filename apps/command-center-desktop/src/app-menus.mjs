// The application menu's Edit and View menus.
import { menuAccelerators, sendShortcut } from './menu-shortcuts.mjs';

/** Channel the Edit menu's Find items use to ask the page to find. */
export const FIND_CHANNEL = 'desktop:find';
export const FIND_ACTIONS = ['open', 'next', 'previous'];

/** The app's own menu: About, the update items, Connection Settings, Copy Link and Quit. */
export function buildAppMenuItem({ name, updateItems, canCopyLink, openSettings, copyLink, quit }) {
  return {
    label: name,
    submenu: [
      { role: 'about' },
      ...updateItems,
      { type: 'separator' },
      { label: 'Connection Settings…', accelerator: 'CmdOrCtrl+,', click: openSettings },
      {
        id: 'copy-desktop-link',
        label: 'Copy Link to Current View',
        enabled: canCopyLink,
        click: copyLink,
      },
      { type: 'separator' },
      { role: 'services' },
      { type: 'separator' },
      { role: 'hide' },
      { role: 'hideOthers' },
      { role: 'unhide' },
      { type: 'separator' },
      {
        id: 'quit-desktop',
        label: `Quit ${name}`,
        accelerator: 'CommandOrControl+Q',
        click: quit,
      },
    ],
  };
}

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
export function buildEditMenuItem(getTarget, accelerators = menuAccelerators()) {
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
          findItem('Find…', accelerators['find.open'], 'open'),
          findItem('Find Next', accelerators['find.next'], 'next'),
          findItem('Find Previous', accelerators['find.previous'], 'previous'),
        ],
      },
    ],
  };
}

const VIEW_ROLES = [
  { role: 'reload' },
  { role: 'toggleDevTools' },
  { type: 'separator' },
  { role: 'resetZoom' },
  { role: 'zoomIn' },
  { role: 'zoomOut' },
  { type: 'separator' },
  { role: 'togglefullscreen' },
];

/**
 * The View menu, with Toggle Sidebar. The page's own key handler sees its key first and leaves it
 * to a focused terminal off a Mac, where Ctrl+B is the tmux prefix; the item serves a menu click.
 */
export function buildViewMenuItem(getTarget, accelerators = menuAccelerators()) {
  return {
    label: 'View',
    submenu: [
      {
        label: 'Toggle Sidebar',
        accelerator: accelerators['global.toggleSidebar'],
        click: (_menuItem, browserWindow) => {
          sendShortcut(browserWindow ?? getTarget(), 'toggle-sidebar');
        },
      },
      { type: 'separator' },
      ...VIEW_ROLES,
    ],
  };
}

/** Ctrl+Cmd with a digit is free in macOS, in Command Center's shortcuts and in a terminal. */
const gatewayAccelerator = (index, modifiers) =>
  index < 9 ? `${modifiers}+${index + 1}` : undefined;

/**
 * The Gateway menu: Switch Gateway changes the window used last, New Window for Gateway leaves it
 * alone. `gateways` lists names and ids as that window sees them.
 */
export function buildGatewayMenuItem({ gateways, switchTo, openWindow }) {
  const { profiles, activeProfileId, openProfileIds } = gateways;
  const others = profiles.some(({ id }) => id !== activeProfileId);
  if (!others)
    return {
      label: 'Gateway',
      submenu: [
        { label: 'Add another gateway from the gateway name in the top bar', enabled: false },
      ],
    };
  const openElsewhere = (id) => openProfileIds.includes(id);
  return {
    label: 'Gateway',
    submenu: [
      {
        label: 'Switch Gateway',
        submenu: profiles.map(({ id, name }, index) => ({
          label: openElsewhere(id) ? `${name} (show its window)` : name,
          type: 'checkbox',
          checked: id === activeProfileId,
          enabled: id !== activeProfileId,
          accelerator: gatewayAccelerator(index, 'Control+Command'),
          click: () => (openElsewhere(id) ? openWindow(id) : switchTo(id)),
        })),
      },
      {
        label: 'New Window for Gateway',
        submenu: profiles.map(({ id, name }, index) => ({
          label: openElsewhere(id) ? `${name} (show its window)` : name,
          enabled: id !== activeProfileId,
          accelerator: gatewayAccelerator(index, 'Control+Alt+Command'),
          click: () => openWindow(id),
        })),
      },
    ],
  };
}
