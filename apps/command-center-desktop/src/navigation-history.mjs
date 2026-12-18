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
  if (!contents) return false;
  if (typeof contents.navigationHistory?.canGoBack === 'function') {
    return Boolean(contents.navigationHistory.canGoBack());
  }
  if (typeof contents.canGoBack === 'function') {
    return Boolean(contents.canGoBack());
  }
  return false;
}

export function canGoForward(target) {
  const contents = resolveLiveWebContents(target);
  if (!contents) return false;
  if (typeof contents.navigationHistory?.canGoForward === 'function') {
    return Boolean(contents.navigationHistory.canGoForward());
  }
  if (typeof contents.canGoForward === 'function') {
    return Boolean(contents.canGoForward());
  }
  return false;
}

export function goBack(target) {
  const contents = resolveLiveWebContents(target);
  if (!contents || !canGoBack(contents)) return false;
  if (typeof contents.navigationHistory?.goBack === 'function') {
    contents.navigationHistory.goBack();
    return true;
  }
  if (typeof contents.goBack === 'function') {
    contents.goBack();
    return true;
  }
  return false;
}

export function goForward(target) {
  const contents = resolveLiveWebContents(target);
  if (!contents || !canGoForward(contents)) return false;
  if (typeof contents.navigationHistory?.goForward === 'function') {
    contents.navigationHistory.goForward();
    return true;
  }
  if (typeof contents.goForward === 'function') {
    contents.goForward();
    return true;
  }
  return false;
}

export function updateHistoryMenuState(menu, target) {
  const backItem = menu?.getMenuItemById?.(HISTORY_BACK_MENU_ID);
  if (backItem) backItem.enabled = canGoBack(target);
  const forwardItem = menu?.getMenuItemById?.(HISTORY_FORWARD_MENU_ID);
  if (forwardItem) forwardItem.enabled = canGoForward(target);
}

export function handleAppCommand(target, command) {
  if (command === 'browser-backward') return goBack(target);
  if (command === 'browser-forward') return goForward(target);
  return false;
}

export function handleSwipe(target, direction) {
  if (direction === 'left') return goBack(target);
  if (direction === 'right') return goForward(target);
  return false;
}

export function buildHistoryMenuItem(getTarget) {
  const resolveTarget = () => (typeof getTarget === 'function' ? getTarget() : null);
  return {
    label: 'History',
    submenu: [
      {
        id: HISTORY_BACK_MENU_ID,
        label: 'Back',
        accelerator: 'CmdOrCtrl+[',
        enabled: canGoBack(resolveTarget()),
        click: (_menuItem, browserWindow) => {
          goBack(browserWindow ?? resolveTarget());
        },
      },
      {
        id: HISTORY_FORWARD_MENU_ID,
        label: 'Forward',
        accelerator: 'CmdOrCtrl+]',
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
  const onAppCommand = (_event, command) => {
    handleAppCommand(win, command);
  };
  const onSwipe = (_event, direction) => {
    handleSwipe(win, direction);
  };
  contents.on('did-navigate', sync);
  contents.on('did-navigate-in-page', sync);
  win.on('focus', sync);
  win.on('show', sync);
  win.on('closed', onClosed);
  win.on('app-command', onAppCommand);
  win.on('swipe', onSwipe);
  sync();
  return () => {
    contents.off?.('did-navigate', sync);
    contents.off?.('did-navigate-in-page', sync);
    win.off?.('focus', sync);
    win.off?.('show', sync);
    win.off?.('closed', onClosed);
    win.off?.('app-command', onAppCommand);
    win.off?.('swipe', onSwipe);
  };
}
