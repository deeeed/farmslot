// One window of the app and everything that belongs to its gateway: the connection, the browser
// storage, the page server with its security policy, the synced UI and the attention counts.
import { join } from 'node:path';

import { BrowserWindow, Menu, screen, session, shell } from 'electron';

import { attachHistoryNavigation } from './navigation-history.mjs';
import { restoreBounds, savedRoute, validateAttention } from './preferences.mjs';
import {
  allowsPermission,
  assertTrustedSender,
  contentSecurityPolicyForConnection,
  gatewayViewRoute,
  isAppPage,
  isUiPage,
  linkAction,
  shouldReloadUiForCspChange,
} from './security.mjs';
import { startUiServer } from './server.mjs';
import { uiUrl } from './ui-source.mjs';
import { UiUpdates } from './ui-updates.mjs';
import { desktopViewLinkFromUrl, resolveCopyCurrentViewLink } from './view-links.mjs';

const DISCONNECTED = Object.freeze({ connected: false, ready: false, decisions: 0 });

/**
 * `app` is what the windows share; it never holds a connection. `slot` names the storage: two
 * windows are never on one slot, so they share no cookies, page storage, origin or UI cache.
 * `view` holds the last route and bounds. The primary window hides when closed and lives until
 * the app quits; another window is disposed of.
 */
export class GatewayWindow {
  #app;
  #clientSession;
  #connection;
  #developmentUrl;
  #isQuitting;
  #profile;
  #reportError;
  #root;
  #server;
  #view;
  #window = null;
  #attention = DISCONNECTED;
  #pendingRoute = null;
  #openingRoute = false;
  #ready = false;
  #boundsTimer;
  #recovery = null;
  #lastServedUiCsp = null;
  #disposed = null;

  constructor(app, { slot, primary, connection, view }) {
    this.#app = app;
    this.#connection = connection;
    this.#developmentUrl = app.developmentUrl;
    this.#isQuitting = app.isQuitting;
    this.#profile = app.profile;
    this.#reportError = app.reportError;
    this.#root = app.root;
    this.#view = view;
    this.slot = slot;
    this.primary = primary;
  }

  /** A window with its storage and page server ready; `start` shows it. */
  static async create(app, options) {
    const created = new GatewayWindow(app, options);
    await created.#openStorage();
    created.#guardSession();
    await created.updates.restoreCached();
    return created;
  }

  async #openStorage() {
    const { directory, partition } = this.slot;
    // Keep preferences persistent, but never write credential-bearing resource URLs to HTTP cache.
    this.#clientSession = session.fromPartition(partition, { cache: false });
    await this.#clientSession.clearCache();
    this.#server = await startUiServer(
      join(this.#root, 'ui-dist'),
      join(this.#root, 'settings'),
      directory,
      (requestPath) => {
        const csp = contentSecurityPolicyForConnection(this.#connection);
        if (requestPath === '/cc/' || requestPath === '/cc/index.html') this.#lastServedUiCsp = csp;
        return csp;
      },
    );
    this.updates = new UiUpdates({
      server: this.#server,
      directory,
      buildInfo: this.#app.buildInfo,
      getContents: () => this.#contents(),
      getConnection: () => this.#connection,
      developmentUrl: this.#developmentUrl,
      openLastRoute: () => this.#loadUi(this.#view.route),
      notifyReady: () => this.#app.notifyUiUpdate(this),
      onStateChange: this.#app.refresh,
    });
  }

  #contents() {
    return this.#window && !this.#window.isDestroyed() ? this.#window.webContents : null;
  }

  #isOwnUi(url) {
    return isUiPage(url, this.#server.origin, this.#developmentUrl());
  }

  #isOwnPage(url) {
    return isAppPage(url, this.#server.origin, this.#developmentUrl());
  }

  getConnection() {
    return this.#connection;
  }

  setConnection(next) {
    this.#connection = next;
    this.refreshTitle();
  }

  getAttention() {
    return this.#attention;
  }

  updateAttention(value) {
    this.#setAttention(validateAttention(value));
  }

  getBrowserWindow() {
    return this.#contents() ? this.#window : null;
  }

  getRoute() {
    return this.#pendingRoute ?? this.#view.route;
  }

  async start() {
    await this.#createWindow();
    this.#ready = true;
    await this.#flushRoute();
    this.checkUiUpdate();
  }

  /** Throws unless the request comes from this window's own page. */
  assertSender(event) {
    assertTrustedSender(event, this.#window, this.#server.origin, this.#developmentUrl());
  }

  assertUiSender(event, message) {
    this.assertSender(event);
    if (!this.#isOwnUi(event.senderFrame.url)) throw new Error(message);
  }

  uiUrl() {
    return uiUrl(this.#server.origin, this.#developmentUrl());
  }

  openUi() {
    return this.#connection ? this.#loadUi(this.getRoute()) : this.openPage('/settings');
  }

  /** A new document for a gateway chosen outside the page; the old one keeps nothing alive. */
  async openFresh() {
    // From the same address the UI would only change its fragment.
    await this.#window.loadURL('about:blank');
    if (await this.#loadUi(this.#view.route)) this.#contents()?.navigationHistory.clear();
    this.#window?.show();
  }

  viewLink(url = this.#contents()?.getURL()) {
    return desktopViewLinkFromUrl(
      url,
      this.#server.origin,
      this.#developmentUrl(),
      this.#profile.scheme,
    );
  }

  copyableViewLink() {
    return resolveCopyCurrentViewLink(
      this.#contents()?.getURL(),
      this.#server.origin,
      this.#developmentUrl(),
      this.#profile.scheme,
    );
  }

  resume() {
    const page = this.#contents();
    if (page && this.#isOwnPage(page.getURL())) page.send('desktop:resume');
    this.checkUiUpdate();
  }

  // What a change of connection asks of its window.
  resetUi(options) {
    return this.updates.reset(options);
  }

  refreshTray() {
    this.#app.refreshTray();
  }

  forgetRoute() {
    this.#pendingRoute = null;
    this.#view.save({ route: '#home' });
    this.#setAttention(DISCONNECTED);
  }

  reloadForCsp() {
    const page = this.#contents();
    if (!page) return;
    const reload = shouldReloadUiForCspChange({
      isPending: this.#connection.pending === true,
      previousCsp: this.#lastServedUiCsp,
      nextCsp: contentSecurityPolicyForConnection(this.#connection),
      isOnUiPage: this.#isOwnUi(page.getURL()),
    });
    if (reload) page.reloadIgnoringCache();
  }

  checkUiUpdate() {
    if (!this.#developmentUrl() && !this.#isQuitting()) void this.updates.check();
  }

  #setAttention(value) {
    this.#attention = value;
    this.#app.refreshTray();
  }

  refreshTitle(pageTitle = this.#contents()?.getTitle()) {
    if (!this.#contents()) return;
    const source = this.#developmentUrl() ? ' [Live]' : ' [Bundled]';
    const title = this.#profile.development
      ? `${this.#profile.name}: ${pageTitle}${source}`
      : pageTitle;
    const gateway = this.#app.gatewayName(this.#connection);
    this.#window.setTitle(gateway ? `${gateway} · ${title}` : title);
  }

  #showDevelopmentUnavailable() {
    if (this.#isQuitting()) return Promise.resolve();
    this.#recovery ??= this.openPage('/settings?developmentUnavailable=1').finally(() => {
      this.#recovery = null;
    });
    return this.#recovery;
  }

  async #loadUi(target) {
    try {
      await this.#window.loadURL(uiUrl(this.#server.origin, this.#developmentUrl()) + target);
      return true;
    } catch (error) {
      // Another navigation can supersede an in-flight load.
      if (error.code === 'ERR_ABORTED') return false;
      if (!this.#developmentUrl()) throw error;
      await this.#showDevelopmentUnavailable();
      return false;
    }
  }

  async openPage(path) {
    if (this.#isQuitting()) return;
    if (!this.#contents()) await this.#createWindow();
    await this.#window.loadURL(`${this.#server.origin}${path}`);
    this.#window.show();
    this.#window.focus();
  }

  async show(target) {
    if (!this.#contents()) await this.#createWindow();
    if (this.#window.isMinimized()) this.#window.restore();
    let opened = true;
    if (target && this.#connection) {
      if (this.#isOwnUi(this.#contents().getURL()) && !this.#contents().isLoadingMainFrame()) {
        // loadURL waits for a full document load, which a fragment change may
        // never produce. The preload receives this even before the UI boots.
        this.#contents().send('desktop:navigate', target);
      } else {
        opened = await this.#loadUi(target);
      }
    }
    this.#window.show();
    this.#window.focus();
    return opened;
  }

  async #flushRoute() {
    if (!this.#ready || this.#openingRoute || this.#isQuitting()) return;
    this.#openingRoute = true;
    try {
      while (this.#pendingRoute && !this.#isQuitting()) {
        const target = this.#pendingRoute;
        const opened = await this.show(this.#connection ? target : undefined);
        // Connection Settings consumes the pending route after login. Do not
        // reload that form when another link arrives while the user is typing.
        if (!this.#connection || opened === false) break;
        if (this.#pendingRoute === target) this.#pendingRoute = null;
      }
    } finally {
      this.#openingRoute = false;
    }
  }

  /** Shows a view of this window's gateway. It never changes which gateway that is. */
  openRoute(target) {
    this.#pendingRoute = target;
    this.#flushRoute().catch((error) => this.#reportError('Could not open Farmslot link', error));
  }

  async #openLink(url) {
    const linked = this.#app.profileRoute(url);
    if (linked) return this.openRoute(linked);
    switch (linkAction(url, this.#server.origin, this.#connection, this.#developmentUrl())) {
      case 'internal':
        await this.#window.loadURL(url);
        break;
      case 'view':
        this.openRoute(gatewayViewRoute(url, this.#connection));
        break;
      case 'download':
        this.#contents().downloadURL(url);
        break;
      case 'external':
        await shell.openExternal(url);
        break;
    }
  }

  saveBounds() {
    clearTimeout(this.#boundsTimer);
    if (this.#contents()) this.#view.save({ bounds: this.#window.getNormalBounds() });
  }

  #trySaveBounds() {
    try {
      this.saveBounds();
    } catch (error) {
      this.#reportError('Could not save window position', error);
    }
  }

  #guardNavigation(page) {
    const follow = (url) =>
      this.#openLink(url).catch((error) => this.#reportError('Could not open link', error));
    page.setWindowOpenHandler(({ url }) => {
      void follow(url);
      return { action: 'deny' };
    });
    page.on('will-navigate', (event, url) => {
      if (this.#isOwnPage(url)) return;
      event.preventDefault();
      void follow(url);
    });
    page.on('will-redirect', (event, url) => {
      if (!this.#isOwnPage(url)) event.preventDefault();
    });
    page.on('will-attach-webview', (event) => event.preventDefault());
    page.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
      if (!isMainFrame || code === -3 || !this.#developmentUrl() || !this.#isOwnUi(url)) return;
      this.#showDevelopmentUnavailable().catch((error) =>
        this.#reportError('Could not open recovery settings', error),
      );
    });
  }

  #followPage(page) {
    const rememberRoute = (url) => {
      this.#app.updateCopyLink(this, url);
      if (!this.#isOwnUi(url)) return;
      try {
        const shown = savedRoute(new URL(url).hash);
        this.#view.save({ route: shown });
        if (this.#pendingRoute === shown) this.#pendingRoute = null;
      } catch (error) {
        this.#reportError('Could not save last view', error);
      }
    };
    page.on('page-title-updated', (event, title) => {
      event.preventDefault();
      this.refreshTitle(title);
    });
    page.on('did-navigate', (_event, url) => rememberRoute(url));
    page.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame) rememberRoute(url);
    });
    page.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) this.#setAttention(DISCONNECTED);
    });
    page.on('render-process-gone', () => this.#setAttention(DISCONNECTED));
  }

  #followWindow() {
    this.#window.on('close', (event) => {
      this.#trySaveBounds();
      if (!this.primary || this.#isQuitting()) return;
      event.preventDefault();
      this.#window.hide();
    });
    for (const event of ['resize', 'move'])
      this.#window.on(event, () => {
        clearTimeout(this.#boundsTimer);
        this.#boundsTimer = setTimeout(() => this.#trySaveBounds(), 300);
      });
    this.#window.on('focus', () => this.#app.onFocus(this));
    this.#window.on('closed', () => {
      clearTimeout(this.#boundsTimer);
      this.#window = null;
      if (!this.primary && !this.#isQuitting())
        this.dispose().catch((error) => this.#reportError('Could not close the window', error));
    });
    attachHistoryNavigation(this.#window, () => Menu.getApplicationMenu());
  }

  async #createWindow() {
    this.#window = new BrowserWindow({
      title: this.#app.gatewayName(this.#connection) ?? this.#profile.name,
      ...restoreBounds(
        this.#view.bounds,
        screen.getAllDisplays().map((display) => display.workArea),
      ),
      minWidth: 900,
      minHeight: 600,
      backgroundColor: '#11141b',
      show: false,
      webPreferences: {
        session: this.#clientSession,
        preload: join(this.#root, 'src/preload.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        navigateOnDragDrop: false,
        backgroundThrottling: false,
      },
    });
    this.#guardNavigation(this.#window.webContents);
    this.#followPage(this.#window.webContents);
    this.#followWindow();
    this.#window.once('ready-to-show', () => this.#window?.show());
    if (this.#connection) await this.#loadUi(this.#pendingRoute ?? this.#view.route);
    else await this.#window.loadURL(`${this.#server.origin}/settings`);
  }

  #guardSession() {
    this.#clientSession.webRequest.onHeadersReceived((details, callback) => {
      if (
        details.resourceType !== 'mainFrame' ||
        !this.#developmentUrl() ||
        !this.#isOwnUi(details.url)
      ) {
        callback({});
        return;
      }
      const headers = { ...details.responseHeaders };
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'content-security-policy') delete headers[key];
      }
      this.#lastServedUiCsp = contentSecurityPolicyForConnection(this.#connection);
      headers['Content-Security-Policy'] = [this.#lastServedUiCsp];
      callback({ responseHeaders: headers });
    });
    this.#app.microphone.guard(this.#clientSession, (page, permission, details) =>
      allowsPermission(
        this.#window,
        page,
        permission,
        details,
        this.#server.origin,
        this.#developmentUrl(),
      ),
    );
    this.#clientSession.on('will-download', (event, item, page) => {
      const action = linkAction(
        item.getURL(),
        this.#server.origin,
        this.#connection,
        this.#developmentUrl(),
      );
      if (!this.#contents() || page !== this.#contents() || action !== 'download') {
        event.preventDefault();
        return;
      }
      item.once('done', (_event, state) => {
        if (state === 'interrupted')
          this.#reportError(
            'Download failed',
            new Error('The download was interrupted. Try again.'),
          );
      });
      // Electron's native Save dialog lets the user choose the destination.
    });
  }

  /** Closes everything the window owned. Saved storage stays for the slot's next window. */
  dispose() {
    this.#disposed ??= (async () => {
      this.updates.stop();
      this.#app.onDisposed(this);
      if (this.#contents()) this.#window.destroy();
      await this.#server.close();
      this.#app.onReleased(this);
    })();
    return this.#disposed;
  }
}
