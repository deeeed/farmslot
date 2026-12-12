const RELOAD_TIMEOUT_MS = 15_000;

// Set the same localStorage keys the UI reads (ui/src/gateway-url.ts) so the slot UI
// authenticates to the slot gateway on load — without the worker having to log the recipe
// browser in (which wastes setup tokens and surfaces as "token missing").
//
// The slot's browser profile outlives a run, and a gateway without sign-in refuses a leftover
// token, so a run without one removes the token an earlier run stored. It leaves any other
// sign-in alone. Returns true when the page must reload to use the change.
export function gatewayTokenScript(token) {
  return `((token) => {
    const key = 'farmslot.gateway.token', seeded = 'farmslot.recipe.gatewayToken';
    try {
      const stored = localStorage.getItem(key);
      if (token) {
        localStorage.setItem('farmslot.gateway.authMode', 'token');
        localStorage.setItem(key, token);
        localStorage.setItem(seeded, token);
        return stored !== token;
      }
      const leftover = stored !== null && stored === localStorage.getItem(seeded);
      if (leftover) {
        localStorage.removeItem('farmslot.gateway.authMode');
        localStorage.removeItem(key);
      }
      localStorage.removeItem(seeded);
      return leftover;
    } catch (e) {
      return false; // No storage on this page, such as about:blank.
    }
  })(${JSON.stringify(token)})`;
}

export async function resolveGatewayToken() {
  const { automationGatewayTarget } = await import('../../../../scripts/lib/gateway-profile.mjs');
  return (await automationGatewayTarget())?.credential.token ?? '';
}

// A page reads its credential once, on load, and moving to another #hash keeps the
// document: without a reload a tab keeps the sign-in state it opened with.
export async function signInRecipePage(page, token) {
  if (!(await page.evaluate(gatewayTokenScript(token)))) return;
  let unsubscribe;
  let timer;
  const loaded = new Promise((resolve, reject) => {
    unsubscribe = page.session.on('Page.loadEventFired', resolve);
    timer = setTimeout(
      () => reject(new Error(`page did not reload within ${RELOAD_TIMEOUT_MS}ms`)),
      RELOAD_TIMEOUT_MS,
    );
  });
  try {
    await Promise.all([loaded, page.session.call('Page.reload')]);
  } finally {
    clearTimeout(timer);
    unsubscribe();
  }
}
