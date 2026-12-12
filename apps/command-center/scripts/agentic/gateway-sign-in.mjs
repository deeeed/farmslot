import { connectBrowserCdp } from '@farmslot/adapter-web/browser-cdp';
import { CdpWebPage, listCdpTargets } from '@farmslot/recipe-runner/runtime/cdp';

const SIGN_IN_TIMEOUT_MS = 15_000;
// The window debug-chrome.sh opens, so a recipe sees the same layout in both.
const WINDOW = { width: 1200, height: 800 };

/** The gateway the selected profile verified and its credential; null without a profile. */
export async function resolveRecipeGateway() {
  const { automationGatewayTarget } = await import('../../../../scripts/lib/gateway-profile.mjs');
  return automationGatewayTarget();
}

/**
 * Open a blank tab in a browser context of its own and return its id. Cookies ignore the port and
 * localStorage is shared by every tab of an origin, so in the slot's own profile a token would
 * reach other Command Centers, and a sign-in there could win over it. The context ends with the
 * `browser` connection, however the run ends.
 */
export async function openRecipeTab(browser) {
  const { browserContextId } = await browser.send('Target.createBrowserContext', {
    disposeOnDetach: true,
  });
  const { targetId } = await browser.send('Target.createTarget', {
    url: 'about:blank',
    browserContextId,
    newWindow: true,
    ...WINDOW,
  });
  return targetId;
}

// A gateway names its process here without credentials. The UI server forwards /api, so the
// same path on its origin names the gateway that a tab's requests reach.
async function gatewayInstance(address, timeoutMs) {
  const url = new URL('/api/health', address.replace(/^ws/u, 'http'));
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}; update that gateway`);
  const { instance } = await response.json();
  if (!instance) throw new Error(`${url} does not name its process; update that gateway`);
  return instance;
}

// Refuse before the token is stored: the tab sends it to every one of `addresses`.
async function assertSameGateway(gatewayUrl, addresses, timeoutMs) {
  const expected = await gatewayInstance(gatewayUrl, timeoutMs);
  for (const address of addresses) {
    const actual = await gatewayInstance(address, timeoutMs).catch((error) => error.message);
    if (actual !== expected)
      throw new Error(
        `This tab uses ${address}, which is not the gateway at ${gatewayUrl} (${actual}); not storing the token`,
      );
  }
}

// The functions below run in the page. They use the localStorage keys of ui/src/gateway-url.ts
// and ui/src/utils/app-shell-storage.ts.
const inPage = (fn, input) => `(${fn})(${JSON.stringify(input)})`;

// Where a new tab sends its credential: its own origin, which serves /api and by default /ws,
// and the gateway its UI build selects.
async function mountedTabAddresses({ timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  while (!document.querySelector('farm-app')?.gatewayUrl) {
    if (Date.now() >= deadline)
      throw new Error('Command Center did not mount in the recipe browser');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return [location.origin, document.querySelector('farm-app').gatewayUrl];
}

function storeToken({ token }) {
  localStorage.setItem('farmslot.gateway.token', token);
  // A new context would open the release notes over every recipe.
  localStorage.setItem('farmslot:whats-new-seen-version', '9999.0.0');
}

async function waitForSignIn({ timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  let connection;
  while (Date.now() < deadline) {
    connection = document.querySelector('farm-app')?.connection;
    if (connection === 'connected') return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`The recipe browser did not sign in to its gateway (${connection})`);
}

async function reloadPage(page, timeoutMs) {
  let unsubscribe;
  let timer;
  const loaded = new Promise((resolve, reject) => {
    unsubscribe = page.session.on('Page.loadEventFired', resolve);
    timer = setTimeout(
      () => reject(new Error(`The recipe browser did not reload within ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  try {
    await Promise.all([loaded, page.session.call('Page.reload')]);
  } finally {
    clearTimeout(timer);
    unsubscribe();
  }
}

/**
 * Open Command Center in a tab from openRecipeTab, signed in as the profile's principal, so no worker handles a token. Its
 * context holds no other credential. A page reads its credential once, on load, so this reloads it.
 */
export async function signInRecipePage(page, uiUrl, gateway, timeoutMs = SIGN_IN_TIMEOUT_MS) {
  const waiting = { timeoutMs: timeoutMs + 5_000 };
  await page.navigate(new URL('/#fleet', uiUrl).href, timeoutMs);
  const addresses = await page.evaluate(inPage(mountedTabAddresses, { timeoutMs }), waiting);
  await assertSameGateway(gateway.url, addresses, timeoutMs);
  await page.evaluate(inPage(storeToken, { token: gateway.credential.token }));
  await reloadPage(page, timeoutMs);
  await page.evaluate(inPage(waitForSignIn, { timeoutMs }), waiting);
}

/** A signed-in tab that only this run uses. It closes with `browser`. */
export async function openSignedInTab(cdpPort, uiUrl, gateway) {
  const browser = await connectBrowserCdp(cdpPort, { timeoutMs: 5000 });
  const tabId = await openRecipeTab(browser);
  const targets = await listCdpTargets('127.0.0.1', cdpPort);
  const page = await CdpWebPage.connectToTarget(targets.find(({ id }) => id === tabId));
  try {
    await signInRecipePage(page, uiUrl, gateway);
  } finally {
    page.close();
  }
  return { browser, tabId };
}
