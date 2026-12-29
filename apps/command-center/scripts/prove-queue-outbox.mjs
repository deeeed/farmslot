// Queueing messages back to back, and the Pinned Workspaces freshness pill, end to end. A private
// gateway and the fixture runner, at 1440x900 and 390x844, light and dark. The gateway is held, so
// the first message's request is really in flight while the next ones are typed and sent; then it
// dies, which leaves deliveries unconfirmed and the pinned worker data stale.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-queue-outbox.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  holdGateway,
  log,
  open,
  resize,
  runProof,
  startGateway,
  stopGateway,
  temporary,
  until,
} from './lib/sessions-proof-stack.mjs';

const VIEWS = [
  ['desktop', 1440, 900, false],
  ['phone', 390, 844, true],
].flatMap(([name, width, height, mobile]) =>
  ['light', 'dark'].map((scheme) => ({
    name: `${name}-${scheme}`,
    width,
    height,
    mobile,
    scheme,
  })),
);

const STATE = `const view=all.find(e=>e.tagName==='NATIVE-SESSION-VIEW');
  const app=document.querySelector('farm-app');
  return {selected:view?.selectedId??'',connected:app?.connection==='connected',
    composer:id('native-message')?.value??null,
    canSend:Boolean(id('native-send')&&!id('native-send').disabled),
    header:text(id('native-queued-header')),
    outbox:ids('native-outbox-item').map(e=>({text:text(e),status:text(e.querySelector('[data-testid=native-outbox-status]')),
      retry:Boolean(e.querySelector('[data-testid=native-outbox-retry]'))}))};`;

const HEAD = `const head=all.find(e=>e.classList?.contains('fa-active-runs-head')&&shown(e));
  const card=all.find(e=>e.classList?.contains('fa-pinned-item')&&shown(e));
  const pill=all.find(e=>e.dataset?.pinnedWorkersFreshness&&shown(e));
  if(!head||!card)return null;
  return {head:head.getBoundingClientRect().height,cardTop:card.getBoundingClientRect().top,
    headTop:head.getBoundingClientRect().top,
    pill:pill?{text:text(pill),label:pill.getAttribute('aria-label'),title:pill.title,
      inHead:head.contains(pill),font:getComputedStyle(pill).fontSize}:null};`;

const TOGGLE = "all.find(e=>e.tagName==='BUTTON'&&/^Expand sidebar/.test(e.title)&&shown(e))";

async function show(page, { width, height, mobile, scheme }) {
  await resize(page, width, height, mobile);
  await page.session.call('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: scheme }],
  });
}

async function prove({ create, page, drive }) {
  const { reach, click, shot, read } = drive;
  const chat = async (name) => {
    const cwd = path.join(temporary, name);
    mkdirSync(cwd);
    const { session } = await until(() => create({ name, cwd }), `chat ${name}`, 90_000);
    return { id: session.id, cwd };
  };
  const visit = async ({ id }) => {
    await open({ page }, `#native?sessionId=${id}&executionNodeId=local`);
    await reach((s) => s.selected === id && s.connected && s.composer !== null, 'the chat');
  };
  const say = async (text) => {
    await drive.type("id('native-message')", text);
    await reach((s) => s.composer === text && s.canSend, `"${text}" can be sent`);
    await click("id('native-send')");
    await reach((s) => s.composer === '', `"${text}" left the composer`);
  };
  /** What the runner was given, in order. */
  const received = ({ cwd }) => {
    const file = path.join(cwd, 'inputs');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
  };
  const receives = (target, texts) =>
    until(() => received(target).length >= texts.length, `${texts} at the runner`, 60_000).then(
      () => assert.deepEqual(received(target), texts),
    );

  const queued = {};
  let last;
  for (const view of VIEWS) {
    await show(page, view);
    last = await chat(`queue-${view.name}`);
    await visit(last);
    holdGateway(true);
    try {
      for (const text of ['one', 'two', 'three']) await say(text);
      const { outbox, header } = await reach((s) => s.outbox.length === 3, 'three on their way');
      outbox.forEach((item, index) => {
        assert.match(item.text, new RegExp(['one', 'two', 'three'][index]));
        assert.deepEqual([item.status, item.retry], ['Sending…', false]);
      });
      assert.equal(header, 'Queued (3)');
      assert.deepEqual(received(last), [], 'nothing was delivered yet');
      await shot(`queue-${view.name}`);
    } finally {
      holdGateway(false);
    }
    await receives(last, ['one', 'two', 'three']);
    await reach((s) => !s.outbox.length, 'the outbox is empty');
    queued[view.name] = received(last);
    log(`${view.name}: three messages in order`);
  }

  // Pinned cards, measured in every view just after the gateway goes and again once its saved
  // worker data counts as stale. The navigation above gains its offline Setup link before both.
  await show(page, VIEWS[0]);
  await open({ page }, '#slot/proof-1');
  await click(
    "all.find(e=>e.tagName==='WORKSPACE-PIN'&&e.slotId==='proof-1'&&shown(e))?.shadowRoot.querySelector('button[aria-pressed=false]')",
  );
  await visit(last);
  const measure = async (check, label, picture) => {
    const seen = {};
    for (const view of VIEWS) {
      await show(page, view);
      await until(
        () =>
          page.evaluate(
            `innerWidth===${view.width}&&matchMedia('(prefers-color-scheme: ${view.scheme})').matches`,
          ),
        `${view.name} applied`,
      );
      if (!(await read(HEAD))) await click(TOGGLE);
      seen[view.name] = await until(async () => {
        const pins = await read(HEAD);
        await delay(250); // The sidebar animates its width.
        const settled = JSON.stringify(await read(HEAD)) === JSON.stringify(pins);
        return settled && pins && check(pins) ? pins : null;
      }, `${view.name}: ${label}`);
      if (picture) await shot(`${picture}-${view.name}`);
    }
    return seen;
  };
  await show(page, VIEWS[0]);
  await click(TOGGLE);
  await until(() => read(HEAD), 'the pinned cards');
  await stopGateway();
  await reach((s) => !s.connected, 'offline');
  const current = await measure((pins) => !pins.pill, 'no pill yet');
  const stale = await measure((pins) => pins.pill, 'the stale pill', 'pins-stale');
  const shift = {};
  for (const { name } of VIEWS) {
    const { pill, ...after } = stale[name];
    const { pill: _none, ...earlier } = current[name];
    assert.deepEqual(after, earlier, `${name}: nothing moved`);
    shift[name] = after.cardTop - earlier.cardTop;
    assert.equal(pill.text, 'stale');
    assert.ok(pill.inHead);
    assert.match(pill.label, /^Saved workers, .+\.$/);
    assert.equal(pill.title, pill.label);
    assert.ok(parseFloat(pill.font) >= 10 && parseFloat(pill.font) <= 11, pill.font);
  }
  log('pinned cards shift', JSON.stringify(shift));

  await startGateway();
  const desktop = VIEWS[1];
  await show(page, desktop);
  await reach((s) => s.connected, 'connected again', 60_000);
  await until(async () => (await read(HEAD)).pill === null, 'the pill is gone');
  holdGateway(true);
  await say('lost');
  await say('dropped');
  // Killed while held: the first request never reaches anything.
  await stopGateway();
  await startGateway();
  const unconfirmed = await reach(
    (s) => s.connected && s.outbox.length === 2 && s.outbox.every((item) => item.retry),
    'both deliveries unconfirmed',
    60_000,
  );
  for (const { status } of unconfirmed.outbox) assert.match(status, /^Delivery unconfirmed/);
  await shot('unconfirmed-desktop');
  const outboxButton = (text, action) =>
    `ids('native-outbox-item').find(e=>text(e).includes('${text}'))?.querySelector('[data-testid=native-outbox-${action}]')`;
  await say('follow-up');
  await receives(last, ['one', 'two', 'three', 'follow-up']);
  await click(outboxButton('dropped', 'dismiss'));
  await reach((s) => s.outbox.length === 1, 'the dismissed message left');
  await click(outboxButton('lost', 'retry'));
  await receives(last, ['one', 'two', 'three', 'follow-up', 'lost']);
  await reach((s) => !s.outbox.length, 'nothing left on its way');
  log('retry and dismiss');
  return {
    queued,
    current,
    stale,
    shift,
    unconfirmed: unconfirmed.outbox,
    received: received(last),
  };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove);
