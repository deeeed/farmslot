// Slot View end to end: files, lists and the chat side by side, the chat docked on every side, and
// beside the widest app sidebar. Every kind of link in the chat opens in the slot, never in a
// Workspace of the chat's own, and both gates are decided in the panel.
// A private gateway, real native workers, real clicks and real reloads.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-slot-workbench.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results. WORKBENCH_PROOF_ONLY=docks,room,files,… runs parts.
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
import { dockParts } from './lib/slot-dock-proof.mjs';
import { ideParts } from './lib/slot-ide-proof.mjs';
import {
  activity,
  changedFile,
  chatText,
  inChat,
  quickOpen,
  STATE,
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
    const seen = [s.badge, s.hash, JSON.stringify(s.ide)].join('|');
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
const ide = (check, label) => ctx.drive.reach((s) => s.ide && check(s.ide, s), label);

/** Asks the worker for a message with one link of every kind. */
async function askForLinks(query = '?sidebarWidth=300&projects=workbench-proof', outside = '') {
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
      ...(outside ? ['', `Log: \`${outside}:12\``, '', `Shot: \`${outside}.png\``] : []),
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

/** The chat has no Files of its own here: whatever it links to opens in the slot's editor. */
async function files() {
  const { drive, keys } = ctx;
  // Another slot's checkout: the session may read it, and it is not in this one.
  const outside = path.join(temporary, 'wb-tmux/src/app.ts');
  // Two pixels wide, so nothing else can pass for it.
  writeFileSync(
    `${outside}.png`,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
  await askForLinks('', outside);
  const first = await drive.state();
  assert.deepEqual([first.filesButton, first.nested], [0, 0], 'no Files button, no Workspace');
  const opens = (label, check, name) => drive.click(chatText(label)).then(() => ide(check, name));
  await opens(
    'the module',
    (s) => s.editors === 'src/app.ts?*' && s.panes[0].caret === 7,
    'a file',
  );
  await opens(
    'src/app.ts:42',
    (s) => s.editors === 'src/app.ts?*' && s.panes[0].caret === 42,
    'its line',
  );
  await opens(
    `${outside}:12`,
    (s) => s.editors.endsWith(` ${outside}?*`) && /export const app11/.test(s.panes[0].text),
    'a file outside the checkout',
  );
  await drive.shot('8-outside');
  await opens(`${outside}.png`, (s) => s.editors.endsWith(` ${outside}.png?*`), 'an image outside');
  const image = `all.find(e=>e.tagName==='NATIVE-EXTERNAL-FILE')?.shadowRoot.querySelector('img')`;
  await until(() => drive.read(`return ${image}?.naturalWidth===2`), 'which is shown');
  await drive.shot('8-outside-image');
  assert.doesNotMatch((await drive.state()).hash, /wb-tmux/, 'no address names it');
  const kept = await reloaded('wb-chat');
  assert.match(kept.ide.editors, /external-file:.*app\.ts\.png/, 'a reload keeps it');
  await until(() => drive.read(`return ${image}?.naturalWidth===2`), 'and reads it again');
  // The chat's own Files shortcut shows and hides the list of the slot.
  const { sidebar } = kept.ide;
  await drive.click(testid('native-message'));
  await keys.press('D', META | 8);
  await ide((s) => s.sidebar !== sidebar, 'the shortcut of Files');
  await keys.press('D', META | 8);
  await ide((s) => s.sidebar === sidebar, 'and back');
  const after = await drive.state();
  assert.deepEqual([after.filesButton, after.nested], [0, 0], 'still no Workspace in the chat');
  // A link to another run is no item of this slot: the browser follows it, in its own tab.
  assert.equal(await drive.read(`return ${chatText('another run')}.target`), '_blank');

  // The same session on its own keeps its drawer.
  const { nativeSession } = (await ctx.call('run.get', { runId: ctx.runs['wb-chat'] })).run
    .agentContexts[0];
  await open(ctx, '#runs');
  const own = await ctx.create({ name: 'own-files', cwd: path.join(temporary, 'wb-tmux') });
  assert.notEqual(own.session.id, nativeSession.sessionId);
  await open(ctx, `#native?sessionId=${own.session.id}&executionNodeId=local`);
  await drive.reach((s) => s.filesButton === 1 && !s.nested, 'Files / Changes');
  await drive.click(testid('native-workspace-toggle'));
  await drive.reach((s) => s.nested === 1, 'its Workspace');
  await drive.shot('9-native-files');
  await drive.click(testid('native-workspace-toggle'));
  await drive.reach((s) => !s.nested, 'and away');
  log('files');
}

/** A shared address opens its items for one visit; the operator's own come back. */
async function addresses() {
  const { drive } = ctx;
  await visit('wb-tmux');
  if ((await drive.state()).ide.sidebar !== 'changes') await drive.click(activity('changes'));
  await ide((s) => s.sidebar === 'changes', 'Changes');
  const before = (await drive.state()).ide.editors;
  await goTo('#slot/wb-tmux?file=README.md&tab=task');
  await ide((s) => /README\.md\*/.test(s.editors) && s.panel === 'task', 'what the address names');
  await goTo('#slot/wb-tmux');
  const back = await settled('wb-tmux');
  assert.deepEqual([back.ide.editors, back.ide.panel], [before, 'session'], 'nothing was saved');
  await visit('wb-tmux', '?drop=proof-notes');
  await ide((s) => /first point/.test(s.panes[0].text), 'a drop');
  await drive.click(activity('info'));
  await ide((s) => s.sidebar === 'info', 'the operator chose a list');
  assert.match((await visit('wb-tmux')).ide.editors, /drop:proof-notes/, 'which keeps the visit');
  // A run step from the run's own bar, in the second editor.
  await drive.click("document.querySelector('.sv-run-bar')");
  const bar = `(()=>{const p=document.querySelector('.sv-run-body run-pipeline');return p&&[...walk(p.shadowRoot??p)].find(e=>shown(e)&&!e.children.length&&e.textContent.trim().toLowerCase().includes('monitor'))})()`;
  await drive.click(bar, ALT);
  const step = await ide((s) => /run-step:monitor\*/.test(s.panes[1]?.tabs ?? ''), 'a step');
  assert.match(step.ide.panes[1].text, /Proof step output/);
  const evidence = await drive.read(`return id('slot-run-step-evidence')?.getAttribute('href')`);
  assert.match(evidence, new RegExp(`#run/${ctx.runs['wb-tmux']}.*tab=evidence`));
  log('addresses');
}

/** The working copy beside its committed version: a save writes what was typed, over the disk. */
async function editing() {
  const { drive, keys, page } = ctx;
  const file = path.join(temporary, 'wb-tmux', 'src/committed.ts');
  const disk = readFileSync(file, 'utf8').replace('// committed on the branch', '// on the disk');
  writeFileSync(file, disk);
  await visit('wb-tmux');
  // An earlier part may have left files open.
  for (let { editors } = (await drive.state()).ide; editors; ) {
    await keys.press('w', META);
    const before = editors;
    ({ editors } = (await ide((s) => s.editors !== before, 'one file fewer')).ide);
  }
  if ((await drive.state()).ide.sidebar !== 'branch') await drive.click(activity('branch'));
  await drive.click(
    `[...walk(all.find(e=>e.tagName==='BRANCH-CHANGED-FILES').shadowRoot)].filter(e=>shown(e)&&!e.children.length&&e.textContent.trim()==='committed.ts').at(-1)`,
  );
  await ide((s) => /diff:branch:.*committed\.ts\??\*/.test(s.editors), 'the committed change');
  await drive.click(`ids('slot-editor-body')[0].querySelector('.sv-mode-toggle')`);
  await ide((s) => /committed on the branch/.test(s.panes[0].text), 'the committed file');
  await quickOpen(ctx, 'committed');
  await keys.press('Enter', META);
  await ide(
    (s) => /src\/committed\.ts\??\*/.test(s.panes[1]?.tabs ?? ''),
    'the working copy beside it',
  );
  await ide((s) => /on the disk/.test(s.panes[1].text), 'its own text');
  await drive.shot('15-two-versions');
  await drive.click(`ids('slot-editor-body')[1].querySelector('code-viewer')`);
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

/** A waiting gate shows a card and a count, and is decided in the panel. */
async function gates(slots = '', shot = '10') {
  const { call, drive, runs } = ctx;
  for (const [kind, action, label] of [
    ['ready', 'hold', 'Hold'],
    ['review', 'dismiss', 'Dismiss'],
  ]) {
    const slot = `wb-${kind}${slots}`;
    const waiting = await visit(slot);
    assert.deepEqual([waiting.ide.panel, waiting.gateCard, waiting.badge], ['session', true, '1']);
    await drive.click(testid('slot-gate-open'));
    await ide((s) => s.gate === kind && s.panel === 'gate', `the ${kind} gate opens`);
    assert.equal((await reloaded(slot)).ide.gate, kind, 'and survives a reload');
    await drive.shot(`${shot}-${kind}-gate`);
    if (kind === 'ready') await drive.click("document.querySelector('ready-workspace summary')");
    const button = `(()=>{const b=all.find(e=>e.tagName==='${kind.toUpperCase()}-WORKSPACE');return [...walk(b.shadowRoot??b)].filter(e=>e.tagName==='BUTTON'&&shown(e)&&(e.textContent.trim().startsWith('${label}')||/confirm/i.test(e.textContent))).at(0)})()`;
    const decided = async () =>
      (await call('run.get', { runId: runs[slot] })).run.decisions[0].resolvedAction;
    await drive.click(button);
    if (!(await until(decided, 'decided', 1_500).catch(() => ''))) await drive.click(button);
    assert.equal(await until(decided, `the ${kind} gate is decided`), action);
    const after = await drive.reach((s) => !s.badge, 'the count goes');
    assert.equal(after.ide.panel, 'gate', 'the tab stays until the operator leaves it');
    await drive.shot(`${shot}-${kind}-decided`);
    // Open for one slot is open for every slot; a phone shows one part at a time anyway.
    if (!slots) await drive.click(testid('slot-panel-close'));
    log(`${slot} decided`);
  }
}

/** On a phone each kind of link takes the page, and the rail gives the chat back. */
async function phoneLinks() {
  const { page, drive } = ctx;
  await resize(page, 390, 844, true);
  await askForLinks('');
  const changed = "e.tagName==='SUMMARY'&&e.parentElement.querySelector('.turn-files')";
  for (const [find, check] of [
    [chatText('src/app.ts:42'), (s) => /src\/app\.ts\??\*/.test(s.editors)],
    [chatText('proof notes'), (s) => /drop:proof-notes\??\*/.test(s.editors)],
    [chatText('step output'), (s) => /run-step:monitor\??\*/.test(s.editors)],
    [chatText('live device'), (s) => s.streams === 'ios-sim'],
    [changedFile('app.ts'), (s) => /diff:src\/app\.ts\??\*/.test(s.editors)],
  ]) {
    if (find === changedFile('app.ts')) await drive.click(inChat(changed));
    await drive.click(find);
    const item = await ide(check, `${find} on a phone`);
    assert.ok(!item.composer && !item.ide.panel, 'it has the page');
    assert.equal(item.nested, 0, 'and opens nothing in the chat');
    await drive.click(testid('slot-rail-chat'));
    await drive.reach((s) => s.composer, 'the chat is back');
  }
  await gates('-phone', '16-phone');
  await resize(page, 1600, 1000, false);
  log('phone links');
}

const PARTS = { files, addresses, editing, gates, phoneLinks };

async function prove({ client, call, create, page, drive, runs }) {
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
  ctx = { call, create, page, drive, runs, sent, drops, keys: keyboard(page) };
  const helpers = { visit, reloaded, askForLinks, goTo, log };
  const parts = { ...dockParts(ctx, helpers), ...ideParts(ctx, helpers), ...PARTS };
  const only = process.env.WORKBENCH_PROOF_ONLY?.split(',') ?? Object.keys(parts);
  for (const part of only) await parts[part]();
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
