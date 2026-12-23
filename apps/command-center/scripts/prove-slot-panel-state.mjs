// Panels stay as the operator left them, end to end: a private gateway with a busy slot and a slot
// at its ready gate, two native chats, real clicks and real reloads. Saving is also broken on
// purpose once, and the reload check must then fail.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-slot-panel-state.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

import {
  env,
  log,
  open,
  reload,
  resize,
  runProof,
  temporary,
  until,
} from './lib/sessions-proof-stack.mjs';

// Slot status lives in the farm root; this one is thrown away with the proof.
env.FARMSLOT_ROOT = path.join(temporary, 'farm');
// What the gateway looks for to accept FARMSLOT_ROOT.
for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json']) {
  mkdirSync(path.dirname(path.join(env.FARMSLOT_ROOT, marker)), { recursive: true });
  writeFileSync(path.join(env.FARMSLOT_ROOT, marker), '');
}
env.PANEL_PROOF_MACHINE = hostname();

const STATE = `const view=all.find(e=>e.tagName==='SLOT-VIEW');
  const has=s=>{const e=view?.querySelector(s);return Boolean(e&&shown(e));};
  return {slot:view?.slotId??'',lifecycle:view?._slot?.lifecycle??'',run:view?._linkedRun?.id??'',
    urlReady:Boolean(view?._fileUrlReady),
    editor:has('.sv-task-panel-col')||Boolean(all.find(e=>e.title==='Open task progress'&&shown(e))),
    panels:[has('.sv-stream-col')&&'streams',has('.sv-task-panel-col')&&'task',has('.sv-run-bar')&&text(view.querySelector('.sv-run-bar')).endsWith('\\u25BE')&&'run',
      has('.sv-review-col')&&'review'].filter(Boolean).join(),
    badge:text(view?.querySelector('[data-testid="slot-gate-badge"]')),
    gateShown:all.some(e=>e.tagName==='READY-WORKSPACE'&&shown(e)),
    chat:ids('native-message').length===1,workspace:all.some(e=>e.tagName==='NATIVE-WORKSPACE'&&shown(e)),
    chatId:all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&!e.compact)?.session?.id??''};`;

const byTitle = (title) => `all.find(e=>e.title===${JSON.stringify(title)}&&shown(e))`;
const OPEN_TASK = byTitle('Open task progress');
const CLOSE_TASK = "document.querySelector('.sv-task-panel-col .sv-task-panel-close')";
const RUN_BAR = "document.querySelector('.sv-run-bar')";
const OPEN_GATE = byTitle('Open ready workspace');
const CLOSE_GATE =
  "[...document.querySelectorAll('.sv-review-header .sv-task-panel-close')].find(e=>e.textContent.trim()==='\\u00d7')";
const MAXIMIZE_GATE = "document.querySelector('.sv-review-header [title=Maximize]')";
const WORKSPACE = "id('native-workspace-toggle')";

/** The slot has its run, and its panels have not moved for 700 ms. */
async function settled(drive, slot, run) {
  let last;
  let since = 0;
  return drive.reach((s) => {
    const seen = `${s.panels}|${s.badge}|${s.hash}`;
    if (s.slot !== slot || s.run !== run || !s.urlReady) return false;
    if (seen !== last) since = Date.now();
    last = seen;
    return Date.now() - since >= 700;
  }, `${slot} settled`);
}

async function proveSlots({ page, drive, runs }, chat) {
  const { click, reach, shot } = drive;
  const goTo = (hash) => page.evaluate(`location.hash=${JSON.stringify(hash)}`);
  const busy = () => settled(drive, 'panel-busy', runs.busy);
  const gate = () => settled(drive, 'panel-gate', runs.gate);

  await open({ page }, '#slot/panel-busy');
  const first = await busy();
  assert.deepEqual([first.lifecycle, first.panels], ['busy', ''], 'a busy slot opens nothing');
  await click(OPEN_TASK);
  await reach((s) => s.panels === 'task', 'Task opens');
  await click(RUN_BAR);
  await reach((s) => s.panels === 'task,run', 'run steps open');
  await reload({ page });
  assert.equal((await busy()).panels, 'task,run', 'open panels survive a reload');
  await shot('1-open-after-reload');

  await click(CLOSE_TASK);
  await reach((s) => s.panels === 'run', 'Task closes');
  await goTo('#runs');
  await reach((s) => !s.slot, 'Runs');
  await goTo(`#native?sessionId=${chat.id}&executionNodeId=local`);
  await reach((s) => s.chatId === chat.id, 'Session Detail');
  await goTo('#slot/panel-busy');
  assert.equal((await busy()).panels, 'run', 'Task stays closed after Runs and #native');
  await reload({ page });
  assert.equal((await busy()).panels, 'run', 'Task stays closed after a reload');
  await shot('2-task-closed-after-reload');
  log('busy slot');

  await goTo('#slot/panel-gate');
  const waiting = await gate();
  assert.deepEqual([waiting.panels, waiting.badge], ['', '1'], 'a gate shows a count only');
  await shot('3-gate-badge');
  await open({ page }, `#slot/panel-gate?runId=${runs.gate}`);
  assert.equal((await gate()).panels, '', 'a run link opens nothing');
  await click(OPEN_GATE);
  await reach((s) => s.panels === 'review' && s.gateShown && !s.badge, 'the gate opens');
  await reload({ page });
  assert.equal((await gate()).panels, 'review', 'an opened gate survives a reload');
  await shot('4-gate-open');
  await click(CLOSE_GATE);
  await reach((s) => s.panels === '', 'the gate closes');
  await reload({ page });
  assert.equal((await gate()).panels, '', 'a closed gate survives a reload');

  await open({ page }, '#slot/panel-gate?reviewDrawer=recipe');
  assert.equal((await gate()).panels, 'review', 'a drawer link opens the drawer');
  await goTo('#slot/panel-gate');
  assert.equal((await gate()).panels, '', 'and saves nothing');
  await open({ page }, '#slot/panel-gate?reviewDrawer=recipe');
  await gate();
  await click(CLOSE_GATE);
  const closed = await reach((s) => s.panels === '' && !s.hash.includes('reviewDrawer'), 'closes');
  assert.ok(!closed.hash.includes('recipe'), closed.hash);
  await reload({ page });
  assert.equal((await gate()).panels, '', 'closing beats the link on reload');
  await goTo('#slot/panel-busy');
  assert.equal((await busy()).panels, 'run', 'the other slot kept its own panels');

  await goTo('#slot/panel-gate?reviewDrawer=primary');
  assert.equal((await gate()).panels, 'review', 'a link to the gate itself opens it too');
  await click(MAXIMIZE_GATE);
  await reach((s) => !s.editor, 'the maximized gate covers the editor');
  await goTo('#slot/panel-busy?reviewDrawer=recipe');
  const both = await busy();
  assert.deepEqual(
    [both.panels, both.editor],
    ['run,review', true],
    'only that drawer was maximized',
  );
  await page.evaluate('history.back()');
  assert.equal((await gate()).editor, true, 'Back shows the gate beside the editor');
  await click(MAXIMIZE_GATE);
  await reach((s) => !s.editor, 'the maximized gate covers the editor');
  await page.evaluate('history.back()');
  const back = await busy();
  assert.deepEqual([back.panels, back.editor], ['run', true], 'the next slot has its editor');

  await open({ page }, '#slot/panel-busy?resource=metro');
  assert.equal((await busy()).panels, 'streams,run', 'a resource link opens the streams');
  await goTo('#slot/panel-busy');
  assert.equal((await busy()).panels, 'run', 'and saves nothing');
  log('gate slot');
}

async function proveSessions({ page, drive }, [alpha, beta]) {
  const { click, reach, shot } = drive;
  const at = (chat, query = '') => `#native?sessionId=${chat.id}&executionNodeId=local${query}`;
  const showing = async (chat, workspace, label) => {
    let since = 0;
    return reach((s) => {
      if (s.chatId !== chat.id || !s.chat || s.workspace !== workspace) since = 0;
      else since ||= Date.now();
      return since && Date.now() - since >= 700;
    }, label);
  };
  await open({ page }, at(alpha));
  await showing(alpha, false, 'Workspace starts closed');
  await click(WORKSPACE);
  await showing(alpha, true, 'Workspace opens');
  await reload({ page });
  await showing(alpha, true, 'Workspace stays open after a reload');
  await shot('5-workspace-after-reload');
  await page.evaluate(`location.hash=${JSON.stringify(at(beta))}`);
  await showing(beta, false, 'another session has its own state');
  await page.evaluate(`location.hash=${JSON.stringify(at(alpha))}`);
  await showing(alpha, true, 'back in the first session');
  await click(WORKSPACE);
  await showing(alpha, false, 'Workspace closes');
  await reload({ page });
  await showing(alpha, false, 'Workspace stays closed after a reload');

  await open({ page }, at(beta, '&nativeFile=README.md'));
  await showing(beta, true, 'a file link opens Workspace');
  await click(WORKSPACE);
  const closed = await showing(beta, false, 'and it can be closed');
  assert.ok(!closed.hash.includes('nativeFile'), closed.hash);
  await reload({ page });
  await showing(beta, false, 'closing beats the link on reload');
  await click(WORKSPACE);
  await showing(beta, true, 'Workspace opens again');

  await click(WORKSPACE);
  await showing(beta, false, 'closed again');
  await open({ page }, at(alpha));
  await showing(alpha, false, 'alpha was left closed');
  const goTo = (hash) => page.evaluate(`location.hash=${JSON.stringify(hash)}`);
  await goTo(at(alpha, '&nativeFile=README.md'));
  await showing(alpha, true, 'a file link within the session opens Workspace');
  await page.evaluate('history.back()');
  await showing(alpha, false, 'and Back closes it');
  await page.evaluate('history.forward()');
  await showing(alpha, true, 'and Forward opens it');
  await open({ page }, at(alpha));
  await showing(alpha, false, 'none of it was saved');
  log('sessions');
}

/** With saving cut, the panel must be closed again after the reload. */
async function breakSaving({ page, drive, runs }) {
  await open({ page }, '#slot/panel-busy');
  await settled(drive, 'panel-busy', runs.busy);
  await page.evaluate(`(()=>{const set=Storage.prototype.setItem;
    Storage.prototype.setItem=function(k,v){if(!k.startsWith('farmslot:workbench:'))set.call(this,k,v);};})()`);
  await drive.click(OPEN_TASK);
  await drive.reach((s) => s.panels === 'task,run', 'Task opens');
  await reload({ page });
  assert.equal((await settled(drive, 'panel-busy', runs.busy)).panels, 'run', 'nothing was saved');
  log('broken saving is noticed');
}

async function prove({ create, page, drive, runs }) {
  await resize(page, 1600, 1000, false);
  const chats = [];
  for (const name of ['panel-alpha', 'panel-beta'])
    chats.push((await until(() => create({ name }), name, 90_000)).session);
  await proveSlots({ page, drive, runs }, chats[0]);
  await proveSessions({ page, drive }, chats);
  await breakSaving({ page, drive, runs });
  return { checked: ['busy slot', 'gate slot', 'sessions', 'broken saving'] };
}

await runProof('apps/command-center/scripts/slot-panel-state-proof-fixture.mts', STATE, prove, {
  slots: ['panel-busy', 'panel-gate'].map((id) => ({
    id,
    enabled: true,
    session: id,
    repo: path.join(temporary, id),
  })),
});
