// Slot View end to end: the chat fills the page until the operator opens something, every kind of
// link in it opens a tab, and both gates are decided from the workbench. A private gateway, real
// native workers, real clicks and real reloads.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-slot-workbench.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results. WORKBENCH_PROOF_ONLY=links,gates,… runs parts.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

import { ALT, keyboard, META } from './lib/proof-keyboard.mjs';
import {
  env,
  fixture,
  log,
  open,
  reload,
  resize,
  runProof,
  temporary,
  tmux,
  until,
} from './lib/sessions-proof-stack.mjs';
import { pushDrops } from './drop-preview-proof-fixture.mjs';

const SLOTS = ['wb-chat', 'wb-ready', 'wb-review', 'wb-tmux'];
const farm = path.join(temporary, 'farm');
env.FARMSLOT_ROOT = farm;
env.FARMSLOT_PROJECTS_DIR = path.join(farm, 'projects');
env.WORKBENCH_PROOF_MACHINE = hostname();
const put = (file, text) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
// What the gateway looks for to accept FARMSLOT_ROOT.
for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json'])
  put(path.join(farm, marker), '');
put(
  path.join(farm, 'projects/workbench-proof/project.json'),
  JSON.stringify({
    name: 'workbench-proof',
    default_branch: 'main',
    runtime_dir: '.task',
    task_dir: '.task',
    hooks: {},
    resources: {
      'ios-sim': {
        type: 'device',
        platform: 'ios',
        label: 'Simulator',
        streamable: true,
        controllable: false,
        hooks: { health: 'true' },
      },
    },
  }),
);

// The fixture worker answers with its reply file, and edits two files, of which it commits one.
const worker = path.join(temporary, 'worker-codex');
const plain = readFileSync(path.join(fixture.cwd, 'codex'), 'utf8');
const answering = plain
  .replace('i<300;i++', 'i<1;i++')
  .replace(
    "delta:'x'",
    "delta:fs.existsSync('.reply.md')?fs.readFileSync('.reply.md','utf8'):'Ready.'",
  )
  .replace(
    'const complete=()=>{',
    `const complete=()=>{
   if(fs.existsSync('.reply.md')){
    for(const file of ['src/app.ts','src/committed.ts']) fs.appendFileSync(file,'// written by the turn\\n');
    require('node:child_process').execFileSync('git',['-c','user.name=p','-c','user.email=p@example.org','-c','commit.gpgsign=false','commit','-qm','turn','src/committed.ts']);
   }`,
  );
assert.notEqual(answering, plain);
writeFileSync(worker, answering, { mode: 0o700 });
env.WORKBENCH_PROOF_RUNNER = worker;

const STATE = `const view=all.find(e=>e.tagName==='SLOT-VIEW');
  const layout=id('workbench-layout');
  const tabs=ids('workbench-tab').map(e=>({kind:e.dataset.kind,ref:e.dataset.ref,active:e.getAttribute('aria-selected')==='true',pane:Number(e.closest('[data-pane]').dataset.pane)}));
  const name=t=>t.kind+(t.ref?':'+t.ref:'');
  const bodies=ids('workbench-body');
  // The text on screen, through the components inside.
  const deep=b=>walk(b).filter(e=>!e.children.length&&!/^(STYLE|SCRIPT)$/.test(e.tagName)&&shown(e)).map(text).filter(Boolean).join(' ');
  const chat=all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&shown(e));
  const dock=id('workbench')?.getBoundingClientRect();
  const viewer=bodies.map(b=>b.querySelector('code-viewer')).find(Boolean);
  return {slot:view?.slotId??'',run:view?._linkedRun?.id??'',live:Boolean(view?._isLive),
    position:layout?.dataset.position??'',tabs:tabs.map(name).join(' '),
    pane0:tabs.filter(t=>t.pane===0).map(t=>name(t)+(t.active?'*':'')).join(' '),
    pane1:tabs.filter(t=>t.pane===1).map(t=>name(t)+(t.active?'*':'')).join(' '),
    shows:tabs.filter(t=>t.active).map(name).join(' '),
    bodies:bodies.map(b=>deep(b).slice(0,600)).join('|'),
    caret:viewer?._editor?.getPosition()?.lineNumber??0,
    chat:chat?.session?.id??'',composer:ids('native-message').length===1,
    links:chat?[...chat.shadowRoot.querySelectorAll('a')].length:0,
    terminal:all.some(e=>e.tagName==='TERMINAL-VIEW'&&shown(e)&&!e.nativeWorker),
    gateCard:Boolean(id('slot-gate-card')),badge:text(id('slot-gate-badge')),
    gate:bodies.some(b=>b.querySelector('ready-workspace'))?'ready':bodies.some(b=>b.querySelector('review-workspace'))?'review':'',
    resolved:view?._linkedRun?.decisions?.map(d=>d.resolvedAction??'').join()??'',
    device:all.find(e=>e.tagName==='RESOURCE-GRID'&&shown(e))?.streams?.map(s=>s.resourceId).join()??'',
    readError:view?._workspaceReads?.error??'',
    drawer:Boolean(view?.querySelector('.sv-review-col')&&shown(view.querySelector('.sv-review-col'))),
    width:dock?Math.round(dock.width):0,height:dock?Math.round(dock.height):0};`;

const testid = (name) => `id(${JSON.stringify(name)})`;
const chatText = (label) =>
  `(all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&shown(e))?.shadowRoot&&[...walk(all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&shown(e)).shadowRoot)].filter(e=>/^(A|BUTTON|CODE)$/.test(e.tagName)&&e.textContent.trim()===${JSON.stringify(label)}&&shown(e)).at(-1))`;
const tabButton = (kind, ref = '') =>
  `ids('workbench-tab').find(e=>e.dataset.kind===${JSON.stringify(kind)}&&e.dataset.ref===${JSON.stringify(ref)})`;
const closeButton = (kind, ref = '') =>
  `${tabButton(kind, ref)}?.parentElement.querySelector('.wb-tab-close')`;

let ctx;
const goTo = (hash) => ctx.page.evaluate(`location.hash=${JSON.stringify(hash)}`);

/** The slot has its run and nothing about its workbench has moved for 700 ms. */
async function settled(slot) {
  let last;
  let since = 0;
  return ctx.drive.reach((s) => {
    const seen = [s.position, s.tabs, s.shows, s.badge, s.drawer, s.hash].join('|');
    if (s.slot !== slot || s.run !== ctx.runs[slot] || !s.live) return false;
    if (seen !== last) since = Date.now();
    last = seen;
    return Date.now() - since >= 700;
  }, `${slot} settled`);
}
const visit = async (slot, query = '') => {
  await open(ctx, `#slot/${slot}${query}`);
  return settled(slot);
};
const reloaded = async (slot) => {
  await reload(ctx);
  return settled(slot);
};
const shows = (tabs, label) =>
  ctx.drive.reach((s) => s.shows === tabs, label ?? `the workbench shows ${tabs}`);

/** Every slot opens on its chat, or its terminal, and nothing else. */
async function firstLook() {
  for (const slot of SLOTS) {
    const s = await visit(slot);
    assert.deepEqual(
      [s.position, s.tabs, s.drawer],
      ['closed', '', false],
      `${slot} opens nothing`,
    );
    assert.ok(!s.hash.includes('workbench'), `${slot} keeps its address: ${s.hash}`);
    const chat = slot !== 'wb-tmux';
    assert.equal(Boolean(s.chat), chat, `${slot} chat`);
    assert.equal(s.terminal, !chat, `${slot} terminal`);
    const gate = slot === 'wb-ready' || slot === 'wb-review';
    assert.deepEqual([s.gateCard, s.badge], [gate, gate ? '1' : ''], `${slot} gate card`);
    await ctx.drive.shot(`1-${slot}`);
  }
  log('first look');
}

const DIFF_COMMITTED = /^diff:.*committed\.ts/;

/** Asks the worker for a message with one link of every kind. */
async function askForLinks() {
  const { drive, keys, runs, drops } = ctx;
  put(
    path.join(temporary, 'wb-chat', '.reply.md'),
    [
      'Open `src/app.ts:42` or [the module](src/app.ts:7).',
      '',
      '[proof notes](#drops?drop=proof-notes) and [proof drop](farmslot://drops/' +
        `${drops['proof-text']}).`,
      '',
      `[step output](#run/${runs['wb-chat']}?step=monitor)`,
      '',
      '[live device](#slot/wb-chat?resource=ios-sim)',
      '',
      `[another run](#run/${runs['wb-ready']}?step=monitor)`,
    ].join('\n'),
  );
  await visit('wb-chat');
  await drive.reach((s) => s.composer, 'the composer');
  await drive.click(testid('native-message'));
  await keys.type('links please');
  await drive.click(testid('native-send'));
  await drive.reach((s) => s.links >= 5, 'the links', 20_000);
}

async function links() {
  const { drive } = ctx;
  await askForLinks();
  assert.equal((await settled('wb-chat')).position, 'closed', 'a message opens nothing');
  await drive.shot('2-chat-links');

  await drive.click(chatText('src/app.ts:42'));
  await shows('file:src/app.ts', 'a file link opens the file');
  await drive.reach((s) => s.caret === 42, 'at its line');
  await drive.shot('3-file');
  await drive.click(chatText('the module'));
  const again = await drive.reach((s) => s.caret === 7, 'the open file moves to the line');
  assert.equal(again.tabs, 'file:src/app.ts', 'and opens no second tab');

  await drive.click(chatText('proof notes'));
  await shows('drop:proof-notes', 'a drop link opens the drop');
  await drive.reach((s) => /first point/.test(s.bodies), 'its text');
  await drive.shot('4-drop');

  await drive.click(chatText('step output'));
  const step = await shows('run-step:monitor', 'a run link opens the step');
  assert.match(step.bodies, /Proof step output/);
  const evidence = await drive.read(`return id('slot-run-step-evidence')?.getAttribute('href')`);
  assert.match(evidence, new RegExp(`#run/${ctx.runs['wb-chat']}.*tab=evidence`));
  await drive.shot('5-run-step');

  await drive.click(chatText('live device'));
  await shows('device:ios-sim', 'a device link opens the device');
  await drive.reach((s) => s.device === 'ios-sim', 'and starts its stream');
  const asked = ctx.sent.filter(({ params }) => params?.resourceId === 'ios-sim');
  assert.ok(
    asked.length > 0,
    `no stream was asked for: ${[...new Set(ctx.sent.map((f) => f.method))]}`,
  );
  await drive.shot('6-device');

  await drive.click(inChat("e.tagName==='SUMMARY'&&e.parentElement.querySelector('.turn-files')"));
  await drive.click(changedFile('app.ts'));
  await drive.reach((s) => s.shows === 'diff:src/app.ts', 'a changed file opens its diff');
  await drive.reach((s) => /written by the turn/.test(s.bodies), 'with the change');
  await drive.shot('7-diff');
  await drive.click(changedFile('committed.ts'));
  await drive.reach((s) => DIFF_COMMITTED.test(s.shows), 'a committed one opens its branch diff');

  await drive.click(chatText('the module'));
  const before = await shows('file:src/app.ts', 'a file link shows the text again');
  assert.equal(before.position, 'side');
  await drive.click(chatText('proof notes'), ALT);
  const kept = await shows('drop:proof-notes', 'Alt+click on an open item shows it');
  assert.equal(kept.tabs, before.tabs, 'without a second tab');
  assert.equal(kept.position, 'side', 'or another pane');

  await drive.click(chatText('proof drop'), ALT);
  const split = await drive.reach((s) => s.position === 'split', 'Alt+click opens the other pane');
  assert.equal(split.pane1, `drop:${ctx.drops['proof-text']}*`);
  assert.equal(split.pane0.replace('*', ''), before.tabs);
  await drive.shot('8-split');
  await drive.click(testid('workbench-position-side'));
  const merged = await drive.reach((s) => s.position === 'side', 'split ends');
  assert.deepEqual(
    merged.tabs.split(' ').sort(),
    split.tabs.split(' ').sort(),
    'no tab was closed',
  );

  // A link to another run is no item of this slot: the browser follows it, in its own tab.
  assert.equal(await drive.read(`return ${chatText('another run')}.target`), '_blank');
  await drive.click(chatText('another run'));
  assert.equal((await settled('wb-chat')).tabs, merged.tabs, 'and the workbench stays');
  log('links');
}
const inChat = (test) =>
  `[...walk(all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&shown(e)).shadowRoot)].filter(e=>shown(e)&&${test}).at(-1)`;
const changedFile = (name) =>
  inChat(`e.tagName==='BUTTON'&&e.textContent.includes(${JSON.stringify(name)})`);

/** Every position is kept through reloads and other pages, per screen; tabs are per slot. */
async function positions() {
  const { drive } = ctx;
  await visit('wb-chat');
  await drive.click(testid('slot-tool-files'));
  await drive.reach((s) => s.shows.startsWith('files'), 'Files opens');
  for (const position of ['top', 'split', 'side']) {
    await drive.click(testid(`workbench-position-${position}`));
    const chosen = await drive.reach((s) => s.position === position, position);
    const after = await reloaded('wb-chat');
    assert.deepEqual([after.position, after.tabs], [position, chosen.tabs], `${position} reloads`);
    await goTo('#runs');
    await drive.reach((s) => !s.slot, 'Runs');
    await goTo('#slot/wb-chat');
    const back = await settled('wb-chat');
    assert.deepEqual([back.position, back.tabs], [position, chosen.tabs], `${position} returns`);
    await drive.shot(`9-${position}`);
  }
  await goTo('#slot/wb-tmux');
  const other = await settled('wb-tmux');
  assert.deepEqual([other.position, other.tabs], ['closed', ''], 'another slot has its own tabs');

  await visit('wb-chat');
  const wide = (await drive.state()).width;
  await drag(`id('workbench-layout').querySelector('[role=separator]')`, -160, 0);
  const wider = await drive.reach((s) => s.width > wide + 100, 'the divider widens it');
  assert.ok(
    Math.abs((await reloaded('wb-chat')).width - wider.width) <= 2,
    'the size survives a reload',
  );
  const { tabs } = await drive.state();
  await drive.click(testid('workbench-close'));
  await drive.reach((s) => s.position === 'closed', 'closes');
  assert.equal((await reloaded('wb-chat')).position, 'closed', 'closed reloads');
  await drive.click(testid('slot-workbench-toggle'));
  assert.equal((await drive.reach((s) => s.position === 'side', 'opens again')).tabs, tabs);
  log('positions');
}

async function drag(find, dx, dy) {
  const { page, drive } = ctx;
  const { x, y } = await drive.read(
    `const b=${find}.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}`,
  );
  const send = (type, px, py, extra = {}) =>
    page.session.call('Input.dispatchMouseEvent', { type, x: px, y: py, button: 'left', ...extra });
  await send('mousePressed', x, y, { clickCount: 1 });
  for (const part of [0.3, 0.6, 1])
    await send('mouseMoved', x + dx * part, y + dy * part, { buttons: 1 });
  await send('mouseReleased', x + dx, y + dy, { clickCount: 1 });
}

/** A shared address opens its item for one visit; the operator's own tabs come back. */
async function addresses() {
  const { drive } = ctx;
  await visit('wb-tmux');
  await drive.click(testid('slot-tool-changes'));
  await shows('changes');
  await goTo('#slot/wb-tmux?file=README.md');
  const named = await drive.reach((s) => s.shows === 'file:README.md', 'the address opens it');
  assert.equal(named.tabs, 'changes file:README.md');
  await goTo('#slot/wb-tmux');
  assert.equal((await settled('wb-tmux')).tabs, 'changes', 'nothing of it was saved');

  await visit('wb-tmux', '?drop=proof-notes&workbench=top');
  await drive.reach((s) => s.position === 'top' && s.shows === 'drop:proof-notes', 'top for now');
  await visit('wb-tmux');
  const own = await drive.state();
  assert.deepEqual([own.position, own.tabs], ['side', 'changes'], 'the own position is back');
  const closed = await visit('wb-tmux', '?workbench=closed');
  assert.equal(closed.position, 'closed', 'an address can close it');
  assert.equal((await visit('wb-tmux')).position, 'side', 'for that visit');

  await visit('wb-tmux', '?resource=ios-sim&workbench=split');
  await drive.click(tabButton('changes'));
  await drive.reach((s) => s.shows.startsWith('changes'), 'the operator chose a tab');
  assert.match((await visit('wb-tmux')).tabs, /device:ios-sim/, 'their change keeps the visit');

  await drive.click(closeButton('device', 'ios-sim'));
  await drive.reach((s) => s.tabs === 'changes', 'closes one tab');
  await drive.click(testid('workbench-position-side'));
  await drive.click(closeButton('changes'));
  await drive.reach((s) => s.position === 'closed' && !s.tabs, 'the last tab closes it');
  log('addresses');
}

/** Quick Open and a run step use the same tabs. */
async function otherWays() {
  const { drive, keys } = ctx;
  await visit('wb-tmux');
  await keys.press('p', META);
  await until(() => drive.read(`return Boolean(id('file-quick-open'))`), 'Quick Open');
  await keys.type('committed');
  await until(
    () => drive.read(`return Boolean(id('file-quick-open')?.querySelector('.row'))`),
    'a match',
  );
  await keys.press('Enter');
  await shows('file:src/committed.ts', 'Quick Open opens a tab');
  await drive.click("document.querySelector('.sv-run-bar')");
  const bar = `(()=>{const p=document.querySelector('run-pipeline');return p&&[...walk(p.shadowRoot??p)].find(e=>shown(e)&&!e.children.length&&e.textContent.trim().toLowerCase().includes('monitor'))})()`;
  await drive.click(bar, ALT);
  const step = await drive.reach((s) => s.pane1 === 'run-step:monitor*', 'a step, other pane');
  assert.equal(step.position, 'split');
  await drive.click(testid('workbench-position-side'));
  await drive.reach((s) => s.position === 'side', 'one pane');
  log('other ways');
}

/** A waiting gate shows a card and a count, and is decided in its tab. */
async function gates() {
  const { call, drive, runs } = ctx;
  for (const [slot, kind, action, label] of [
    ['wb-ready', 'ready', 'hold', 'Hold'],
    ['wb-review', 'review', 'dismiss', 'Dismiss'],
  ]) {
    const waiting = await visit(slot);
    assert.deepEqual([waiting.position, waiting.gateCard, waiting.badge], ['closed', true, '1']);
    await drive.click(testid('slot-gate-open'));
    const opened = await drive.reach((s) => s.gate === kind, `the ${kind} gate opens`);
    assert.equal(opened.shows, 'gate');
    assert.equal((await reloaded(slot)).gate, kind, 'and survives a reload');
    await drive.shot(`10-${kind}-gate`);
    if (kind === 'ready') await drive.click("document.querySelector('ready-workspace summary')");
    const button = `(()=>{const b=all.find(e=>e.tagName==='${kind.toUpperCase()}-WORKSPACE');return [...walk(b.shadowRoot??b)].filter(e=>e.tagName==='BUTTON'&&shown(e)&&(e.textContent.trim().startsWith('${label}')||/confirm/i.test(e.textContent))).at(0)})()`;
    const decided = async () =>
      (await call('run.get', { runId: runs[slot] })).run.decisions[0].resolvedAction;
    await drive.click(button);
    if (!(await until(decided, 'decided', 1_500).catch(() => ''))) await drive.click(button);
    assert.equal(await until(decided, `the ${kind} gate is decided`), action);
    const after = await drive.reach((s) => !s.gateCard && !s.badge, 'the card goes');
    assert.equal(after.shows, 'gate', 'the tab stays until the operator closes it');
    await drive.shot(`11-${kind}-decided`);
    log(`${kind} gate decided`);
  }
}

/** On a phone the workbench covers the chat, and closing it gives the chat back. */
async function phone() {
  const { page, drive } = ctx;
  await resize(page, 390, 844, true);
  const first = await visit('wb-chat', '?workbench=closed');
  assert.ok(first.chat && first.position === 'closed', 'the chat fills the phone');
  await drive.shot('12-phone-chat');
  await goTo('#slot/wb-chat?file=src%2Fapp.ts');
  const file = await drive.reach((s) => s.shows === 'file:src/app.ts', 'the file covers it');
  assert.ok(file.width >= 310, `all the width beside the rail: ${file.width}`);
  await drive.reach((s) => /changed by the worker/.test(s.bodies), 'with its text');
  await drive.shot('13-phone-file');
  await drive.click(testid('workbench-close'));
  await drive.reach((s) => s.position === 'closed' && s.composer, 'and gives the chat back');
  await resize(page, 1600, 1000, false);
  log('phone');
}

const PARTS = { firstLook, links, positions, addresses, otherWays, gates, phone };

async function prove({ client, call, page, drive, runs }) {
  const sent = [];
  await page.session.call('Network.enable');
  page.session.on('Network.webSocketFrameSent', (event) => {
    const frame = event.response.payloadData;
    if (frame.startsWith('{')) sent.push(JSON.parse(frame));
  });
  for (const slot of SLOTS) tmux('new-session', '-d', '-s', slot, 'sleep 600');
  await resize(page, 1600, 1000, false);
  const drops = await pushDrops(client);
  ctx = { call, page, drive, runs, sent, drops, keys: keyboard(page) };
  const only = process.env.WORKBENCH_PROOF_ONLY?.split(',') ?? Object.keys(PARTS);
  for (const part of only) await PARTS[part]();
  return { checked: only };
}

await runProof('apps/command-center/scripts/slot-workbench-proof-fixture.mts', STATE, prove, {
  slots: SLOTS.map((id) => ({
    id,
    enabled: true,
    session: id,
    project: 'workbench-proof',
    platform: 'ios',
    repo: path.join(temporary, id),
    resources: { 'ios-sim': { simulator: 'proof-sim' } },
  })),
});
