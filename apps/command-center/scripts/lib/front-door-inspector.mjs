// The Work Inspector of the front door proof: its tabs, a reload, the close key, and Open chat with
// the browser's Back and Forward.
import assert from 'node:assert/strict';

import { BLUR, closes } from './close-key-stacks.mjs';
import { visit } from './front-door-stack.mjs';
import { reload } from './sessions-proof-stack.mjs';

const OPEN_CHAT = "id('work-inspector-open-chat')";

/** Starts and ends on Home, with the drawer closed. */
export async function proveInspector(ctx) {
  const { page, drive } = ctx;
  const { reach, shot, click } = drive;
  await click("id('active-work-unit').querySelector('.name')");
  await reach((s) => s.inspector && /workPanel=steps/.test(s.hash), 'the Work Inspector');
  await shot('2-inspector');
  for (const tab of ['proofs', 'git', 'health']) {
    await click(`id('work-inspector')?.shadowRoot.querySelector('#tab-${tab}')`);
    await reach((s) => s.hash.includes(`workPanel=${tab}`), `the ${tab} tab`);
  }
  await reload({ page });
  await reach((s) => s.inspector && s.hash.includes('workPanel=health'), 'drawer after a reload');
  await page.evaluate(BLUR);
  await closes(ctx, 'Alt+w', 'the Work Inspector', (s) => !s.inspector && s.home);

  await click("id('active-work-unit').querySelector('.name')");
  await reach((s) => s.inspector, 'the Work Inspector again');
  await click(OPEN_CHAT);
  const { sessions } = await ctx.client.call('native.session.list', {});
  const lane = sessions.find((session) => session.name === 'door-beta');
  const inChat = (s) => s.hash.includes(`sessionId=${lane.id}`) && s.composer !== null && !s.home;
  await reach(inChat, 'Open chat opens the chat of that unit');
  await page.evaluate('history.back()');
  const back = await reach((s) => s.home && s.units.length === 1, 'Back to Home');
  assert.deepEqual([back.inspector, /sel=|workPanel=/.test(back.hash)], [false, false], back.hash);
  await page.evaluate('history.forward()');
  await reach(inChat, 'Forward to the chat');
  await click("id('work-inspector-toggle')?.querySelector('.work-bar-label')");
  await reach((s) => s.inspector, 'the Work Inspector inside the chat');
  assert.equal(await drive.read(`return Boolean(${OPEN_CHAT});`), false, 'no Open chat in a chat');
  await shot('2-inspector-in-chat');
  await visit(ctx, '#home');
  await reach((s) => s.home && !s.inspector, 'Home without the drawer');
}

/** The break check of Open chat: a link that leads nowhere must fail it. */
export const openChatBreak = ({ drive }) => [
  'open chat',
  '',
  async (damaged) => {
    await drive.click("id('active-work-unit').querySelector('.name')");
    await drive.reach((s) => s.inspector, 'the Work Inspector');
    if (damaged) await drive.read(`${OPEN_CHAT}.removeAttribute('href');`);
    await drive.click(OPEN_CHAT);
  },
  (s) => s.hash.includes('sessionId=') && !s.home,
  '#home',
];
