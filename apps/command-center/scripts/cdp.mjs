#!/usr/bin/env node
// Reusable Farmslot UI CDP + gateway RPC helper.
//
// Usage:
//   node scripts/cdp.mjs eval <hash|-|<route#hash>> <expr>  Evaluate JS in a page tab (- = first tab).
//   node scripts/cdp.mjs eval <hash> --file <path>    Evaluate the file contents in page context.
//   node scripts/cdp.mjs eval <hash> --file <p> --out <f>  Also write the result JSON to a file (evidence).
//   node scripts/cdp.mjs focus <hash>                 Front the tab + grant clipboard (probes that click copy buttons).
//   node scripts/cdp.mjs goto <hash|url> [--new]      Navigate a reused Command Center tab.
//   node scripts/cdp.mjs login <hash> [--username <u>] [--password-stdin | --password-file <path>] Fill the auth form from an explicit token profile or password input.
//   node scripts/cdp.mjs screenshot <hash> <path> [--appearance dark|light] [--width N --height N]
//   node scripts/cdp.mjs viewport <hash> <width> <height> Resize the browser content area.
//   node scripts/cdp.mjs fill <hash> <selector> <text> Type into a control with real CDP input.
//   node scripts/cdp.mjs fill <hash> <selector> --stdin Read sensitive input from stdin, keeping it out of process arguments.
//   node scripts/cdp.mjs click <hash> <selector>       Click a control, searching shadow roots.
//   node scripts/cdp.mjs click <hash> <selector> --allow-disabled  Send real pointer input to a disabled control for stale-action proofs.
//   node scripts/cdp.mjs click <hash> <selector> --observe-file <path>  Read a probe immediately after the real click.
//   node scripts/cdp.mjs key <hash> <1-9|Enter|Escape|Tab> Send a real key to the focused control.
//   node scripts/cdp.mjs select <hash> <selector> <value> Choose a styled choice or native select option.
//   Selectors may cross shadow roots with >>>, e.g. native-session-view >>> textarea.
//   node scripts/cdp.mjs tabs                         List CDP tabs.
//   node scripts/cdp.mjs close <hash>                 Close a matching tab.
//   node scripts/cdp.mjs gateway <method> [paramsJson] [--observed] Send an RPC; optionally require a verified resource observation.
//   node scripts/cdp.mjs baseline <hash> <cold|reconnect|diff|gate> [gate-route] Measure actual websocket reads;
//     gate also counts /api/run-artifact HTTP bytes and stops at the rendered diff.
//   node scripts/cdp.mjs idle-reads <hash> <ms> <methodsJson> Count outgoing reads in a settled page.
//
// Env:
//   FARMSLOT_CDP_PORT       CDP port (default 9323).
//   FARMSLOT_CDP_HOST       CDP address (default 127.0.0.1); must match debug-chrome.sh.
//   FARMSLOT_UI_URL         Command Center URL used by `goto` for hash targets (default from .env.ports VITE_PORT, else 5174).
//   FARMSLOT_DESKTOP_ORIGIN Explicit trusted Electron desktop UI origin (required when driving Farmslot Desktop).
//   FARMSLOT_GATEWAY        Gateway WS url (default ws://localhost:7777).
//   FARMSLOT_GATEWAY_PROFILE names an explicit automation/test profile in FARMSLOT_HOME.
//
// Exit codes: 0 on success, 1 on usage error, 2 on runtime error (no tab / WS failure).

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import WebSocket from 'ws';

import {
  automationGatewayTarget,
  automationGatewayUrl,
} from '../../../scripts/lib/gateway-profile.mjs';

import {
  measureOfflineClientStore,
  observeIdleGatewayReads,
} from './offline-client-store-baseline.mjs';

const CDP_PORT = process.env.FARMSLOT_CDP_PORT ?? '9323';
// Must match debug-chrome.sh: it verifies which process owns CDP at this exact
// address before allowing us to drive it. Connecting to "localhost" here would let
// resolution pick a different socket than the one that was checked.
const CDP_HOST = process.env.FARMSLOT_CDP_HOST ?? '127.0.0.1';
const UI_URL = process.env.FARMSLOT_UI_URL ?? defaultUiUrl();
let GATEWAY_URL = process.env.FARMSLOT_GATEWAY ?? 'ws://localhost:7777/ws';
let GATEWAY_CREDENTIAL = null;

const LOGIN_USAGE =
  'usage: cdp.mjs login <hash> [--username <principal-id>] [--gateway <ws-url> [--allow-proxy-gateway]] [--password-stdin | --password-file <path>]';

export function parseLoginArgs(args) {
  const [hash, ...flags] = args;
  if (!hash || (hash.startsWith('--') && hash !== '-')) throw new Error(LOGIN_USAGE);
  let username;
  let gatewayUrl;
  let allowProxyGateway = false;
  let passwordStdin = false;
  let passwordFile;
  for (let i = 0; i < flags.length; i += 1) {
    const flag = flags[i];
    if (flag === '--username') {
      const value = flags[++i];
      if (!value || value.startsWith('--')) throw new Error(LOGIN_USAGE);
      username = value;
    } else if (flag === '--gateway') {
      const value = flags[++i];
      if (!value || value.startsWith('--')) throw new Error(LOGIN_USAGE);
      let parsedUrl;
      try {
        parsedUrl = new URL(value);
      } catch {
        throw new Error(`Invalid --gateway URL: ${value}`);
      }
      if (parsedUrl.protocol !== 'ws:' && parsedUrl.protocol !== 'wss:') {
        throw new Error(
          `Invalid --gateway URL protocol (${parsedUrl.protocol}): use ws:// or wss://.`,
        );
      }
      gatewayUrl = value;
    } else if (flag === '--allow-proxy-gateway') {
      allowProxyGateway = true;
    } else if (flag === '--password-stdin') {
      passwordStdin = true;
    } else if (flag === '--password-file') {
      const value = flags[++i];
      if (!value || value.startsWith('--')) throw new Error(LOGIN_USAGE);
      passwordFile = value;
    } else {
      throw new Error(LOGIN_USAGE);
    }
  }
  if (passwordStdin && passwordFile) {
    throw new Error('Use either --password-stdin or --password-file, not both.');
  }
  if (allowProxyGateway) {
    if (!gatewayUrl) {
      throw new Error('--allow-proxy-gateway requires --gateway <ws-url>.');
    }
    if (!isLoopbackHost(new URL(gatewayUrl).hostname)) {
      throw new Error(
        '--allow-proxy-gateway is only permitted for loopback proxy URLs (localhost / 127.0.0.1 / [::1]).',
      );
    }
  }
  return { hash, username, gatewayUrl, allowProxyGateway, passwordStdin, passwordFile };
}

/**
 * Resolves the gateway URL and credential for token-profile `cdp.mjs login`.
 * Keeps profile tokens bound to their configured gateway URL unless the caller explicitly opts
 * into a loopback observation proxy (`--gateway <loopback-ws-url> --allow-proxy-gateway`) for a
 * loopback automation profile.
 */
export async function resolveTokenLoginGatewayTarget(
  parsed,
  env = process.env,
  loadTarget = automationGatewayTarget,
) {
  const profileName = env.FARMSLOT_GATEWAY_PROFILE;
  if (parsed.gatewayUrl && parsed.allowProxyGateway) {
    if (!isLoopbackHost(new URL(parsed.gatewayUrl).hostname)) {
      throw new Error(
        '--allow-proxy-gateway is only permitted for loopback proxy URLs (localhost / 127.0.0.1 / [::1]).',
      );
    }
    const target = await loadTarget(undefined, profileName);
    if (target?.url && !isLoopbackHost(new URL(target.url).hostname)) {
      throw new Error(
        `Refusing to redirect non-loopback profile gateway (${target.url}) through --allow-proxy-gateway.`,
      );
    }
    return {
      url: parsed.gatewayUrl,
      credential: target?.credential ?? null,
    };
  }
  const requestedUrl = parsed.gatewayUrl ?? env.FARMSLOT_GATEWAY;
  const target = await loadTarget(requestedUrl, profileName);
  return {
    url: target?.url ?? requestedUrl ?? 'ws://localhost:7777',
    credential: target?.credential ?? null,
  };
}

export async function resolveLoginGatewayUrl(
  parsed,
  env = process.env,
  resolveProfileUrl = automationGatewayUrl,
) {
  const explicitGateway = parsed.gatewayUrl ?? env.FARMSLOT_GATEWAY;
  if (parsed.passwordStdin || parsed.passwordFile) {
    if (env.FARMSLOT_GATEWAY_PROFILE) {
      return await resolveProfileUrl(explicitGateway, env.FARMSLOT_GATEWAY_PROFILE);
    }
    if (explicitGateway) {
      return explicitGateway;
    }
    throw new Error(
      'Password login requires FARMSLOT_GATEWAY or FARMSLOT_GATEWAY_PROFILE so credentials are never sent to a default localhost target.',
    );
  }
  return explicitGateway ?? 'ws://localhost:7777';
}

const PAIRING_CODE_PATTERN = /^[A-Za-z0-9_-]{32}$/u;

/**
 * Ensures password-mode sign-in inputs cannot silently authenticate through the unified sign-in
 * field's token (`fs_...`) or pairing-code (32-char base64url) branches.
 */
export function assertPasswordProofInput(secret) {
  if (typeof secret !== 'string' || !secret.trim()) {
    throw new Error('Password input cannot be empty.');
  }
  const trimmed = secret.trim();
  if (trimmed.startsWith('fs_')) {
    throw new Error(
      'Password mode refuses fs_ token credentials; supply a person password instead.',
    );
  }
  if (PAIRING_CODE_PATTERN.test(trimmed)) {
    throw new Error(
      'Password mode refuses pairing-code-shaped inputs; supply a person password instead.',
    );
  }
}

export function resolveLoginCredential(parsed, gatewayCredential, options = {}) {
  const readStdin = options.readStdin ?? (() => readFileSync(0, 'utf8'));
  const readFile = options.readFile ?? ((filePath) => readFileSync(resolve(filePath), 'utf8'));
  if (parsed.passwordStdin || parsed.passwordFile) {
    const raw = parsed.passwordStdin ? readStdin() : readFile(parsed.passwordFile);
    const secret = raw.replace(/\r?\n$/u, '');
    assertPasswordProofInput(secret);
    return { secret, mode: 'password' };
  }
  if (gatewayCredential?.token) {
    return { secret: gatewayCredential.token, mode: 'token' };
  }
  throw new Error(
    'login requires an explicit FARMSLOT_GATEWAY_PROFILE, --password-stdin, or --password-file <path>',
  );
}

function defaultUiUrl() {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const portFile = resolve(scriptDir, '../../../.env.ports');
  const port = existsSync(portFile)
    ? (readFileSync(portFile, 'utf8').match(/^VITE_PORT=(\d+)\s*$/m)?.[1] ?? '5174')
    : '5174';
  return `http://localhost:${port}`;
}

function die(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}

async function listTabs() {
  const res = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json`);
  if (!res.ok) die(`CDP not reachable on :${CDP_PORT} (status ${res.status})`, 2);
  return res.json();
}

function commandCenterUrl(target) {
  if (!target) die('missing target');
  if (/^https?:\/\//.test(target)) return target;
  const url = new URL(UI_URL);
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  url.hash = target.startsWith('#') ? target.slice(1) : target;
  return url.href;
}

function matchesNavigatedRoute(actualUrl, expectedUrl) {
  const actual = new URL(actualUrl);
  const expected = new URL(expectedUrl);
  if (actual.origin !== expected.origin || actual.pathname !== expected.pathname) return false;
  if (expected.hash.includes('?')) return actual.hash === expected.hash;
  return actual.hash === expected.hash || actual.hash.startsWith(`${expected.hash}?`);
}

async function findTab(hash) {
  const tabs = await listTabs();
  const pages = tabs.filter((t) => t.type === 'page');
  if (!hash || hash === '-') return pages[0];
  if (hash.startsWith('@')) return pages.find((tab) => tab.id === hash.slice(1)) ?? null;
  if (hash.startsWith('id:')) return pages.find((page) => page.id === hash.slice(3)) ?? null;
  const needle = hash.startsWith('#') ? hash : `#${hash}`;
  // Intentionally no fallback to pages[0] when a hash is specified: silently
  // retargeting to another tab lets validation scripts "pass" against an
  // unrelated page or mutate the wrong one. Caller handles null → die.
  return pages.find((t) => t.url?.includes(needle)) ?? null;
}

async function createTab(url) {
  const res = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
  });
  if (!res.ok) die(`failed to create CDP tab on :${CDP_PORT} (status ${res.status})`, 2);
  return res.json();
}

async function findReusableTab(url) {
  const target = new URL(url);
  const pages = (await listTabs()).filter((t) => t.type === 'page');
  const parseUrl = (value) => {
    try {
      return new URL(value);
    } catch {
      return null;
    }
  };
  const sameOrigin = pages.filter((tab) => parseUrl(tab.url)?.origin === target.origin);
  return (
    sameOrigin.find((tab) => {
      const current = parseUrl(tab.url);
      return current?.pathname === target.pathname && current.hash === target.hash;
    }) ??
    sameOrigin[0] ??
    null
  );
}

function connect(wsUrl, onEvent) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let id = 0;
    let opened = false;
    let closed = false;
    const rejectAllPending = (err) => {
      for (const { reject: rj } of pending.values()) rj(err);
      pending.clear();
    };
    ws.on('message', (buf) => {
      const msg = JSON.parse(buf);
      if (msg.id && pending.has(msg.id)) {
        const { resolve: r, reject: rj } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? rj(new Error(msg.error.message ?? 'cdp error')) : r(msg.result);
      } else if (msg.method && onEvent) {
        onEvent(msg);
      }
    });
    ws.on('error', (err) => {
      if (!opened) {
        reject(err);
      } else {
        rejectAllPending(err instanceof Error ? err : new Error(String(err)));
      }
    });
    ws.on('close', () => {
      closed = true;
      rejectAllPending(new Error('CDP WebSocket closed before response'));
    });
    ws.once('open', () => {
      opened = true;
      resolve({
        call(method, params = {}) {
          if (closed || ws.readyState !== WebSocket.OPEN) {
            return Promise.reject(new Error('CDP WebSocket is not connected'));
          }
          return new Promise((res, rej) => {
            const i = ++id;
            pending.set(i, { resolve: res, reject: rej });
            ws.send(JSON.stringify({ id: i, method, params }));
          });
        },
        close() {
          if (closed) return;
          closed = true;
          ws.close();
        },
      });
    });
  });
}

export async function withCdpConnection(connectFn, wsUrl, work, onEvent) {
  const connection = await connectFn(wsUrl, onEvent);
  try {
    return await work(connection);
  } finally {
    connection.close();
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForNavigatedRoute(call, url) {
  let lastSeen = '(no page context)';
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const result = await call('Runtime.evaluate', {
        expression: '({ href: window.location.href, readyState: document.readyState })',
        returnByValue: true,
      });
      const value = result.result?.value;
      if (value?.href) lastSeen = value.href;
      if (
        value?.href &&
        value.readyState === 'complete' &&
        matchesNavigatedRoute(value.href, url)
      ) {
        return value.href;
      }
    } catch (error) {
      // Expected while Chrome swaps execution contexts during navigation.
      lastSeen = error instanceof Error ? error.message : String(error);
    }
    await sleep(100);
  }
  die(`CDP navigation reached ${lastSeen} instead of ${url}`, 2);
}

async function navigateTab(target, forceNew = false) {
  const url = commandCenterUrl(target);
  let reused = false;
  let tab = forceNew ? null : await findReusableTab(url);
  if (tab) {
    reused = true;
  } else {
    tab = await createTab(url);
  }
  await withCdpConnection(connect, tab.webSocketDebuggerUrl, async ({ call }) => {
    await call('Page.enable');
    await call('Runtime.enable');
    await call('Page.navigate', { url });
    await waitForNavigatedRoute(call, url);
  });
  return { id: tab.id, url, reused };
}

/**
 * Make a tab the active, focused one and grant it clipboard access.
 *
 * A probe's `element.click()` carries no user activation, so a copy button's
 * `navigator.clipboard.writeText` rejects with "Document is not focused" in a
 * background tab and "Write permission denied" without the granted permission.
 * Both are browser gates on the automation, not app behaviour — the probe still
 * drives the real button and the real RPC.
 */
async function focusTab(hash) {
  const tab = await findTab(hash);
  if (!tab) die(`no CDP tab matching hash=${hash || '(any)'}`, 2);
  const visibility = await withCdpConnection(
    connect,
    tab.webSocketDebuggerUrl,
    async ({ call }) => {
      await call('Page.enable');
      await call('Page.bringToFront');
      const deadline = Date.now() + 5000;
      let state;
      do {
        state = await call('Runtime.evaluate', {
          expression: 'document.visibilityState',
          returnByValue: true,
        });
        if (state.result?.value === 'visible') break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      } while (Date.now() < deadline);
      return state;
    },
  );
  if (visibility.result?.value !== 'visible') die('The selected tab did not become visible', 2);
  const origin = new URL(tab.url).origin;
  // `about:blank` and similar yield the literal string "null", which would make
  // the permission grant a silent no-op.
  if (origin === 'null') die(`tab ${tab.url} has no origin to grant clipboard access to`, 2);
  const versionRes = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/version`);
  if (!versionRes.ok) die(`CDP not reachable on :${CDP_PORT}`, 2);
  const { webSocketDebuggerUrl } = await versionRes.json();
  await withCdpConnection(connect, webSocketDebuggerUrl, async (browser) => {
    await browser.call('Browser.grantPermissions', {
      origin,
      permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
    });
  });
  return {
    id: tab.id,
    url: tab.url,
    origin,
    clipboardGranted: true,
    visibility: visibility.result?.value,
  };
}

async function evalInTab(hash, expr) {
  const tab = await findTab(hash);
  if (!tab) die(`no CDP tab matching hash=${hash || '(any)'}`, 2);
  const r = await withCdpConnection(connect, tab.webSocketDebuggerUrl, async ({ call }) => {
    await call('Runtime.enable');
    // Always try the implicit-return expression form first so bare snippets
    // like `document.title` return their value. Fall back to the body form
    // only on a SyntaxError (statements, multi-line blocks, explicit `return`).
    // This avoids regex heuristics that false-positive on `;` or `return`
    // inside string literals — the parser is authoritative.
    const trimmed = expr.trim();
    const exprForm = `(async () => (${trimmed}))()`;
    const stmtForm = `(async () => { ${trimmed} })()`;
    let evaluated = await call('Runtime.evaluate', {
      expression: exprForm,
      awaitPromise: true,
      returnByValue: true,
    });
    // Chrome splits the diagnostic across fields: `text` is usually "Uncaught"
    // and `exception.description` carries the actual "SyntaxError: ..." line.
    // Match on either so the fallback fires for any parse failure.
    const exceptionText = [
      evaluated.exceptionDetails?.text ?? '',
      evaluated.exceptionDetails?.exception?.description ?? '',
    ].join(' ');
    if (evaluated.exceptionDetails && /SyntaxError/.test(exceptionText)) {
      evaluated = await call('Runtime.evaluate', {
        expression: stmtForm,
        awaitPromise: true,
        returnByValue: true,
      });
    }
    return evaluated;
  });
  if (r.exceptionDetails)
    die(
      `eval threw: ${r.exceptionDetails.text}\n${r.exceptionDetails.exception?.description ?? ''}`,
      2,
    );
  return r.result?.value;
}

async function keyInTab(hash, key) {
  const keyCode =
    { Enter: 13, Escape: 27, Tab: 9 }[key] ?? (/^[1-9]$/.test(key) ? key.charCodeAt(0) : undefined);
  if (keyCode === undefined) die('key supports 1-9, Enter, Escape or Tab');
  const tab = await findTab(hash);
  if (!tab) die(`no CDP tab matching hash=${hash}`, 2);
  const { call, close } = await connect(tab.webSocketDebuggerUrl);
  try {
    const code = /^[1-9]$/.test(key) ? `Digit${key}` : key;
    const event = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
    await call('Input.dispatchKeyEvent', { type: 'keyDown', ...event });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    return { key };
  } finally {
    close();
  }
}

/** A real document reload for proofs; wait for its load event before evaluating the new page. */
async function reloadTab(hash) {
  const tab = await findTab(hash);
  if (!tab) die(`no CDP tab matching hash=${hash}`, 2);
  let loaded = false;
  const navigation = [];
  let dialog;
  let failure;
  const { call, close } = await connect(tab.webSocketDebuggerUrl, (event) => {
    if (event.method === 'Page.loadEventFired') loaded = true;
    if (
      ['Page.frameStartedLoading', 'Page.frameStoppedLoading', 'Page.frameNavigated'].includes(
        event.method,
      )
    )
      navigation.push({
        method: event.method,
        frameId: event.params.frameId ?? event.params.frame?.id,
        url: event.params.frame?.url,
      });
    if (event.method === 'Network.requestWillBeSent' && event.params.type === 'Document')
      navigation.push({ method: event.method, url: event.params.request.url });
    if (event.method === 'Network.loadingFailed')
      navigation.push({ method: event.method, error: event.params.errorText });
    if (event.method === 'Page.javascriptDialogOpening') {
      dialog = { type: event.params.type, message: event.params.message };
      if (dialog.type !== 'beforeunload') {
        failure = new Error('Unexpected dialog during reload');
        return;
      }
      void call('Page.handleJavaScriptDialog', { accept: true }).catch((error) => {
        failure = error;
      });
    }
  });
  try {
    await call('Page.enable');
    await call('Network.enable');
    await call('Page.reload');
    const deadline = Date.now() + 15000;
    while (!loaded) {
      if (failure) throw failure;
      if (Date.now() > deadline)
        throw new Error('The requested page reload did not finish: ' + JSON.stringify(navigation));
      await sleep(50);
    }
    await waitForNavigatedRoute(call, tab.url);
    return { id: tab.id, url: tab.url, reloaded: true, ...(dialog ? { dialog } : {}) };
  } finally {
    close();
  }
}

async function viewportTab(hash, width, height) {
  if (![width, height].every((value) => Number.isSafeInteger(value) && value > 0))
    die('Use positive viewport dimensions');
  const tab = await findTab(hash);
  if (!tab) die(`no CDP tab matching hash=${hash}`, 2);
  const { call, close } = await connect(tab.webSocketDebuggerUrl);
  try {
    const { windowId } = await call('Browser.getWindowForTarget', { targetId: tab.id });
    await call('Browser.setContentsSize', { windowId, width, height });
    return { width, height };
  } finally {
    close();
  }
}

async function screenshotTab(hash, outputPath, options) {
  const { appearance, width, height } = options;
  if (appearance && !['dark', 'light'].includes(appearance)) die('Use dark or light appearance');
  if (
    (width !== undefined || height !== undefined) &&
    ![width, height].every((value) => Number.isSafeInteger(value) && value > 0)
  )
    die('Use positive --width and --height together');
  const tab = await findTab(hash);
  if (!tab) die(`no CDP tab matching hash=${hash || '(any)'}`, 2);
  const { call, close } = await connect(tab.webSocketDebuggerUrl);
  try {
    await call('Page.enable');
    if (width !== undefined)
      await call('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
    if (appearance)
      await call('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: appearance }],
      });
    // Emulation belongs to this CDP connection, so retain it through the capture.
    await call('Runtime.evaluate', {
      expression: 'document.fonts?.ready ?? Promise.resolve()',
      awaitPromise: true,
      returnByValue: true,
    });
    const presentation = await call('Runtime.evaluate', {
      expression:
        '({ width: innerWidth, height: innerHeight, appearance: matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark" })',
      returnByValue: true,
    });
    const result = await call('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      fromSurface: true,
    });
    writeFileSync(outputPath, Buffer.from(result.data, 'base64'));
    return { path: outputPath, ...presentation.result?.value };
  } finally {
    close();
  }
}

async function clickInTab(
  hash,
  selector,
  dialogChoice,
  expectedDialog,
  observationSource,
  allowDisabled = false,
) {
  const tab = await findTab(hash);
  if (!tab) die(`no CDP tab matching hash=${hash}`, 2);
  let dialog, dialogResult, dialogError;
  const { call, close } = await connect(tab.webSocketDebuggerUrl, (event) => {
    if (event.method !== 'Page.javascriptDialogOpening' || !dialogChoice) return;
    dialog = event.params.message;
    const matches = event.params.type === 'confirm' && dialog === expectedDialog;
    dialogResult = call('Page.handleJavaScriptDialog', {
      accept: matches && dialogChoice === 'accept',
    }).catch((error) => {
      dialogError = error;
    });
    if (!matches) dialogError = new Error('Confirmation dialog did not match the expected message');
  });
  try {
    if (dialogChoice) await call('Page.enable');
    await call('Page.bringToFront');
    const clickDeadline = Date.now() + 5000;
    let result;
    do {
      result = await call('Runtime.evaluate', {
        expression: `(() => {
        const parts = ${JSON.stringify(selector)}.split('>>>').map(part=>part.trim());
        function find(root, part) {
          const element = root.querySelector(part);
          if (element) return element;
          for (const child of root.querySelectorAll('*')) {
            if (child.shadowRoot) { const found=find(child.shadowRoot,part); if(found)return found; }
          }
        }
        let root=document, element;
        for (const [index,part] of parts.entries()) {
          element=parts.length===1 ? find(root,part) : root?.querySelector(part);
          if (index < parts.length-1) root=element?.shadowRoot;
        }
        if(!element) throw Error('Click target unavailable: missing');
        if(element.disabled && !${JSON.stringify(allowDisabled)}) throw Error('Click target unavailable: disabled');
        element.scrollIntoView({block:'center'});
        if(!element.getClientRects().length) throw Error('Click target unavailable: hidden');
        const rect=element.getBoundingClientRect();
        const x=rect.x+rect.width/2,y=rect.y+rect.height/2;
        if(${JSON.stringify(allowDisabled)}) {
          let hit=document.elementFromPoint(x,y);
          while(hit?.shadowRoot) {
            const nested=hit.shadowRoot.elementFromPoint(x,y);
            if(!nested || nested===hit) break;
            hit=nested;
          }
          if(hit!==element && !element.contains(hit)) throw Error('Click target unavailable: covered or clipped');
        }
        return {x,y};
      })()`,
        returnByValue: true,
      });
      if (!result.exceptionDetails) break;
      const message =
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
      if (!message.includes('Click target unavailable') || Date.now() >= clickDeadline)
        throw new Error(message);
      await new Promise((resolve) => setTimeout(resolve, 25));
    } while (Date.now() < clickDeadline);
    if (result.exceptionDetails) throw new Error('Click target unavailable before deadline');
    const clickedAt = Date.now();
    for (const type of ['mousePressed', 'mouseReleased'])
      await call('Input.dispatchMouseEvent', {
        type,
        ...result.result.value,
        button: 'left',
        clickCount: 1,
      });
    if (dialogChoice) {
      await dialogResult;
      if (dialogError) throw dialogError;
      if (dialog === undefined) throw new Error('Expected confirmation dialog did not open');
    }
    if (observationSource !== undefined) {
      const observed = await call('Runtime.evaluate', {
        expression: `(async () => { ${observationSource}\n })()`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (observed.exceptionDetails)
        throw new Error(
          observed.exceptionDetails.exception?.description ?? observed.exceptionDetails.text,
        );
      return { clicked: selector, clickedAt, observation: observed.result.value };
    }
    return { clicked: selector, ...(allowDisabled ? { disabledTargetAllowed: true } : {}) };
  } finally {
    close();
  }
}

async function inputInTab(hash, selector, value, select) {
  const tab = await findTab(hash);
  if (!tab) die(`no CDP tab matching hash=${hash}`, 2);
  const { call, close } = await connect(tab.webSocketDebuggerUrl);
  const resolveControl = `let root=document, control;
    for (const part of ${JSON.stringify(selector)}.split('>>>')) {
      control=root?.querySelector(part.trim()); root=control?.shadowRoot;
    }
    if (!control || control.disabled || !control.getClientRects().length) throw new Error('Input control is missing, hidden, or disabled');`;
  const evaluate = async (body) => {
    const result = await call('Runtime.evaluate', {
      expression: `(()=>{${resolveControl}${body}})()`,
      returnByValue: true,
    });
    if (result.exceptionDetails)
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
      );
    return result.result?.value;
  };
  try {
    const choiceKind = select
      ? await evaluate(
          `return control.localName==='choice-picker' ? 'dropdown' : control.matches('.choice-grid[data-value]') ? 'chips' : null;`,
        )
      : null;
    if (choiceKind) {
      if (choiceKind === 'dropdown') {
        const expanded = await evaluate(
          `return control.shadowRoot.querySelector('.trigger').getAttribute('aria-expanded')==='true';`,
        );
        if (!expanded) await clickInTab(hash, `${selector} >>> .trigger`);
        await inputInTab(hash, `${selector} >>> input`, '', false);
      }
      const escaped = await evaluate(`return CSS.escape(${JSON.stringify(value)});`);
      await clickInTab(
        hash,
        `${selector}${choiceKind === 'chips' ? ' ' : ' >>> '}[data-choice-value="${escaped}"]`,
      );
      if (
        !(await evaluate(
          `return (control.dataset.value ?? control.value)===${JSON.stringify(value)};`,
        ))
      )
        throw new Error('Browser choice did not produce the requested value');
      return { selected: true };
    }
    await call('Page.bringToFront');
    const target = await evaluate(`
      control.scrollIntoView({block:'center'});
      // A new select action must not append to the previous keyboard-search prefix.
      if (${select}) control.blur();
      control.focus();
      if (${select}) {
        if (!(control instanceof HTMLSelectElement) || control.multiple) throw new Error('Expected a single native select');
        const index=Array.from(control.options).findIndex(option=>option.value===${JSON.stringify(value)} && !option.disabled);
        if(index<0) throw new Error('Requested option unavailable');
        return control.options[index].label;
      }
      if (!(control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement) || control.readOnly) throw new Error('Expected an editable text control');
      return -1;`);
    if (select) {
      // Native selects implement incremental keyboard search through character events.
      for (const character of target) {
        await call('Input.dispatchKeyEvent', {
          type: 'char',
          text: character,
          unmodifiedText: character,
        });
      }
    } else {
      await call('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        commands: ['selectAll'],
      });
      await call('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
      });
      await call('Input.insertText', { text: value });
    }
    await sleep(100);
    const matches = await evaluate(`return control.value===${JSON.stringify(value)};`);
    if (!matches) throw new Error('Browser input did not produce the requested value');
    return select ? { selected: true } : { filled: true };
  } finally {
    close();
  }
}

export function resolveDefaultWsPath(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return rawUrl;
  const trimmed = rawUrl.trim();
  // Only append the default /ws path when the configured URL omitted the path completely
  // (e.g. `ws://127.0.0.1:7801`). An explicit `/` (e.g. `wss://proxy.example/`) is preserved
  // verbatim so reverse proxies routing `/` and `/ws` to different gateways stay distinct.
  if (/^wss?:\/\/[^/?#]+(?=[?#]|$)/iu.test(trimmed)) {
    const parsed = new URL(trimmed);
    parsed.pathname = '/ws';
    return parsed.toString();
  }
  return trimmed;
}

function normalizeWsUrlForComparison(value) {
  const parsed = new URL(value);
  const port = parsed.port || (parsed.protocol === 'wss:' ? '443' : '80');
  return `${parsed.protocol}//${parsed.hostname}:${port}${parsed.pathname}${parsed.search}`;
}

function isTransientNavigationError(message) {
  return /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed|Target closed|Session closed|WebSocket|not connected/iu.test(
    message,
  );
}

/** Poll from the Node CDP driver across reload/navigation context destruction. */
export async function waitAcrossNavigation(probe, options = {}) {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const intervalMs = options.intervalMs ?? 100;
  const now = options.now ?? (() => Date.now());
  const sleepFn = options.sleep ?? sleep;
  const deadline = now() + timeoutMs;
  let lastError;
  for (;;) {
    try {
      const result = await probe();
      if (result !== undefined && result !== null && result !== false) return result;
      lastError = undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isTransientNavigationError(message)) throw error;
      lastError = error;
    }
    if (now() >= deadline) {
      if (lastError) throw lastError;
      return null;
    }
    await sleepFn(intervalMs);
  }
}

export function assertTabGatewayUrlMatches(actualGatewayUrl, expectedGatewayUrl) {
  if (!actualGatewayUrl) {
    throw new Error(`pinned tab gateway URL (unset) does not match ${expectedGatewayUrl}`);
  }
  let normalizedActual;
  let normalizedExpected;
  try {
    normalizedActual = normalizeWsUrlForComparison(actualGatewayUrl);
    normalizedExpected = normalizeWsUrlForComparison(expectedGatewayUrl);
  } catch {
    throw new Error(
      `pinned tab gateway URL (${actualGatewayUrl}) does not match ${expectedGatewayUrl}`,
    );
  }
  if (normalizedActual !== normalizedExpected) {
    throw new Error(
      `pinned tab gateway URL (${actualGatewayUrl}) does not match ${expectedGatewayUrl}`,
    );
  }
}

function isLoopbackHost(hostname) {
  const normalized = hostname.replace(/^\[|\]$/gu, '').toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1' ||
    normalized === '::ffff:7f00:1'
  );
}

export function assertCommandCenterOriginMatches(
  tabUrl,
  expectedUiUrl,
  expectedGatewayUrl,
  options = {},
) {
  if (!tabUrl || typeof tabUrl !== 'string') {
    throw new Error('Pinned tab has no verifiable origin URL.');
  }
  let actual;
  try {
    actual = new URL(tabUrl);
  } catch {
    throw new Error(`Pinned tab URL (${tabUrl}) is not a valid Command Center origin.`);
  }
  if (actual.protocol !== 'http:' && actual.protocol !== 'https:') {
    throw new Error(
      `Pinned tab origin (${actual.origin}) is not an allowed Command Center origin.`,
    );
  }
  if (
    options.requireSecureOrigin === true &&
    actual.protocol !== 'https:' &&
    !isLoopbackHost(actual.hostname)
  ) {
    throw new Error(
      `Refusing to type a password into insecure non-loopback origin (${actual.origin}). Use HTTPS or a loopback Command Center URL.`,
    );
  }
  const allowedOrigins = new Set();
  if (expectedUiUrl) {
    try {
      allowedOrigins.add(new URL(expectedUiUrl).origin);
    } catch {
      /* ignore malformed UI URL */
    }
  }
  if (expectedGatewayUrl) {
    try {
      const gw = new URL(expectedGatewayUrl);
      const httpProtocol =
        gw.protocol === 'wss:' ? 'https:' : gw.protocol === 'ws:' ? 'http:' : null;
      if (httpProtocol) allowedOrigins.add(`${httpProtocol}//${gw.host}`);
    } catch {
      /* ignore malformed gateway URL */
    }
  }
  if (options.expectedDesktopOrigin) {
    let desktopOrigin;
    try {
      desktopOrigin = new URL(options.expectedDesktopOrigin);
    } catch {
      throw new Error(
        `Configured FARMSLOT_DESKTOP_ORIGIN (${options.expectedDesktopOrigin}) is not a valid URL.`,
      );
    }
    if (desktopOrigin.protocol !== 'http:' && desktopOrigin.protocol !== 'https:') {
      throw new Error(
        `Configured FARMSLOT_DESKTOP_ORIGIN (${options.expectedDesktopOrigin}) must use http: or https:.`,
      );
    }
    allowedOrigins.add(desktopOrigin.origin);
  }
  if (!allowedOrigins.has(actual.origin)) {
    const allowedList = [...allowedOrigins].join(', ') || 'none';
    const desktopHint = !options.expectedDesktopOrigin
      ? ' For Farmslot Desktop, set FARMSLOT_DESKTOP_ORIGIN to the trusted desktop UI origin.'
      : '';
    throw new Error(
      `Pinned tab origin (${actual.origin}) does not match expected Command Center origin (${allowedList}).${desktopHint}`,
    );
  }
}

export function assertPostOnboardingSignInState(postOnboarding, mode) {
  if (!postOnboarding) {
    throw new Error('Timed out waiting for reloaded Command Center sign-in form after onboarding');
  }
  if (postOnboarding.status !== 'needs_auth') {
    throw new Error(
      `Onboarding reloaded directly into '${postOnboarding.status}' without prompting for ${mode} sign-in; refusing to report authentication without submitting credentials.`,
    );
  }
}

export function assertPasswordSignInCompleted(beforeSessionId, afterState, expectedGatewayUrl) {
  if (!afterState || afterState.authenticated !== true) {
    throw new Error('Password sign-in did not reach an authenticated connection.');
  }
  if (expectedGatewayUrl) {
    assertTabGatewayUrlMatches(afterState.gatewayUrl, expectedGatewayUrl);
  }
  if (typeof afterState.sessionId !== 'string' || !afterState.sessionId) {
    throw new Error('Password sign-in did not produce an active device session.');
  }
  if (beforeSessionId && afterState.sessionId === beforeSessionId) {
    throw new Error(
      `Password sign-in did not create a new device session (still ${beforeSessionId}).`,
    );
  }
}

const VERIFIED_DOC_TOKEN_PROP = '__farmslotCdpVerifiedDocToken';

const READ_DOCUMENT_IDENTITY_SNIPPET = `
  const inputUrl = document.querySelector('#gateway-url')?.value?.trim();
  let desktopUrl = '';
  if (window.farmslotDesktop?.loadConnection) {
    const connection = await window.farmslotDesktop.loadConnection();
    if (connection?.url) desktopUrl = connection.url;
  }
  const app = document.querySelector('farm-app');
  const appUrl = typeof app?.gatewayUrl === 'string' ? app.gatewayUrl.trim() : '';
  const storedUrl = localStorage.getItem('farmslot.gateway.url') ?? '';
  const gatewayUrl = inputUrl || desktopUrl || appUrl || storedUrl;
`;

/**
 * Verifies the pinned tab's frame origin and gateway URL, stamps a per-session document token,
 * monitors navigation/context-destruction events, and runs credential entry + submit inside ONE
 * CDP WebSocket session. Any navigation, execution-context swap, origin change, or gateway-URL
 * mutation aborts before typing or submitting.
 */
export async function runInVerifiedDocumentSession(connectFn, tab, expected, work) {
  if (!tab?.url || !tab?.webSocketDebuggerUrl) {
    throw new Error('Pinned CDP tab is no longer available.');
  }
  assertCommandCenterOriginMatches(tab.url, expected.uiUrl, expected.gatewayUrl, {
    expectedDesktopOrigin: expected.desktopOrigin,
    requireSecureOrigin: expected.requireSecureOrigin === true,
  });

  let mainFrameId = null;
  let capturedContextId = null;
  let invalidatedReason = null;
  const invalidate = (reason) => {
    if (!invalidatedReason) invalidatedReason = reason;
  };
  const onEvent = (event) => {
    if (!event || typeof event.method !== 'string') return;
    if (event.method === 'Page.frameNavigated') {
      const frame = event.params?.frame;
      if (!frame?.parentId || (mainFrameId && frame.id === mainFrameId)) {
        invalidate('Pinned tab navigated away from the verified document.');
      }
    } else if (event.method === 'Runtime.executionContextsCleared') {
      invalidate('Pinned tab execution context was cleared before credential submission.');
    } else if (event.method === 'Runtime.executionContextDestroyed') {
      if (capturedContextId !== null && event.params?.executionContextId === capturedContextId) {
        invalidate('Pinned tab execution context was destroyed before credential submission.');
      }
    } else if (event.method === 'Runtime.executionContextCreated') {
      const ctx = event.params?.context;
      if (ctx?.auxData?.isDefault && (!mainFrameId || ctx.auxData.frameId === mainFrameId)) {
        if (capturedContextId === null) {
          capturedContextId = ctx.id;
        } else if (ctx.id !== capturedContextId) {
          invalidate(
            'Pinned tab replaced its main execution context before credential submission.',
          );
        }
      }
    }
  };

  return await withCdpConnection(
    connectFn,
    tab.webSocketDebuggerUrl,
    async ({ call }) => {
      await call('Page.enable');
      await call('Runtime.enable');
      const frameTree = await call('Page.getFrameTree');
      mainFrameId = frameTree?.frameTree?.frame?.id ?? null;
      const liveFrameUrl = frameTree?.frameTree?.frame?.url ?? tab.url;
      assertCommandCenterOriginMatches(liveFrameUrl, expected.uiUrl, expected.gatewayUrl, {
        expectedDesktopOrigin: expected.desktopOrigin,
        requireSecureOrigin: expected.requireSecureOrigin === true,
      });
      const verifiedOrigin = new URL(liveFrameUrl).origin;
      const docToken = randomBytes(16).toString('hex');

      const evalInSession = async (body) => {
        if (invalidatedReason) throw new Error(invalidatedReason);
        const result = await call('Runtime.evaluate', {
          expression: `(async () => { ${body} })()`,
          awaitPromise: true,
          returnByValue: true,
        });
        if (invalidatedReason) throw new Error(invalidatedReason);
        if (result.exceptionDetails) {
          throw new Error(
            result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
          );
        }
        return result.result?.value;
      };

      const info = await evalInSession(`
        ${READ_DOCUMENT_IDENTITY_SNIPPET}
        Object.defineProperty(globalThis, ${JSON.stringify(VERIFIED_DOC_TOKEN_PROP)}, {
          value: ${JSON.stringify(docToken)},
          configurable: true,
          writable: true,
          enumerable: false,
        });
        return {
          pageOrigin: location.origin,
          isSecureContext: window.isSecureContext !== false,
          isDesktop: Boolean(window.farmslotDesktop),
          hasFarmApp: Boolean(app),
          hasConnectionForm: Boolean(document.querySelector('#connection-form')),
          sessionId: typeof app?.personSessionId === 'string' ? app.personSessionId : null,
          gatewayUrl,
        };
      `);

      if (!info || info.pageOrigin !== verifiedOrigin) {
        throw new Error(
          `Pinned tab page origin (${info?.pageOrigin ?? 'unknown'}) changed from target origin (${verifiedOrigin}).`,
        );
      }
      if (expected.requireSecureOrigin === true && info.isSecureContext === false) {
        throw new Error(
          `Refusing to type a password into insecure browser context (${verifiedOrigin}).`,
        );
      }
      if (expected.expectedForm === 'desktop') {
        if (!info.hasConnectionForm || !info.isDesktop) {
          throw new Error('Pinned tab is not the Farmslot Desktop connection settings view.');
        }
      } else if (!info.hasFarmApp) {
        throw new Error('Pinned tab does not host the Command Center <farm-app> root.');
      }
      assertTabGatewayUrlMatches(info.gatewayUrl, expected.gatewayUrl);

      const assertDocumentUnchanged = async () => {
        if (invalidatedReason) throw new Error(invalidatedReason);
        const state = await evalInSession(`
          ${READ_DOCUMENT_IDENTITY_SNIPPET}
          return {
            tokenMatches: globalThis[${JSON.stringify(VERIFIED_DOC_TOKEN_PROP)}] === ${JSON.stringify(docToken)},
            pageOrigin: location.origin,
            gatewayUrl,
          };
        `);
        if (!state || state.tokenMatches !== true || state.pageOrigin !== verifiedOrigin) {
          throw new Error('Pinned tab document or origin changed before credential submission.');
        }
        assertTabGatewayUrlMatches(state.gatewayUrl, expected.gatewayUrl);
      };

      const clickControl = async (selector) => {
        await assertDocumentUnchanged();
        await call('Page.bringToFront');
        const coords = await evalInSession(`
          const parts = ${JSON.stringify(selector)}.split('>>>').map(part => part.trim());
          function find(root, part) {
            const element = root.querySelector(part);
            if (element) return element;
            for (const child of root.querySelectorAll('*')) {
              if (child.shadowRoot) {
                const found = find(child.shadowRoot, part);
                if (found) return found;
              }
            }
          }
          let root = document, element;
          for (const [index, part] of parts.entries()) {
            element = parts.length === 1 ? find(root, part) : root?.querySelector(part);
            if (index < parts.length - 1) root = element?.shadowRoot;
          }
          if (!element) throw new Error('Click target unavailable: missing');
          if (element.disabled) throw new Error('Click target unavailable: disabled');
          element.scrollIntoView({ block: 'center' });
          if (!element.getClientRects().length) throw new Error('Click target unavailable: hidden');
          const rect = element.getBoundingClientRect();
          return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        `);
        await assertDocumentUnchanged();
        for (const type of ['mousePressed', 'mouseReleased']) {
          await call('Input.dispatchMouseEvent', {
            type,
            ...coords,
            button: 'left',
            clickCount: 1,
          });
        }
        return { clicked: selector };
      };

      const fillControl = async (selector, value, select = false) => {
        await assertDocumentUnchanged();
        await call('Page.bringToFront');
        const resolveControl = `
          let root = document, control;
          for (const part of ${JSON.stringify(selector)}.split('>>>')) {
            control = root?.querySelector(part.trim());
            root = control?.shadowRoot;
          }
          if (!control || control.disabled || !control.getClientRects().length) {
            throw new Error('Input control is missing, hidden, or disabled');
          }
        `;
        const target = await evalInSession(`
          ${resolveControl}
          control.scrollIntoView({ block: 'center' });
          if (${select}) control.blur();
          control.focus();
          if (${select}) {
            if (!(control instanceof HTMLSelectElement) || control.multiple) {
              throw new Error('Expected a single native select');
            }
            const index = Array.from(control.options).findIndex(
              (option) => option.value === ${JSON.stringify(value)} && !option.disabled,
            );
            if (index < 0) throw new Error('Requested option unavailable');
            return control.options[index].label;
          }
          if (
            !(control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement) ||
            control.readOnly
          ) {
            throw new Error('Expected an editable text control');
          }
          return -1;
        `);
        await assertDocumentUnchanged();
        if (select) {
          for (const character of target) {
            await call('Input.dispatchKeyEvent', {
              type: 'char',
              text: character,
              unmodifiedText: character,
            });
          }
        } else {
          await call('Input.dispatchKeyEvent', {
            type: 'rawKeyDown',
            key: 'a',
            code: 'KeyA',
            windowsVirtualKeyCode: 65,
            commands: ['selectAll'],
          });
          await call('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: 'a',
            code: 'KeyA',
            windowsVirtualKeyCode: 65,
          });
          // Revalidate the document and verify the target input still owns focus right before
          // typing, so navigation or context destruction during selectAll never receives a secret.
          await assertDocumentUnchanged();
          const stillFocused = await evalInSession(`
            ${resolveControl}
            if (
              !(control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement) ||
              control.readOnly
            ) {
              throw new Error('Expected an editable text control');
            }
            let active = document.activeElement;
            while (active?.shadowRoot?.activeElement) {
              active = active.shadowRoot.activeElement;
            }
            return active === control;
          `);
          if (!stillFocused) {
            throw new Error('Input control lost focus before credential entry; refusing to type.');
          }
          if (invalidatedReason) {
            throw new Error(
              `Pinned tab document became invalid before credential entry (${invalidatedReason}).`,
            );
          }
          await call('Input.insertText', { text: value });
        }
        await sleep(100);
        const matches = await evalInSession(`
          ${resolveControl}
          return control.value === ${JSON.stringify(value)};
        `);
        if (!matches) throw new Error('Browser input did not produce the requested value');
        return select ? { selected: true } : { filled: true };
      };

      try {
        return await work({
          info,
          assertDocumentUnchanged,
          evaluate: async (body) => {
            await assertDocumentUnchanged();
            return await evalInSession(body);
          },
          fillControl,
          clickControl,
        });
      } finally {
        if (!invalidatedReason) {
          await call('Runtime.evaluate', {
            expression: `delete globalThis[${JSON.stringify(VERIFIED_DOC_TOKEN_PROP)}]`,
            returnByValue: true,
          }).catch(() => {});
        }
      }
    },
    onEvent,
  );
}

async function verifyAndSubmitInTab(
  tabTarget,
  expectedGatewayUrl,
  expectedForm,
  work,
  options = {},
) {
  const tab = await findTab(tabTarget);
  if (!tab?.url) {
    throw new Error(`Pinned CDP tab ${tabTarget} is no longer available.`);
  }
  return await runInVerifiedDocumentSession(
    connect,
    tab,
    {
      uiUrl: UI_URL,
      gatewayUrl: expectedGatewayUrl,
      desktopOrigin: process.env.FARMSLOT_DESKTOP_ORIGIN,
      expectedForm,
      requireSecureOrigin: options.requireSecureOrigin === true,
    },
    work,
  );
}

async function submitUnifiedSignInFormInSession(session, secret, username) {
  if (username) {
    const hasUsernameField = await session.evaluate(
      `return Boolean(document.querySelector('.auth-username'));`,
    );
    if (!hasUsernameField) {
      const hasSwitchUser = await session.evaluate(
        `return Boolean(document.querySelector('.auth-switch-user'));`,
      );
      if (hasSwitchUser) await session.clickControl('.auth-switch-user');
    }
    await session.fillControl('.auth-username', username);
  }
  await session.fillControl('.auth-secret', secret);
  await session.clickControl('.auth-card button[type=submit]');
}

async function loginInTab(hash, username, credential) {
  const secret = credential?.secret ?? GATEWAY_CREDENTIAL?.token;
  const mode = credential?.mode ?? (GATEWAY_CREDENTIAL?.token ? 'token' : 'password');
  if (!secret)
    die(
      'login requires an explicit FARMSLOT_GATEWAY_PROFILE, --password-stdin, or --password-file <path>',
      2,
    );
  // Pin the original CDP target ID before any navigation/reload so sign-in can never retarget
  // to another open Command Center tab sharing the same #doctor hash.
  const initialTab = await findTab(hash);
  if (!initialTab) die(`no tab matching "${hash}" on :${CDP_PORT}`, 2);
  const requireSecureOrigin = mode === 'password';
  assertCommandCenterOriginMatches(initialTab.url, UI_URL, GATEWAY_URL, {
    expectedDesktopOrigin: process.env.FARMSLOT_DESKTOP_ORIGIN,
    requireSecureOrigin,
  });
  const tabTarget = `@${initialTab.id}`;
  const formInfo = await evalInTab(
    tabTarget,
    `const deadline=Date.now()+5000;
     while(!document.querySelector('.auth-card,#connection-form,.onboarding-connect') && Date.now()<deadline)
       await new Promise(resolve=>setTimeout(resolve,50));
     const form = document.querySelector('.onboarding-connect')
       ? 'onboarding'
       : document.querySelector('#connection-form')
         ? 'desktop'
         : 'browser';
     return { form, isDesktop: Boolean(window.farmslotDesktop) };`,
  );
  const form = formInfo?.form ?? 'browser';
  let beforeSessionId = null;
  if (form === 'onboarding') {
    // Enter only the gateway URL during onboarding so no credential ever appears in a URL
    // fragment; then stay pinned to the same CDP target across reload, verify its origin + gateway URL
    // and submit inside a single bound CDP session.
    await inputInTab(tabTarget, '.onboarding-connect input', GATEWAY_URL);
    await clickInTab(tabTarget, '.onboarding-connect button[type=submit]');
    const postOnboarding = await waitAcrossNavigation(async () => {
      const state = await evalInTab(
        tabTarget,
        `if (document.querySelector('.onboarding-connect')) return null;
         if (document.querySelector('farm-app')?.connection === 'connected') return { status: 'connected' };
         if (document.querySelector('.auth-secret')) return { status: 'needs_auth' };
         return null;`,
      );
      return state ?? false;
    });
    assertPostOnboardingSignInState(postOnboarding, mode);
    await verifyAndSubmitInTab(
      tabTarget,
      GATEWAY_URL,
      'browser',
      async (session) => {
        beforeSessionId = session.info.sessionId;
        await submitUnifiedSignInFormInSession(session, secret, username);
      },
      { requireSecureOrigin },
    );
  } else if (form === 'desktop') {
    if (mode === 'password') {
      await verifyAndSubmitInTab(
        tabTarget,
        GATEWAY_URL,
        'desktop',
        async (session) => {
          await session.fillControl('#auth-mode', 'none', true);
          await session.clickControl('#connection-form button[type=submit]');
        },
        { requireSecureOrigin },
      );
      const desktopSignInReady = await waitAcrossNavigation(async () => {
        const ready = await evalInTab(
          tabTarget,
          `if (document.querySelector('#connection-form')) return false;
           return Boolean(document.querySelector('.auth-secret'));`,
        );
        return ready ? true : false;
      });
      if (!desktopSignInReady) {
        die('Timed out waiting for Command Center sign-in form after desktop handoff', 2);
      }
      await verifyAndSubmitInTab(
        tabTarget,
        GATEWAY_URL,
        'browser',
        async (session) => {
          beforeSessionId = session.info.sessionId;
          await submitUnifiedSignInFormInSession(session, secret, username);
        },
        { requireSecureOrigin },
      );
    } else {
      await verifyAndSubmitInTab(tabTarget, GATEWAY_URL, 'desktop', async (session) => {
        await session.fillControl('#auth-mode', 'token', true);
        await session.fillControl('#secret', secret);
        await session.clickControl('#connection-form button[type=submit]');
      });
    }
  } else {
    await verifyAndSubmitInTab(
      tabTarget,
      GATEWAY_URL,
      'browser',
      async (session) => {
        beforeSessionId = session.info.sessionId;
        await submitUnifiedSignInFormInSession(session, secret, username);
      },
      { requireSecureOrigin },
    );
  }
  const afterState = await waitAcrossNavigation(
    () =>
      evalInTab(
        tabTarget,
        `${READ_DOCUMENT_IDENTITY_SNIPPET}
         if (app?.connection !== 'connected') return false;
         const sessionId = typeof app?.personSessionId === 'string' ? app.personSessionId : null;
         if (${JSON.stringify(mode === 'password')} && (!sessionId || sessionId === ${JSON.stringify(beforeSessionId)})) {
           return false;
         }
         return { authenticated: true, sessionId, gatewayUrl };`,
      ),
    { timeoutMs: 5000 },
  );
  if (afterState?.authenticated) {
    assertTabGatewayUrlMatches(afterState.gatewayUrl, GATEWAY_URL);
  }
  if (mode === 'password') {
    assertPasswordSignInCompleted(beforeSessionId, afterState, GATEWAY_URL);
    return { authenticated: true, sessionId: afterState.sessionId };
  }
  return { authenticated: Boolean(afterState?.authenticated) };
}

async function gatewayRpc(method, paramsJson, observed = false) {
  const params = paramsJson ? JSON.parse(paramsJson) : {};
  const ws = new WebSocket(GATEWAY_URL);
  return new Promise((resolve, reject) => {
    // Long-running methods (slot.prepare) need more than the default; override
    // per call with FARMSLOT_RPC_TIMEOUT_MS. Only positive integers count —
    // anything else falls back to the default instead of a broken timer.
    const rawTimeout = Number(process.env.FARMSLOT_RPC_TIMEOUT_MS);
    const rpcTimeoutMs = Number.isInteger(rawTimeout) && rawTimeout > 0 ? rawTimeout : 5000;
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`gateway RPC timeout after ${rpcTimeoutMs}ms`));
    }, rpcTimeoutMs);
    let authed = false;
    ws.once('open', () =>
      ws.send(
        JSON.stringify({
          type: 'req',
          id: 'auth-1',
          method: 'auth.connect',
          params: {
            clientKind: 'ui',
            clientName: 'farmslot-cdp-script',
            ...(GATEWAY_CREDENTIAL?.token ? { token: GATEWAY_CREDENTIAL.token } : {}),
            ...(GATEWAY_CREDENTIAL?.password ? { password: GATEWAY_CREDENTIAL.password } : {}),
          },
        }),
      ),
    );
    ws.on('message', (buf) => {
      const msg = JSON.parse(buf);
      if (msg.id === 'auth-1') {
        if (!msg.ok) {
          clearTimeout(timer);
          ws.close();
          reject(new Error(JSON.stringify(msg)));
          return;
        }
        authed = true;
        ws.send(
          JSON.stringify({
            type: 'req',
            id: '1',
            method,
            params,
            ...(observed ? { resourceRead: { version: 1 } } : {}),
          }),
        );
        return;
      }
      if (authed && msg.id === '1') {
        clearTimeout(timer);
        ws.close();
        msg.ok ? resolve(msg.payload ?? msg.result) : reject(new Error(JSON.stringify(msg)));
      }
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [, , cmd, ...rest] = process.argv;
  try {
    let loginArgs = null;
    if (cmd === 'login') {
      try {
        loginArgs = parseLoginArgs(rest);
      } catch (err) {
        die(err.message, 1);
      }
    }
    if (cmd === 'login' && (loginArgs.passwordStdin || loginArgs.passwordFile)) {
      GATEWAY_URL = resolveDefaultWsPath(await resolveLoginGatewayUrl(loginArgs));
      GATEWAY_CREDENTIAL = null;
    } else if (cmd === 'login') {
      const resolvedTarget = await resolveTokenLoginGatewayTarget(loginArgs);
      GATEWAY_URL = resolveDefaultWsPath(resolvedTarget.url);
      GATEWAY_CREDENTIAL = resolvedTarget.credential;
    } else if (cmd === 'gateway') {
      const gatewayTarget = await automationGatewayTarget();
      GATEWAY_URL = resolveDefaultWsPath(
        gatewayTarget?.url ?? process.env.FARMSLOT_GATEWAY ?? 'ws://localhost:7777/ws',
      );
      GATEWAY_CREDENTIAL = gatewayTarget?.credential ?? null;
    } else {
      GATEWAY_URL = resolveDefaultWsPath(process.env.FARMSLOT_GATEWAY ?? 'ws://localhost:7777/ws');
      GATEWAY_CREDENTIAL = null;
    }

    if (cmd === 'tabs') {
      console.log(JSON.stringify(await listTabs(), null, 2));
    } else if (cmd === 'goto') {
      const [target, flag] = rest;
      if (!target) die('usage: cdp.mjs goto <hash|url> [--new]');
      const result = await navigateTab(target, flag === '--new');
      console.log(JSON.stringify(result, null, 2));
    } else if (cmd === 'eval') {
      const [hash, flag, ...tail] = rest;
      if (!hash) die('usage: cdp.mjs eval <hash|-|<route#hash>> <expr | --file path> [--out file]');
      let expr;
      let outPath;
      const outAt = tail.indexOf('--out');
      if (outAt !== -1) {
        outPath = tail[outAt + 1];
        if (!outPath) die('--out needs a file path');
        tail.splice(outAt, 2);
      }
      if (flag === '--file') expr = readFileSync(tail[0], 'utf8');
      else expr = [flag, ...tail].join(' ');
      if (!expr) die('missing expression');
      const value = await evalInTab(hash, expr);
      const rendered = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
      console.log(rendered);
      // `--out` persists a probe result as committed evidence alongside the
      // scenario reports, so a browser-only proof does not live in scrollback.
      if (outPath) {
        writeFileSync(outPath, `${rendered}\n`);
        console.error(`[cdp] wrote ${outPath}`);
      }
    } else if (cmd === 'close') {
      const [hash] = rest;
      if (!hash || hash === '-') die('usage: cdp.mjs close <hash>');
      const tab = await findTab(hash);
      if (!tab) die(`no CDP tab matching hash=${hash}`, 2);
      const response = await fetch(
        `http://${CDP_HOST}:${CDP_PORT}/json/close/${encodeURIComponent(tab.id)}`,
      );
      if (!response.ok) die(`CDP could not close tab (status ${response.status})`, 2);
      console.log(JSON.stringify({ closed: tab.id }));
    } else if (cmd === 'focus') {
      const [hash] = rest;
      if (!hash) die('usage: cdp.mjs focus <hash|-|route>');
      console.log(JSON.stringify(await focusTab(hash), null, 2));
    } else if (cmd === 'key') {
      const [hash, key] = rest;
      if (!hash || !key) die('usage: cdp.mjs key <hash> <1-9|Enter|Escape|Tab>');
      console.log(JSON.stringify(await keyInTab(hash, key)));
    } else if (cmd === 'login') {
      const credential = resolveLoginCredential(loginArgs, GATEWAY_CREDENTIAL);
      const result = await loginInTab(loginArgs.hash, loginArgs.username, credential);
      console.log(JSON.stringify(result, null, 2));
    } else if (cmd === 'click') {
      const [hash, selector, dialogFlag, expectedDialog] = rest;
      if (!hash || !selector) die('usage: cdp.mjs click <hash> <selector>');
      const dialogChoice =
        dialogFlag === '--accept-dialog'
          ? 'accept'
          : dialogFlag === '--dismiss-dialog'
            ? 'dismiss'
            : undefined;
      const observe = dialogFlag === '--observe-file';
      const allowDisabled = dialogFlag === '--allow-disabled';
      if (
        dialogFlag &&
        !allowDisabled &&
        ((!dialogChoice && !observe) || expectedDialog === undefined)
      )
        die('click dialog option requires an exact expected message');
      const observationSource = observe ? readFileSync(resolve(expectedDialog), 'utf8') : undefined;
      console.log(
        JSON.stringify(
          await clickInTab(
            hash,
            selector,
            dialogChoice,
            expectedDialog,
            observationSource,
            allowDisabled,
          ),
          null,
          2,
        ),
      );
    } else if (cmd === 'fill' || cmd === 'select') {
      const [hash, selector, value] = rest;
      if (!hash || !selector || value === undefined)
        die(`usage: cdp.mjs ${cmd} <hash> <selector> <value>`);
      const input = cmd === 'fill' && value === '--stdin' ? readFileSync(0, 'utf8') : value;
      console.log(
        JSON.stringify(await inputInTab(hash, selector, input, cmd === 'select'), null, 2),
      );
    } else if (cmd === 'reload') {
      const [hash] = rest;
      if (!hash) die('usage: cdp.mjs reload <hash>');
      console.log(JSON.stringify(await reloadTab(hash), null, 2));
    } else if (cmd === 'viewport') {
      const [hash, width, height] = rest;
      if (!hash || width === undefined || height === undefined)
        die('usage: cdp.mjs viewport <hash> <width> <height>');
      console.log(JSON.stringify(await viewportTab(hash, Number(width), Number(height)), null, 2));
    } else if (cmd === 'screenshot') {
      const [hash, outputPath, ...flags] = rest;
      if (!hash || !outputPath)
        die(
          'usage: cdp.mjs screenshot <hash|-|route> <output.png> [--appearance dark|light] [--width N --height N]',
        );
      const options = {};
      for (let i = 0; i < flags.length; i += 2) {
        const flag = flags[i];
        const value = flags[i + 1];
        if (!['--appearance', '--width', '--height'].includes(flag) || !value)
          die('Invalid screenshot option');
        options[flag.slice(2)] = flag === '--appearance' ? value : Number(value);
      }
      const result = await screenshotTab(hash, outputPath, options);
      console.log(JSON.stringify(result, null, 2));
    } else if (cmd === 'idle-reads') {
      const [hash, duration, methodsJson] = rest;
      if (!hash || !duration || !methodsJson)
        die('usage: cdp.mjs idle-reads <hash> <ms> <methodsJson>');
      const tab = await findTab(hash);
      if (!tab) die(`no CDP tab matching hash=${hash}`, 2);
      console.log(
        JSON.stringify(
          await observeIdleGatewayReads({
            connect,
            tab,
            durationMs: Number(duration),
            methods: JSON.parse(methodsJson),
          }),
          null,
          2,
        ),
      );
    } else if (cmd === 'baseline') {
      const [hash, phase, route, matchJson] = rest;
      if (!hash || !phase)
        die('usage: cdp.mjs baseline <hash> <cold|reconnect|diff|gate> [gate-route]');
      const tab = await findTab(hash);
      if (!tab) die(`no CDP tab matching hash=${hash}`, 2);
      console.log(
        JSON.stringify(
          await measureOfflineClientStore({
            connect,
            tab,
            phase,
            route,
            gatewayUrl: process.env.FARMSLOT_GATEWAY,
            match: matchJson ? JSON.parse(matchJson) : undefined,
          }),
          null,
          2,
        ),
      );
    } else if (cmd === 'gateway') {
      const [method, paramsJson] = rest.filter((arg) => arg !== '--observed');
      if (!method) die('usage: cdp.mjs gateway <method> [paramsJson]');
      const result = await gatewayRpc(method, paramsJson, rest.includes('--observed'));
      console.log(JSON.stringify(result, null, 2));
    } else {
      die(
        'usage: cdp.mjs <tabs | goto | eval | close | reload | focus | login | click | fill | select | viewport | screenshot | gateway> ...',
      );
    }
  } catch (err) {
    die(`cdp.mjs: ${err.message}`, 2);
  }
}
