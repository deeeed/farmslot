// Farmslot view links in Chat and the session peek beside it, end to end on the built bundle: a
// private gateway, local native chats on the fixture runner (which answers with the prompt it got,
// so its reply is chat markdown), and real pointer clicks at 1280x860 and 375x812.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/ui/scripts/prove-chat-links-peek.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  fixture,
  log,
  open,
  resize,
  runProof,
  until,
} from '../../scripts/lib/sessions-proof-stack.mjs';

// The fixture runner answers with the prompt it got instead of its filler text.
const [runnerId] = readdirSync(fixture.cwd);
const runner = path.join(fixture.cwd, runnerId);
const filler = /for\(let i=0;i<300;i\+\+\) (send\(.*delta:)'x'(\}\}\);)/;
const script = readFileSync(runner, 'utf8');
assert.match(script, filler, 'fixture runner reply');
writeFileSync(runner, script.replace(filler, '$1text$2'));

const STATE = `const main=all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&!e.hasAttribute('compact')&&shown(e));
  const peek=id('session-peek-view');const ws=main?.shadowRoot?.querySelector('native-workspace');
  const link=t=>all.find(e=>e.tagName==='A'&&text(e)===t&&e.closest('chat-message')&&shown(e));
  return {main:main?.selectedId??'',peek:peek?.initialSessionId??'',marked:Boolean(peek?.proofMark),
    title:text(id('session-peek')?.querySelector('.session-peek-title')),
    peekText:text(peek?.shadowRoot?.querySelector('.timeline')).slice(0,300),
    workspace:!ws?'none':ws.hidden?'hidden':shown(ws)?'shown':'mounted',
    hrefs:Object.fromEntries(['g3-loop','g3-bare','other','runs-link','me'].map(t=>[t,link(t)?.getAttribute('href')??'']))};`;

const anchor = (label, where = "e.closest('chat-message')") =>
  `all.find(e=>e.tagName==='A'&&text(e)===${JSON.stringify(label)}&&${where}&&shown(e))`;
const route = (session) =>
  `#native?sessionId=${session.id}&executionNodeId=${session.executionNodeId}`;
const deep = (session) => `farmslot://view/${route(session)}`;

/** A chat whose runner has answered `prompt(session)` with the same text. */
async function chat(ctx, name, prompt) {
  const { session } = await until(() => ctx.create({ name }), name, 90_000);
  const target = { sessionId: session.id, executionNodeId: session.executionNodeId };
  const read = () => ctx.call('native.session.read', { ...target, limit: 50 });
  await until(async () => (await read()).session.state === 'idle', `${name} idle`, 90_000);
  const text = prompt(session);
  await ctx.call('native.session.send', { ...target, commandId: crypto.randomUUID(), text });
  await until(async () => {
    const page = await read();
    return page.session.state === 'idle' && page.events.filter((e) => e.text).length >= 2;
  }, `${name} reply`);
  return session;
}

async function desktop({ page, drive }, chats, runId) {
  const { click, reach, shot, state } = drive;
  const [main, b, c] = chats;
  await resize(page, 1280, 860, false);
  await open({ page }, route(main));
  const ready = await reach((s) => s.hrefs['g3-loop'] && s.hrefs['runs-link'], 'desktop chat');
  assert.deepEqual(ready.hrefs, {
    'g3-loop': route(b),
    'g3-bare': `#native?sessionId=${b.id}`,
    other: route(c),
    'runs-link': `#runs?runId=${runId}`,
    me: route(main),
  });
  const home = ready.hash;

  await click("id('native-workspace-toggle')");
  await reach((s) => s.workspace === 'shown', 'workspace open');
  await click(anchor('g3-loop'));
  const peeked = await reach(
    (s) => s.peek === b.id && s.peekText.includes('peek target b') && s.workspace === 'hidden',
    'markdown link peeks B beside Chat',
  );
  assert.equal(peeked.hash, home, 'the page stays on the main conversation');
  assert.equal(peeked.main, main.id);
  assert.equal(peeked.title, 'peek-b');
  await shot('desktop-1-peek-b');

  // Marks this peek's element: the next target must mount a fresh one.
  await drive.read("id('session-peek-view').proofMark=1;");
  // The prompt bubble links bare addresses: the session link there is the C address itself.
  await click(anchor(deep(c), "!e.closest('chat-message')"));
  await reach(
    (s) => s.peek === c.id && !s.marked && s.peekText.includes('b-from-c'),
    'prompt link swaps the peek to a freshly mounted C',
  );
  await shot('desktop-2-peek-c');

  await click(anchor('b-from-c'));
  const bubbled = await reach((s) => s.peek === b.id, 'a link inside the peek swaps it');
  assert.equal(bubbled.main, main.id, 'the peek never takes over the main conversation');
  assert.equal(bubbled.hash, home);

  await click(anchor('me'));
  await delay(400);
  const self = await state();
  assert.deepEqual(
    [self.peek, self.hash, self.main],
    [b.id, home, main.id],
    'self link is a no-op',
  );

  await click("id('session-peek-close')");
  await reach((s) => !s.peek && s.workspace === 'shown', 'close restores Workspace');
  await shot('desktop-3-workspace-restored');

  await click(anchor(deep(c), "e.closest('chat-message')&&e.querySelector('code')"));
  await reach((s) => s.peek === c.id && s.workspace === 'hidden', 'inline code link peeks C');
  await click("id('session-peek-open-full')");
  const full = await reach((s) => s.main === c.id && !s.peek, 'Open full shows C on its own');
  assert.equal(full.hash, route(c));
  await shot('desktop-4-open-full');

  await open({ page }, route(main));
  await reach((s) => s.hrefs['runs-link'], 'back to main');
  await click(anchor('runs-link'));
  const runs = await reach((s) => s.hash.includes(`runId=${runId}`), 'runs link navigates');
  return { home, runsHash: runs.hash };
}

async function phone({ page, drive }, chats) {
  const { click, reach, shot } = drive;
  const [main, b] = chats;
  await resize(page, 375, 812, true);
  await open({ page }, route(main));
  await reach((s) => s.hrefs['g3-loop'], 'phone chat');
  await shot('phone-1-chat');
  // A link without its node still selects the session: the screen gets it with the node named.
  await click(anchor('g3-bare'));
  const moved = await reach((s) => s.main === b.id && !s.peek, 'narrow view navigates');
  assert.equal(moved.hash, route(b));
  await shot('phone-2-navigated');
}

async function prove(ctx) {
  const { runs } = ctx;
  const b = await chat(ctx, 'peek-b', () => 'peek target b');
  const c = await chat(ctx, 'peek-c', () => `peek target c. Back to [b-from-c](${deep(b)})`);
  const main = await chat(ctx, 'peek-main', (self) =>
    [
      `Loop: [g3-loop](${deep(b)}) and [other](${deep(c)}), no node [g3-bare](farmslot://view/#native?sessionId=${b.id}).`,
      `Run: [runs-link](farmslot://view/#runs?runId=${runs.decision}), self [me](${deep(self)}).`,
      `Code: \`${deep(c)}\``,
    ].join('\n'),
  );
  log('chats seeded');
  const chats = [main, b, c];
  const desktopResult = await desktop(ctx, chats, runs.decision);
  log('desktop proven');
  await phone(ctx, chats);
  log('phone proven');
  return { desktop: desktopResult, sessions: chats.map((s) => s.id) };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
