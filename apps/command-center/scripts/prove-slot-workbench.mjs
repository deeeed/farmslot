// Slot View end to end. IDE mode, which every operator starts in: files, lists and the chat side by
// side. Then Chat mode, chosen in the header: the chat fills the page until the operator opens
// something, every kind of link in it opens a tab, and both gates are decided from the workbench.
// A private gateway, real native workers, real clicks and real reloads.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-slot-workbench.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results. WORKBENCH_PROOF_ONLY=ide,links,gates,… runs parts.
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
import { proveIde, STATE } from './lib/slot-ide-proof.mjs';
import {
  changedFile,
  chatText,
  clickTerminalText,
  closeButton,
  drag,
  inChat,
  quickOpen,
  tabButton,
  testid,
} from './lib/slot-workbench-page.mjs';
import { pushDrops } from './drop-preview-proof-fixture.mjs';

const SLOTS = ['wb-chat', 'wb-ready', 'wb-review', 'wb-ready-phone', 'wb-review-phone', 'wb-tmux'];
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

let ctx;
const goTo = (hash) => ctx.page.evaluate(`location.hash=${JSON.stringify(hash)}`);

/** The slot has its run and nothing about its workbench has moved for 700 ms. */
async function settled(slot) {
  let last;
  let since = 0;
  return ctx.drive.reach((s) => {
    const seen = [s.position, s.tabs, s.shows, s.badge, s.hash, JSON.stringify(s.ide)].join('|');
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
    assert.deepEqual([s.position, s.tabs], ['closed', ''], `${slot} opens nothing`);
    assert.ok(!s.hash.includes('workbench'), `${slot} keeps its address: ${s.hash}`);
    const chat = slot !== 'wb-tmux';
    await ctx.drive.reach(
      (now) => Boolean(now.chat) === chat && now.terminal === !chat,
      `${slot} ${chat ? 'chat' : 'terminal'}`,
    );
    const gate = slot.startsWith('wb-re');
    assert.deepEqual([s.gateCard, s.badge], [gate, gate ? '1' : ''], `${slot} gate card`);
    await ctx.drive.shot(`1-${slot}`);
  }
  log('first look');
}

const DIFF_COMMITTED = /^diff:.*committed\.ts/;

/** Asks the worker for a message with one link of every kind. */
async function askForLinks(query = '?sidebarWidth=300&projects=workbench-proof') {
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
  // Shell state that every link inherits: a resized sidebar and a project filter.
  await visit('wb-chat', query);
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
  assert.ok(split.heights.length === 2 && split.heights.every((height) => height > 200), 'both');
  await drag(ctx, `id('workbench').querySelector('[role=separator]')`, 0, 150);
  await drive.reach((s) => s.heights[0] > split.heights[0] + 100, 'the inner divider moves');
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
  // The new tab is in front, and a tab behind another one reads less.
  await ctx.page.session.call('Page.bringToFront');
  assert.equal((await settled('wb-chat')).tabs, merged.tabs, 'and the workbench stays');
  log('links');
}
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
  await drag(ctx, `id('workbench-layout').querySelector('[role=separator]')`, -160, 0);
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
  await drive.read(`${tabButton('changes')}.focus()`);
  await ctx.keys.press('Delete');
  await drive.reach((s) => s.position === 'closed' && !s.tabs, 'the last tab closes it');
  await until(
    () => drive.read(`return document.activeElement===${testid('slot-workbench-toggle')}`),
    'the focus on what opens it again',
  );
  log('addresses');
}

/** Paths in a plain terminal, Quick Open and a run step use the same tabs. */
async function otherWays() {
  const { drive, keys } = ctx;
  await visit('wb-tmux');
  await clickTerminalText(ctx, 'src/app.ts:42', ALT);
  const beside = await drive.reach((s) => s.pane1 === 'file:src/app.ts*', 'a terminal path');
  assert.deepEqual([beside.position, beside.pane0], ['split', 'files*'], 'in the other pane');
  await drive.reach((s) => s.caret === 42, 'at its line');
  await drive.shot('14-terminal-link');
  await drive.click(testid('workbench-position-side'));
  await drive.reach((s) => s.position === 'side' && s.shows === 'file:src/app.ts', 'one pane');
  await quickOpen(ctx, 'committed');
  await keys.press('Enter');
  await shows('file:src/committed.ts', 'Quick Open opens a tab');
  await drive.click("document.querySelector('.sv-run-bar')");
  const bar = `(()=>{const p=document.querySelector('run-pipeline');return p&&[...walk(p.shadowRoot??p)].find(e=>shown(e)&&!e.children.length&&e.textContent.trim().toLowerCase().includes('monitor'))})()`;
  await drive.click(bar, ALT);
  const step = await drive.reach((s) => s.pane1 === 'run-step:monitor*', 'a step, other pane');
  assert.equal(step.position, 'split');
  // Closing the only tab of a pane from the keyboard leaves the focus on the other pane's tab.
  await drive.read(`${tabButton('run-step', 'monitor')}.focus()`);
  await keys.press('Delete');
  await drive.reach((s) => !s.tabs.includes('run-step'), 'Delete closes the step');
  await until(
    () => drive.read(`return document.activeElement?.matches('[role=tab][aria-selected=true]')`),
    'the focus on the tab that is left',
  );
  await drive.click(testid('workbench-position-side'));
  await drive.reach((s) => s.position === 'side', 'one pane');
  log('other ways');
}

/** The working copy beside its committed version: a save writes what was typed, over the disk. */
async function editing() {
  const { drive, keys, page } = ctx;
  const file = path.join(temporary, 'wb-tmux', 'src/committed.ts');
  const disk = readFileSync(file, 'utf8').replace('// committed on the branch', '// on the disk');
  writeFileSync(file, disk);
  // Another part may have left the file open.
  if ((await visit('wb-tmux')).tabs.includes('file:src/committed.ts'))
    await drive.click(closeButton('file', 'src/committed.ts'));
  await drive.click(testid('slot-tool-branch'));
  await drive.click(
    `[...walk(all.find(e=>e.tagName==='BRANCH-CHANGED-FILES').shadowRoot)].filter(e=>shown(e)&&!e.children.length&&e.textContent.trim()==='committed.ts').at(-1)`,
  );
  await drive.reach((s) => DIFF_COMMITTED.test(s.shows), 'the committed change');
  await drive.click("document.querySelector('.sv-mode-toggle')");
  await drive.reach((s) => /committed on the branch/.test(s.bodies), 'the committed file');
  await quickOpen(ctx, 'committed');
  await keys.press('Enter', META);
  await drive.reach((s) => s.pane1 === 'file:src/committed.ts*', 'the working copy beside it');
  await drive.reach((s) => /on the disk/.test(s.bodies), 'its own text');
  await drive.shot('15-two-versions');
  await drive.click(
    `ids('workbench-body').find(e=>e.dataset.tab==='file:src/committed.ts').querySelector('code-viewer')`,
  );
  await page.session.call('Input.insertText', { text: '/*typed*/' });
  await keys.press('s', META);
  const saved = await until(() => {
    const now = readFileSync(file, 'utf8');
    return now === disk ? '' : now;
  }, 'the save');
  assert.ok(saved.includes('/*typed*/'), 'what was typed');
  assert.equal(saved.replace('/*typed*/', ''), disk, 'over the file on the disk');
  log('editing');
}

/** A waiting gate shows a card and a count, and is decided in its tab. */
async function gates(slots = '', shot = '10') {
  const { call, drive, runs } = ctx;
  for (const [kind, action, label] of [
    ['ready', 'hold', 'Hold'],
    ['review', 'dismiss', 'Dismiss'],
  ]) {
    const slot = `wb-${kind}${slots}`;
    const waiting = await visit(slot);
    assert.deepEqual([waiting.position, waiting.gateCard, waiting.badge], ['closed', true, '1']);
    await drive.click(testid('slot-gate-open'));
    const opened = await drive.reach((s) => s.gate === kind, `the ${kind} gate opens`);
    assert.equal(opened.shows, 'gate');
    assert.equal((await reloaded(slot)).gate, kind, 'and survives a reload');
    await drive.shot(`${shot}-${kind}-gate`);
    if (kind === 'ready') await drive.click("document.querySelector('ready-workspace summary')");
    const button = `(()=>{const b=all.find(e=>e.tagName==='${kind.toUpperCase()}-WORKSPACE');return [...walk(b.shadowRoot??b)].filter(e=>e.tagName==='BUTTON'&&shown(e)&&(e.textContent.trim().startsWith('${label}')||/confirm/i.test(e.textContent))).at(0)})()`;
    const decided = async () =>
      (await call('run.get', { runId: runs[slot] })).run.decisions[0].resolvedAction;
    await drive.click(button);
    if (!(await until(decided, 'decided', 1_500).catch(() => ''))) await drive.click(button);
    assert.equal(await until(decided, `the ${kind} gate is decided`), action);
    const after = await drive.reach((s) => !s.gateCard && !s.badge, 'the card goes');
    assert.equal(after.shows, 'gate', 'the tab stays until the operator closes it');
    await drive.shot(`${shot}-${kind}-decided`);
    log(`${slot} decided`);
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
  log('phone');
  await linkKinds();
  await gates('-phone', '16-phone');
  await resize(page, 1600, 1000, false);
}

/** On a phone each kind of link covers the chat with its item. */
async function linkKinds() {
  const { drive } = ctx;
  await askForLinks();
  const changed = "e.tagName==='SUMMARY'&&e.parentElement.querySelector('.turn-files')";
  for (const [find, shown] of [
    [chatText('src/app.ts:42'), /^file:src\/app\.ts$/],
    [chatText('proof notes'), /^drop:proof-notes$/],
    [chatText('step output'), /^run-step:monitor$/],
    [chatText('live device'), /^device:ios-sim$/],
    [changedFile('app.ts'), /^diff:src\/app\.ts$/],
  ]) {
    if (shown.source.includes('diff')) await drive.click(inChat(changed));
    await drive.click(find);
    const item = await drive.reach((s) => shown.test(s.shows), `${shown} on a phone`);
    assert.ok(!item.composer && item.width >= 310, `it covers the chat: ${item.width}`);
    await drive.click(testid('workbench-close'));
    await drive.reach((s) => s.position === 'closed' && s.composer, 'the chat is back');
  }
  log('phone links');
}

/** The layout an operator who chose nothing sees. The other parts are about Chat mode. */
async function ide() {
  await proveIde(ctx, { visit, reloaded, settled, askForLinks, goTo, log });
}

async function chooseChatMode() {
  await visit('wb-tmux');
  await ctx.drive.click(testid('slot-mode-chat'));
  await ctx.drive.reach((s) => !s.ide, 'Chat mode');
}

const PARTS = { ide, firstLook, links, positions, addresses, otherWays, editing, gates, phone };

async function prove({ client, call, page, drive, runs }) {
  const sent = [];
  await page.session.call('Network.enable');
  page.session.on('Network.webSocketFrameSent', (event) => {
    const frame = event.response.payloadData;
    if (frame.startsWith('{')) sent.push(JSON.parse(frame));
  });
  for (const slot of SLOTS)
    tmux('new-session', '-d', '-s', slot, "printf 'Edited src/app.ts:42\\n'; exec sleep 600");
  await resize(page, 1600, 1000, false);
  const drops = await pushDrops(client);
  ctx = { call, page, drive, runs, sent, drops, keys: keyboard(page) };
  const only = process.env.WORKBENCH_PROOF_ONLY?.split(',') ?? Object.keys(PARTS);
  if (only.includes('ide')) await ide();
  if (only.some((part) => part !== 'ide')) await chooseChatMode();
  for (const part of only) if (part !== 'ide') await PARTS[part]();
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
