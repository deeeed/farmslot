const SIGN_IN_TIMEOUT_MS = 15_000;

/** The gateway the selected profile verified and its credential; null without a profile. */
export async function resolveRecipeGateway() {
  const { automationGatewayTarget } = await import('../../../../scripts/lib/gateway-profile.mjs');
  return automationGatewayTarget();
}

const isLoopback = (hostname) => ['localhost', '127.0.0.1', '[::1]'].includes(hostname);

// The addresses a tab of `uiUrl` uses for `gatewayUrl`: its own /ws, which the UI server
// proxies there, or the gateway itself, named by the page's loopback host in a dev server.
export function recipeGatewayEndpoints(gatewayUrl, uiUrl) {
  const ui = new URL(uiUrl);
  const direct = new URL(gatewayUrl);
  if (direct.pathname === '/') direct.pathname = '/ws';
  const endpoints = [direct.href, `${ui.protocol === 'https:' ? 'wss:' : 'ws:'}//${ui.host}/ws`];
  if (isLoopback(direct.hostname) && isLoopback(ui.hostname)) {
    direct.hostname = ui.hostname;
    endpoints.push(direct.href);
  }
  return endpoints;
}

// The functions below run in the page. They use the localStorage keys of ui/src/gateway-url.ts.
const inPage = (fn, input) => `(${fn})(${JSON.stringify(input)})`;

// A tab picks its gateway and its credential independently, so a token stored next to another
// saved gateway would be sent there. Nothing awaits between the check and the writes.
// Returns false when the tab is already signed in with this token.
async function storeToken({ token, endpoints, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  let app = document.querySelector('farm-app');
  while (!app?.gatewayUrl && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    app = document.querySelector('farm-app');
  }
  if (!app?.gatewayUrl) throw new Error('Command Center did not mount in the recipe browser');
  const saved = JSON.parse(localStorage.getItem('farmslot.gateway.candidates') ?? '[]');
  const used = [app.gatewayUrl, localStorage.getItem('farmslot.gateway.url'), ...saved];
  const other = used.find((url) => url && !endpoints.includes(new URL(url).href));
  if (other)
    throw new Error(
      `This tab is set to gateway ${other}, not ${endpoints[0]}; not storing the token`,
    );
  const signedIn =
    localStorage.getItem('farmslot.gateway.token') === token &&
    localStorage.getItem('farmslot.gateway.signed-out') === null &&
    app.connection === 'connected';
  if (signedIn) return false;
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
    connection = document.querySelector('farm-app')?.connection;
    if (connection === 'connected') return;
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
 * Sign the recipe browser in to the profile's gateway, or out of an earlier run's sign-in, so no
 * worker handles a token. A page reads its credential once, on load, and moving to another #hash
 * keeps the document, so a change needs one reload.
 */
export async function signInRecipePage(page, gateway, uiUrl, timeoutMs = SIGN_IN_TIMEOUT_MS) {
  if (!gateway) {
    if (await page.evaluate(inPage(removeRecipeToken))) await reloadPage(page, timeoutMs);
    return;
  }
  const waiting = { timeoutMs: timeoutMs + 5_000 };
  const input = {
    token: gateway.credential.token,
    endpoints: recipeGatewayEndpoints(gateway.url, uiUrl),
    timeoutMs,
  };
  if (!(await page.evaluate(inPage(storeToken, input), waiting))) return;
  await reloadPage(page, timeoutMs);
  await page.evaluate(inPage(waitForSignIn, { timeoutMs }), waiting);
}
