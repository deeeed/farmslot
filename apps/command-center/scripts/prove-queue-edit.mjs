// Upcoming Work: opening a queued item and editing it in place, end to end on the built bundle.
// A private gateway with its own queue file, real pointer and key input, desktop and phone. Every
// save is checked in the page, over the gateway's RPC, on disk, after a reload and after a restart.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-queue-edit.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { GatewayClient } from '../../../packages/cli/src/gateway-client.ts';

import { at, visit } from './lib/front-door-stack.mjs';
import {
  env,
  holdGateway,
  log,
  reload,
  resize,
  runProof,
  startGateway,
  stopGateway,
  until,
  url,
} from './lib/sessions-proof-stack.mjs';
import { keyboard } from './lib/sidebar-close-keys-page.mjs';

// Slot status otherwise lands in this checkout and carries one run's claims into the next.
writeFileSync(at('status.json'), '{"slots":[]}\n');
// One declared source, on a closed local port: nothing leaves this machine, and it never resolves.
writeFileSync(
  at('sources.json'),
  JSON.stringify({
    schemaVersion: 1,
    revision: 1,
    pollIntervalMs: 300_000,
    sources: [{ id: 'recipes', kind: 'recipe-library', repo: 'https://127.0.0.1:9/team/recipes' }],
    packs: {},
  }),
);
Object.assign(env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_TEST_STATUS_FILE: at('status.json'),
  FARMSLOT_SOURCES_CONFIG: at('sources.json'),
});

// proof-1 is not a slot of this project, so an item waits there until an edit allows another.
const queued = (id, priority, extra) => ({
  id,
  flowType: 'fix-bug',
  project: 'proof-app',
  ticketOrPr: id.toUpperCase(),
  allowedSlots: ['proof-1'],
  status: 'queued',
  priority,
  createdAt: new Date(1_700_000_000_000 + priority).toISOString(),
  ...extra,
});
const NOTE = 'Keep the spinner until the session is restored.';
writeFileSync(
  at('queue.json'),
  JSON.stringify([
    queued('edit-1', 10, {
      runner: 'codex',
      effort: 'high',
      prepareProfile: 'full',
      initialContext: NOTE,
    }),
    queued('edit-2', 20),
    // Its frozen workflow allows one slot, which only the gateway knows.
    queued('edit-3', 30, {
      workflowExecution: {
        slotPolicy: { kind: 'pool', allowedSlots: ['proof-1'] },
        models: [{ runner: 'codex', model: null, effort: null, mode: 'cold' }],
      },
    }),
    queued('edit-4', 40),
    queued('edit-5', 50, { backlogItemId: 'bl-gone' }),
  ]),
);

const STATE = `const panel=all.find(e=>e.tagName==='DISPATCH-QUEUE-PANEL'&&shown(e));
  const editor=id('queue-item-editor');const value=n=>id(n)?.value??null;
  const body=editor?.querySelector('.body');const pin=id('queue-edit-pin');
  return {
    pill:text(id('fleet-pulse-pill')),
    rows:ids('queue-row').map(e=>({id:e.dataset.itemId,name:text(e.querySelector('.label')),priority:e.querySelector('.priority').value})),
    panelError:text(panel?.shadowRoot.querySelector('.error')),
    editor:editor?{
      title:text(editor.querySelector('h2')),label:value('queue-edit-label'),priority:value('queue-edit-priority'),
      pin:pin?.dataset.value??null,
      allowed:id('queue-edit-slots')?.selectedSlots??null,
      reviews:ids('review-dispatch-row').length,facts:text(id('queue-edit-facts')),
      error:text(id('queue-edit-error')),lock:text(id('queue-edit-lock')),moved:text(id('queue-edit-moved')),
      save:id('queue-edit-save')?!id('queue-edit-save').disabled:null,
      wide:[editor,body].some(e=>e.scrollWidth>e.clientWidth+1),
      outside:editor.getBoundingClientRect().right>innerWidth||editor.getBoundingClientRect().bottom>innerHeight,
    }:null,
  };`;

const row = (id) => `ids('queue-row').find(e=>e.dataset.itemId==='${id}')`;
const editButton = (id) => `${row(id)}?.querySelector('[data-testid="queue-edit"]')`;
const slotRow = (slot) =>
  `all.find(e=>e.tagName==='SLOT-CHOICE-ROW'&&e.dataset.slotId==='${slot}'&&shown(e))?.shadowRoot.querySelector('.cand-id')`;
const pinButton = (slot) =>
  `[...(id('queue-edit-pin')?.querySelectorAll('button')??[])].find(e=>e.dataset.choiceValue==='${slot}')`;

async function prove(ctx) {
  const { page, drive } = ctx;
  let { client } = ctx;
  const { reach, click, shot } = drive;
  const keys = keyboard(page);
  const stored = async (id) =>
    (await client.call('dispatch.queue.list', {})).items.find((item) => item.id === id);
  const onDisk = (id) =>
    JSON.parse(readFileSync(at('queue.json'), 'utf8')).find((item) => item.id === id);
  /** Selects what the field holds and types over it. */
  const fill = async (field, value) => {
    await click(`id('${field}')`);
    await keys.press('Meta+a');
    await drive.read(`const e=id('${field}');e.select();`);
    if (value) await page.session.call('Input.insertText', { text: value });
    else await keys.press('Backspace');
  };
  const opened = (id) => reach((s) => s.editor?.title.includes(id), `${id} open`);
  const closed = () => reach((s) => !s.editor, 'the editor closed');
  const editorShot = async (name) => {
    await shot(name);
    const { editor } = await drive.state();
    assert.deepEqual([editor.wide, editor.outside], [false, false], `${name} fits`);
  };

  // Claimed by hand, so an item that an edit moves to one of them stays queued.
  for (const slotId of ['door-1', 'door-2'])
    await client.call('slot.claimManual', { slotId, runner: 'codex' });
  await visit(ctx, '#runs');
  const { rows } = await reach((s) => s.rows.length === 5, 'Upcoming Work');
  assert.deepEqual(
    rows.map((each) => each.id),
    ['edit-1', 'edit-2', 'edit-3', 'edit-4', 'edit-5'],
  );
  await shot('1-queue-desktop');

  // A press on the row opens it; Cancel, Escape and the close key each save nothing.
  await click(`${row('edit-1')}?.querySelector('.label')`);
  const first = await opened('EDIT-1');
  assert.match(first.editor.facts, /codex.*high.*full/, 'what was fixed when queued');
  assert.deepEqual(first.editor.allowed, ['proof-1']);
  assert.equal(first.editor.save, false, 'nothing to save yet');
  await editorShot('2-editor-desktop');
  await fill('queue-edit-label', 'Thrown away');
  await reach((s) => s.editor.save, 'an edit to save');
  await click("id('queue-edit-cancel')");
  await closed();
  for (const key of ['Escape', 'Alt+w']) {
    await click(editButton('edit-1'));
    await opened('EDIT-1');
    await fill('queue-edit-label', 'Thrown away');
    await keys.press(key);
    await closed();
  }
  assert.equal((await stored('edit-1')).label, undefined, 'Cancel saves nothing');
  log('open and cancel');

  // Invalid edits are refused before any request.
  await click(editButton('edit-1'));
  await opened('EDIT-1');
  for (const bad of ['0', '1.5', '']) {
    await fill('queue-edit-priority', bad);
    await reach((s) => /whole number/.test(s.editor.error) && !s.editor.save, `priority "${bad}"`);
  }
  await fill('queue-edit-priority', '5');
  await click(pinButton('door-1'));
  await reach(
    (s) => /door-1 is pinned but is not an allowed slot/.test(s.editor.error) && !s.editor.save,
    'a pin outside the allowed slots',
  );
  await editorShot('3-invalid-desktop');

  // One save of everything the form changed.
  await click(slotRow('door-1'));
  await fill('queue-edit-label', 'Restore the session');
  await click("id('review-dispatch-add')");
  await reach((s) => s.editor.reviews === 1 && s.editor.save, 'a valid edit');
  await editorShot('4-edited-desktop');
  await click("id('queue-edit-save')");
  await closed();
  const wanted = (s) => s.rows[0]?.name === 'Restore the session' && s.rows[0].priority === '5';
  await reach(wanted, 'the saved row');
  const saved = await stored('edit-1');
  assert.deepEqual(
    [saved.label, saved.priority, saved.slotId, [...saved.allowedSlots].sort()],
    ['Restore the session', 5, 'door-1', ['door-1', 'proof-1']],
  );
  assert.equal(saved.reviewSequence.length, 1);
  assert.deepEqual([saved.runner, saved.initialContext], ['codex', NOTE], 'the rest is untouched');
  await until(() => onDisk('edit-1')?.label === 'Restore the session', 'the queue file');
  await reload(ctx);
  await reach(wanted, 'the edit after a reload');
  await stopGateway();
  await startGateway();
  client = await new GatewayClient({
    url,
    credential: { token: ctx.token },
    timeout: 60_000,
  }).connect();
  await reload(ctx);
  await reach((s) => wanted(s) && /[1-9]\d* ready/.test(s.pill), 'after a restart', 60_000);
  await click(editButton('edit-1'));
  const again = await opened('Restore the session');
  assert.deepEqual(
    [again.editor.priority, again.editor.pin, again.editor.reviews],
    ['5', 'door-1', 1],
  );
  log('save, reload and restart');

  // Clearing: no pin, any slot, no reviews.
  await click(pinButton(''));
  await keys.press('ArrowRight');
  await reach((s) => s.editor.pin === 'door-1', 'an arrow key picks the next slot');
  await keys.press('ArrowLeft');
  await reach((s) => s.editor.pin === '', 'an arrow key picks no pin');
  await click(
    "all.find(e=>e.tagName==='SLOT-CHOICE-ROW'&&!e.dataset.slotId&&shown(e))?.shadowRoot.querySelector('.cand-id')",
  );
  await click("ids('review-dispatch-row')[0]&&named('BUTTON','Remove')");
  await reach((s) => !s.editor.reviews && !s.editor.allowed.length && s.editor.save, 'cleared');
  await click("id('queue-edit-save')");
  await closed();
  const cleared = await stored('edit-1');
  assert.deepEqual(
    [cleared.slotId, cleared.allowedSlots, cleared.reviewSequence],
    [undefined, null, undefined],
  );
  await client.call('dispatch.queue.update', { itemId: 'edit-1', allowedSlots: ['proof-1'] });
  log('clear');

  // What only the gateway can refuse is shown in the form, with the edit kept.
  await click(editButton('edit-3'));
  await opened('EDIT-3');
  await click(slotRow('proof-1'));
  await click(slotRow('door-2'));
  await fill('queue-edit-label', 'Kept');
  await click("id('queue-edit-save')");
  const refused = await reach((s) => s.editor?.error, 'the refusal');
  assert.match(refused.editor.error, /outside the declared workflow execution policy/);
  assert.equal(refused.editor.label, 'Kept');
  assert.equal((await stored('edit-3')).label, undefined, 'a refused save changes nothing');
  await editorShot('5-refused-desktop');
  await click("id('queue-edit-cancel')");
  await closed();
  log('refusal');

  // A save still under way when its editor is closed leaves the next item's editor alone.
  await click(editButton('edit-3'));
  await opened('EDIT-3');
  await fill('queue-edit-label', 'Saved late');
  holdGateway(true);
  try {
    await click("id('queue-edit-save')");
    await click("id('queue-edit-cancel')");
    await closed();
    await click(editButton('edit-4'));
    await opened('EDIT-4');
  } finally {
    holdGateway(false);
  }
  await reach((s) => s.rows.some((each) => each.name === 'Saved late'), 'the late save');
  assert.match((await drive.state()).editor?.title ?? '', /EDIT-4/, 'the next editor stays open');
  await click("id('queue-edit-cancel')");
  await closed();
  log('late save');

  // A source is saved as the exact commit or the branch that was typed. This one cannot be fetched,
  // so the gateway refuses both; what the page sent is read off its connection.
  const sent = [];
  await page.session.call('Network.enable');
  const stopReading = page.session.on('Network.webSocketFrameSent', ({ response }) => {
    if (!response.payloadData.includes('"dispatch.queue.update"')) return;
    sent.push(JSON.parse(response.payloadData).params.sourceSelections);
  });
  await click(editButton('edit-4'));
  await opened('EDIT-4');
  const commit = 'c'.repeat(40);
  for (const ref of [commit, 'feature/unlock']) {
    await fill('source-recipes-branch', ref);
    await click("id('queue-edit-save')");
    await until(() => sent.at(-1)?.[0].ref === ref, `${ref} sent`);
    await reach((s) => s.editor?.error && s.editor.save, 'the source refusal');
  }
  assert.deepEqual(sent, [
    [{ sourceId: 'recipes', selection: 'commit', ref: commit }],
    [{ sourceId: 'recipes', selection: 'branch', ref: 'feature/unlock' }],
  ]);
  stopReading();
  assert.equal(
    (await stored('edit-4')).sourceSelections,
    undefined,
    'a refused source is kept out',
  );
  await click("id('queue-edit-cancel')");
  await closed();
  log('sources');

  // Another client changes, then removes, the row under an open edit.
  await click(editButton('edit-4'));
  await opened('EDIT-4');
  await fill('queue-edit-label', 'Mine');
  await client.call('dispatch.queue.update', { itemId: 'edit-4', priority: 41 });
  await reach((s) => s.editor.moved && !s.editor.save && s.editor.label === 'Mine', 'a conflict');
  await click("id('queue-edit-reload')");
  await reach((s) => s.editor.priority === '41' && !s.editor.label, 'current values');
  await client.call('dispatch.queue.update', { itemId: 'edit-4', priority: 42 });
  await reach((s) => s.editor.priority === '42', 'an unedited form follows the row');
  await client.call('dispatch.queue.remove', { itemId: 'edit-4' });
  await reach((s) => /no longer queued/.test(s.editor.lock) && s.editor.save === null, 'gone');
  await click("id('queue-edit-cancel')");
  await closed();
  await click(editButton('edit-5'));
  await reach(
    (s) => /backlog item is gone/.test(s.editor?.lock) && s.editor.save === null,
    'orphan',
  );
  await keys.press('Escape');
  await closed();
  log('conflict and locks');

  // The row's own controls still work and never open the editor.
  await click(`${row('edit-2')}?.querySelector('.priority')`);
  await drive.read(`${row('edit-2')}.querySelector('.priority').select();`);
  await page.session.call('Input.insertText', { text: '2' });
  await keys.press('Tab');
  await reach((s) => s.rows[0].id === 'edit-2' && !s.editor, 'inline priority');
  await drag(ctx, 'edit-1', 'edit-2');
  await reach((s) => s.rows[0].id === 'edit-1' && !s.editor, 'drag to reorder');
  assert.equal((await stored('edit-1')).priority, 10, 'reordered on the gateway');
  await click(`${row('edit-5')}?.querySelector('[title="Remove from queue"]')`);
  await reach((s) => !s.rows.some((each) => each.id === 'edit-5') && !s.editor, 'removed with x');
  log('row controls');

  await resize(page, 390, 844, true);
  await visit(ctx, '#runs');
  await reach((s) => s.rows.length === 3, 'Upcoming Work on a phone');
  await shot('6-queue-phone');
  await click(`${row('edit-2')}?.querySelector('.label')`);
  await opened('EDIT-2');
  await editorShot('7-editor-phone');
  await click("id('review-dispatch-add')");
  await reach((s) => s.editor.reviews === 1, 'a review on a phone');
  await editorShot('8-reviews-phone');
  await click("id('queue-edit-cancel')");
  await closed();
  assert.equal((await stored('edit-2')).reviewSequence, undefined);
  await click(editButton('edit-2'));
  await opened('EDIT-2');
  await fill('queue-edit-label', 'From a phone');
  await click("id('queue-edit-save')");
  await closed();
  await reach((s) => s.rows.some((each) => each.name === 'From a phone'), 'saved from a phone');
  assert.equal((await stored('edit-2')).label, 'From a phone');
  await shot('9-saved-phone');
  client.close();
  log('phone');
  return { checked: 'desktop 1440x900 and phone 390x844' };
}

/** A real drag: the browser starts it from pointer moves, and the drop lands on the other row. */
async function drag({ page, drive }, from, to) {
  const { session } = page;
  const centre = (id, part) =>
    drive.read(`const b=${row(id)}.querySelector('${part}').getBoundingClientRect();
      return {x:b.left+b.width/2,y:b.top+b.height/2};`);
  const start = await centre(from, '.handle');
  const end = await centre(to, '.handle');
  await session.call('Input.setInterceptDrags', { enabled: true });
  let data;
  const stop = session.on('Input.dragIntercepted', (event) => (data = event.data));
  const mouse = (type, point) =>
    session.call('Input.dispatchMouseEvent', { type, ...point, button: 'left', buttons: 1 });
  await mouse('mousePressed', { ...start, clickCount: 1 });
  await mouse('mouseMoved', { x: start.x + 4, y: start.y + 4 });
  await mouse('mouseMoved', { x: start.x + 12, y: start.y + 12 });
  await until(() => data, 'the browser to start the drag');
  for (const type of ['dragEnter', 'dragOver', 'drop'])
    await session.call('Input.dispatchDragEvent', { type, ...end, data });
  await mouse('mouseReleased', { ...end, clickCount: 1 });
  stop();
  await session.call('Input.setInterceptDrags', { enabled: false });
}

await runProof(
  'apps/command-center/scripts/sessions-workbench-proof-fixture.mts',
  STATE,
  async (ctx) => {
    await resize(ctx.page, 1440, 900, false);
    return prove(ctx);
  },
  {
    built: true,
    slots: ['door-1', 'door-2'].map((id) => {
      const repo = at(id);
      mkdirSync(repo);
      return { id, enabled: true, session: id, project: 'proof-app', repo };
    }),
  },
);
