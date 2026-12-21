import { menuAccelerators } from './menu-shortcuts.mjs';

export const HISTORY_BACK_MENU_ID = 'nav-back';
export const HISTORY_FORWARD_MENU_ID = 'nav-forward';

function isDestroyed(object) {
  return typeof object?.isDestroyed === 'function' && Boolean(object.isDestroyed());
}

/**
 * Resolve a live Electron `webContents` from either a `BrowserWindow` or a
 * `webContents` instance, returning `null` when missing or destroyed.
 */
export function resolveLiveWebContents(target) {
  if (!target || isDestroyed(target)) return null;
  if ('webContents' in target) {
    const contents = target.webContents;
    return contents && !isDestroyed(contents) ? contents : null;
  }
  return target;
}

export function canGoBack(target) {
  const contents = resolveLiveWebContents(target);
  return Boolean(contents?.navigationHistory?.canGoBack?.());
}

export function canGoForward(target) {
  const contents = resolveLiveWebContents(target);
  return Boolean(contents?.navigationHistory?.canGoForward?.());
}

export function goBack(target) {
  const contents = resolveLiveWebContents(target);
  if (!contents?.navigationHistory?.canGoBack?.()) return false;
  contents.navigationHistory.goBack();
  return true;
}

export function goForward(target) {
  const contents = resolveLiveWebContents(target);
  if (!contents?.navigationHistory?.canGoForward?.()) return false;
  contents.navigationHistory.goForward();
  return true;
}

export function updateHistoryMenuState(menu, target) {
  const backItem = menu?.getMenuItemById?.(HISTORY_BACK_MENU_ID);
  if (backItem) backItem.enabled = canGoBack(target);
  const forwardItem = menu?.getMenuItemById?.(HISTORY_FORWARD_MENU_ID);
  if (forwardItem) forwardItem.enabled = canGoForward(target);
}

export function handleSwipe(target, direction) {
  if (direction === 'left') return goBack(target);
  if (direction === 'right') return goForward(target);
  return false;
}

export function buildHistoryMenuItem(getTarget, accelerators = menuAccelerators()) {
  const resolveTarget = () => (typeof getTarget === 'function' ? getTarget() : null);
  return {
    label: 'History',
    submenu: [
      {
        id: HISTORY_BACK_MENU_ID,
        label: 'Back',
        accelerator: accelerators['nav.back'],
        enabled: canGoBack(resolveTarget()),
        click: (_menuItem, browserWindow) => {
          goBack(browserWindow ?? resolveTarget());
        },
      },
      {
        id: HISTORY_FORWARD_MENU_ID,
        label: 'Forward',
        accelerator: accelerators['nav.forward'],
        enabled: canGoForward(resolveTarget()),
        click: (_menuItem, browserWindow) => {
          goForward(browserWindow ?? resolveTarget());
        },
      },
    ],
  };
}

export function attachHistoryNavigation(win, getMenu) {
  const contents = resolveLiveWebContents(win);
  if (!contents) return () => {};
  const resolveMenu = () => (typeof getMenu === 'function' ? getMenu() : null);
  const sync = () => updateHistoryMenuState(resolveMenu(), win);
  const onClosed = () => updateHistoryMenuState(resolveMenu(), null);
  const onSwipe = (_event, direction) => {
    handleSwipe(win, direction);
  };
  contents.on('did-navigate', sync);
  contents.on('did-navigate-in-page', sync);
  win.on('focus', sync);
  win.on('show', sync);
  win.on('closed', onClosed);
  win.on('swipe', onSwipe);
  sync();
  return () => {
    contents.off?.('did-navigate', sync);
    contents.off?.('did-navigate-in-page', sync);
    win.off?.('focus', sync);
    win.off?.('show', sync);
    win.off?.('closed', onClosed);
    win.off?.('swipe', onSwipe);
  };
}
