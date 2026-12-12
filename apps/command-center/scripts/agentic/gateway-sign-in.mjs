const SIGN_IN_TIMEOUT_MS = 15_000;

/** The gateway the selected profile verified and its credential; null without a profile. */
export async function resolveRecipeGateway() {
  const { automationGatewayTarget } = await import('../../../../scripts/lib/gateway-profile.mjs');
  return automationGatewayTarget();
}

// A gateway answers /health with an id of its process, without credentials. The UI server
// proxies /health where it proxies /ws and /api, so this names the gateway behind it.
async function gatewayInstance(address, timeoutMs) {
  const url = new URL('/health', address.replace(/^ws/u, 'http'));
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const { instance } = await response.json();
  if (!instance) throw new Error('it does not name its process; update and restart it');
  return instance;
}

// Refuse before the token is stored: a tab sends it to every one of `addresses`.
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
// and ui/src/person-session-storage.ts.
const inPage = (fn, input) => `(() => {
  ${tabAddresses}
  return (${fn})(${JSON.stringify(input)});
})()`;

// Where this tab sends its credential: the page's own origin, which serves /api and by default
// /ws, the gateway it uses now and the saved ones it may use next.
function tabAddresses() {
  const { gatewayUrl } = document.querySelector('farm-app');
  const saved = JSON.parse(localStorage.getItem('farmslot.gateway.candidates') ?? '[]');
  const used = [gatewayUrl, localStorage.getItem('farmslot.gateway.url'), ...saved];
  return [...new Set([location.origin, ...used.filter(Boolean)])];
}

async function mountedTabAddresses({ timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  while (!document.querySelector('farm-app')?.gatewayUrl) {
    if (Date.now() >= deadline)
      throw new Error('Command Center did not mount in the recipe browser');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return tabAddresses();
}

// Returns false when the tab is already signed in with this token.
function storeToken({ token, addresses }) {
  if (tabAddresses().some((address) => !addresses.includes(address)))
    throw new Error('This tab changed its gateway during sign-in; not storing the token');
  const app = document.querySelector('farm-app');
  // A saved device sign-in, or the marker an ended one leaves, wins over any token.
  const personKeys = Object.keys(localStorage).filter((key) => {
    const [, urls] = key.split('farmslot.gateway.person-session:');
    return urls && JSON.parse(urls).every((url) => addresses.includes(url));
  });
  const signedIn =
    localStorage.getItem('farmslot.gateway.token') === token &&
    localStorage.getItem('farmslot.gateway.signed-out') === null &&
    personKeys.length === 0 &&
    app.personSessionId === null &&
    app.connection === 'connected';
  if (signedIn) return false;
  for (const key of personKeys) localStorage.removeItem(key);
  localStorage.setItem('farmslot.gateway.token', token);
  localStorage.setItem('farmslot.recipe.gatewayToken', token);
  localStorage.removeItem('farmslot.gateway.password');
  // A sign-out in this browser outlives the run that made it and blocks any stored token.
  localStorage.removeItem('farmslot.gateway.signed-out');
  return true;
}

async function waitForSignIn({ timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  let connection;
  while (Date.now() < deadline) {
    const app = document.querySelector('farm-app');
    connection = app?.connection;
    if (connection === 'connected') {
      if (app.personSessionId === null) return;
      throw new Error('The recipe browser signed in with a device session, not the token');
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`The recipe browser did not sign in to its gateway (${connection})`);
}

// The slot's browser profile outlives a run, and a gateway without sign-in refuses a leftover
// token, so a run without one undoes an earlier run's sign-in, also where that run ended signed
// out. It leaves any other sign-in alone.
function removeRecipeToken() {
  let recipe;
  try {
    recipe = localStorage.getItem('farmslot.recipe.gatewayToken');
  } catch {
    return false; // No storage on this page, such as an error page before the UI is up.
  }
  if (recipe === null) return false;
  localStorage.removeItem('farmslot.recipe.gatewayToken');
  const stored = localStorage.getItem('farmslot.gateway.token');
  if (stored !== null && stored !== recipe) return false;
  localStorage.removeItem('farmslot.gateway.token');
  localStorage.removeItem('farmslot.gateway.signed-out');
  return true;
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
 * Sign the recipe browser in as the profile's principal, or out of an earlier run's sign-in, so
 * no worker handles a token. A page reads its credential once, on load, and moving to another #hash
 * keeps the document, so a change needs one reload.
 */
export async function signInRecipePage(page, gateway, timeoutMs = SIGN_IN_TIMEOUT_MS) {
  if (!gateway) {
    if (await page.evaluate(inPage(removeRecipeToken))) await reloadPage(page, timeoutMs);
    return;
  }
  const waiting = { timeoutMs: timeoutMs + 5_000 };
  const token = gateway.credential.token;
  const addresses = await page.evaluate(inPage(mountedTabAddresses, { timeoutMs }), waiting);
  await assertSameGateway(gateway.url, addresses, timeoutMs);
  if (!(await page.evaluate(inPage(storeToken, { token, addresses })))) return;
  await reloadPage(page, timeoutMs);
  await page.evaluate(inPage(waitForSignIn, { timeoutMs }), waiting);
}
