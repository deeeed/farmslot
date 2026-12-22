// Close-key checks for layers that overlap: which one goes first, and that only one goes.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { log, open, until } from './sessions-proof-stack.mjs';

const NOTIFICATIONS = '.panel[aria-label="Notifications"]';

export const BLUR =
  '(()=>{let a=document.activeElement;while(a?.shadowRoot?.activeElement)a=a.shadowRoot.activeElement;a?.blur();})()';

/** One layer less per press, `check` being what is left. */
export async function closes({ drive, keys }, chord, label, check) {
  await keys.press(chord);
  await drive.reach(check, `${chord} closes ${label}`);
  // Nothing else may follow it a moment later.
  await delay(120);
  assert.ok(check(await drive.state()), `${chord} closed only ${label}`);
}

/** Layers that share the page's Escape, have none, or sit over a grid, and a close asked too soon. */
export async function proveStacks(ctx, [alpha, beta]) {
  const { page, drive, keys } = ctx;
  const { reach } = drive;
  const grid = `#sessions?${new URLSearchParams([alpha, beta].map((chat) => ['nativePanes', `local:${chat.id}`]))}`;
  const count = async (selector) =>
    drive.read(`return all.filter(e=>e.matches(${JSON.stringify(selector)})&&shown(e)).length`);
  const closesOne = async (chord, selector, label, panes) => {
    assert.equal(await count(selector), 1, `${label} is open`);
    await keys.press(chord);
    await until(async () => (await count(selector)) === 0, `${chord} closes ${label}`);
    await delay(120);
    assert.equal((await drive.state()).panes.length, panes, `${label} was all that closed`);
  };
  await open({ page }, grid);
  await reach((s) => s.panes.length === 2 && s.composer === 2, 'grid');

  // By keyboard two popovers stay open together: each takes the page's Escape.
  await drive.click("id('notification-bell')");
  await until(() => count(NOTIFICATIONS), 'notifications');
  await drive.read("id('connection-host-pill').focus();return true;");
  await keys.press('Enter');
  await until(() => count('[data-testid="connection-details-popover"]'), 'connection details');
  await drive.shot('12-two-popovers');
  await keys.press('Alt+w');
  const open2 = async () => [
    await count(NOTIFICATIONS),
    await count('[data-testid="connection-details-popover"]'),
  ];
  // Notifications are drawn over the connection details, though they come first in the page.
  await until(async () => (await open2()).join('') === '01', 'the notifications close');
  await delay(120);
  assert.deepEqual(await open2(), [0, 1], 'and only they do');
  await keys.press('Alt+w');
  await until(async () => (await open2()).join('') === '00', 'then the other');
  assert.equal((await drive.state()).panes.length, 2);

  await drive.click("id('account-menu')");
  await until(() => count('.fa-account-menu[open]'), 'account menu');
  await closesOne('Alt+w', '.fa-account-menu[open]', 'the account menu', 2);
  // Both chats show their slash commands: the one in use loses its own, and then the other.
  for (const box of [1, 0]) {
    await drive.click(`ids('native-message')[${box}]`);
    await page.session.call('Input.insertText', { text: '/' });
    await until(async () => (await count('.slash-menu')) === 2 - box, 'slash commands');
  }
  const menus = () =>
    drive.read(
      "return ids('native-message').map(e=>Boolean(e.getRootNode().querySelector('.slash-menu')))",
    );
  await keys.press('Meta+w');
  await until(async () => (await count('.slash-menu')) === 1, 'one slash command list closes');
  assert.deepEqual(await menus(), [false, true], 'the list of the chat in use closed');
  await closesOne('Meta+w', '.slash-menu', 'the other slash command list', 2);
  for (const box of [0, 1]) {
    await drive.click(`ids('native-message')[${box}]`);
    await keys.press('Backspace');
    await reach((s) => s.focus === 'native-message' && !s.draft, 'draft cleared');
  }

  // A close asked before its code is there must not take whatever is on top once it is.
  const held = [];
  page.session.on('Fetch.requestPaused', ({ requestId }) => held.push(requestId));
  await page.session.call('Network.setCacheDisabled', { cacheDisabled: true });
  await page.session.call('Fetch.enable', { patterns: [{ urlPattern: '*close-topmost*' }] });
  await open({ page }, grid);
  await reach((s) => s.panes.length === 2 && s.composer === 2, 'grid again');
  await until(() => held.length > 0, 'close code requested');
  await page.evaluate(BLUR);
  await keys.press('Alt+w');
  await drive.click("ids('native-message')[1]");
  await reach((s) => s.active.includes(beta.id), 'the other pane');
  for (const requestId of held) await page.session.call('Fetch.continueRequest', { requestId });
  await page.session.call('Fetch.disable');
  await page.session.call('Network.setCacheDisabled', { cacheDisabled: false });
  await delay(500);
  assert.equal((await drive.state()).panes.length, 2, 'the early press closed nothing');
  await page.evaluate(BLUR);
  await closes(
    ctx,
    'Alt+w',
    'the active pane',
    (s) => s.panes.length === 1 && s.panes[0].includes(alpha.id),
  );

  // This dialog has a Close button and no Escape.
  await drive.read(
    "localStorage.setItem('farmslot.featureFlags.v1','{\"alphaFeatures\":true}');return true;",
  );
  await open({ page }, '#evals');
  await drive.click("all.find(e=>e.tagName==='BUTTON'&&text(e)==='Plan trials')");
  await drive.click("all.find(e=>e.tagName==='BUTTON'&&text(e)==='Choose Reference')");
  await until(() => count('.reference-modal'), 'reference picker');
  await page.evaluate(BLUR);
  await closesOne('Alt+w', '.reference-modal', 'the reference picker', 0);
  await drive.read("localStorage.removeItem('farmslot.featureFlags.v1');return true;");
  log('stacked layers');
}
