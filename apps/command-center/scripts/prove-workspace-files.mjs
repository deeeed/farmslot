// The file list behind Quick Open and mentions, end to end: a private gateway, a 50,000-file
// repository, a plain directory, a repository on a second node and a native chat, driven by real
// keys. Git runs through a wrapper that logs every call, and the page's socket frames are read, so
// "no process" and "no traffic" are counted, not assumed.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-workspace-files.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { cpus, hostname, loadavg } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { addSecondPool, withSecondNode } from './lib/second-node.mjs';
import {
  base,
  env,
  fixture,
  log,
  open,
  resize,
  runProof,
  stopGateway,
  temporary,
  ui,
  until,
} from './lib/sessions-proof-stack.mjs';

env.FARMSLOT_ROOT = path.join(temporary, 'farm');
// What the gateway looks for to accept FARMSLOT_ROOT.
for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json']) {
  mkdirSync(path.dirname(path.join(env.FARMSLOT_ROOT, marker)), { recursive: true });
  writeFileSync(path.join(env.FARMSLOT_ROOT, marker), '');
}
env.FILES_PROOF_MACHINE = hostname();

const gitLog = path.join(temporary, 'git.log');
const wrapper = path.join(temporary, 'bin', 'git');
mkdirSync(path.dirname(wrapper));
writeFileSync(gitLog, '');
const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
writeFileSync(
  wrapper,
  `#!/bin/zsh -f
zmodload zsh/datetime
print -r -- "$EPOCHREALTIME | $PWD | $*" >> '${gitLog}'
exec '${realGit}' "$@"
`,
);
chmodSync(wrapper, 0o755);
for (const target of [base, env]) target.PATH = `${path.dirname(wrapper)}:${target.PATH}`;
const gitCalls = () => readFileSync(gitLog, 'utf8').split('\n').filter(Boolean);
/** When each list began, in milliseconds. */
const listTimes = () =>
  gitCalls()
    .filter((line) => line.includes('--others'))
    .map((line) => parseFloat(line) * 1_000);
const lists = () => listTimes().length;

const STATE = `const view=all.find(e=>e.tagName==='SLOT-VIEW');
  const dialog=id('file-quick-open');
  const menu=id('file-mention-list');
  const rowsOf=e=>e?[...e.querySelectorAll('.row')].map(r=>r.dataset.path):[];
  const pane=all.find(e=>e.tagName==='WORKSPACE-FILE-PANE'&&shown(e));
  const viewer=pane?.shadowRoot?.querySelector('code-viewer');
  const lines=viewer?[...viewer.querySelectorAll('.view-line')]:[];
  const main=all.find(e=>e.tagName==='CODE-VIEWER'&&e!==viewer&&shown(e));
  return {slot:view?.slotId??'',ready:Boolean(view?._isLive),
    chatId:all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&!e.compact)?.session?.id??'',
    composer:ids('native-message').length===1,
    open:Boolean(dialog),query:dialog?.querySelector('input').value??'',rows:rowsOf(dialog),
    marks:dialog?[...(dialog.querySelector('.row')?.querySelectorAll('b')??[])].map(e=>e.textContent).join(''):'',
    notes:dialog?[...dialog.querySelectorAll('.row .note')].map(e=>e.textContent):[],
    status:text(dialog?.querySelector('.status')),
    mentions:rowsOf(menu),draft:id('native-message')?.value??'',
    main:main?.filePath||main?.filename||'',mainCaret:main?._editor?.getPosition()?.toJSON?.()??main?._editor?.getPosition()??null,
    workspace:text(all.find(e=>e.tagName==='NATIVE-WORKSPACE'&&shown(e))).slice(0,4000),
    beside:pane?.file?.path??'',besideText:lines.map(e=>e.textContent).join('|').slice(0,200),
    besideLine:lines[0]?.getBoundingClientRect().height??0,
    besideCaret:viewer?._editor?.getPosition()??null,paneMessage:text(pane?.shadowRoot?.querySelector('.message')),
    tabs:(view?._openFiles??[]).map(f=>f.type+':'+f.path)};`;

const META = 4;
const VIRTUAL = { Enter: 13, Escape: 27, Tab: 9, ArrowDown: 40, ArrowUp: 38 };

function keyboard(page) {
  const press = async (key, modifiers = 0) => {
    const letter = key.length === 1;
    const event = {
      key,
      code: letter ? `Key${key.toUpperCase()}` : key,
      windowsVirtualKeyCode: letter ? key.toUpperCase().charCodeAt(0) : VIRTUAL[key],
      modifiers,
    };
    await page.session.call('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
    await page.session.call('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  };
  const type = async (text) => {
    for (const char of text) {
      await page.session.call('Input.dispatchKeyEvent', { type: 'keyDown', key: char, text: char });
      await page.session.call('Input.dispatchKeyEvent', { type: 'keyUp', key: char });
    }
  };
  return { press, type };
}

/** Every socket frame about a file list, both ways. */
function countIndexFrames(page) {
  const frames = [];
  const note = (kind) => (event) => {
    const text = event.response.payloadData;
    if (/workspace-index|"(fs|native\.session\.workspace)\.index"/.test(text))
      frames.push(`${kind} ${text.slice(0, 160)}`);
  };
  page.session.on('Network.webSocketFrameReceived', note('in'));
  page.session.on('Network.webSocketFrameSent', note('out'));
  page.session.on('Network.webSocketFrameSent', (event) =>
    context.sent.push(event.response.payloadData),
  );
  return frames;
}

const context = { sent: [] };

/** The budgets hold on an idle machine; on a busy one the time is only recorded. */
function withinBudget(label, ms, limit) {
  const busy = loadavg()[0] > cpus().length / 2;
  if (busy) log('busy machine, not judged', `${label} ${ms} ms, limit ${limit}`);
  else assert.ok(ms <= limit, `${label} ${ms} ms, limit ${limit}`);
  (context.results.judged ??= {})[label] = !busy;
}

async function openSlot(slot) {
  const { page, drive } = context;
  await open({ page }, `#slot/${slot}`);
  await drive.reach((s) => s.slot === slot && s.ready, `${slot} is live`);
}

/** Opens Quick Open with real keys. */
async function quickOpen(query = '', key = 'p') {
  const { drive, keys } = context;
  await keys.press(key, META);
  await drive.reach((s) => s.open, 'Quick Open');
  if (query) await keys.type(query);
}

async function close() {
  await context.keys.press('Escape');
  await context.drive.reach((s) => !s.open, 'Quick Open closes');
}

/** With the list open, a new file appears and an edit of a held one costs the browser nothing. */
async function followsWorker(label, root, held) {
  const { drive, frames, results } = context;
  const name = `worker-made-${label}.md`;
  await quickOpen(`worker-made-${label}`);
  await drive.reach((s) => s.status.includes('No file matches'), `${label}: not there yet`);
  const made = Date.now();
  writeFileSync(path.join(root, name), 'made\n');
  await drive.reach((s) => s.rows[0] === name, `${label}: the new file appears`, 3_000);
  results.appearedMs[label] = Date.now() - made;

  await delay(2_500);
  const before = frames.length;
  const listed = lists();
  for (let edit = 0; edit < 4; edit++) {
    appendFileSync(path.join(root, held), 'edited\n');
    await delay(500);
  }
  await delay(2_500);
  assert.deepEqual(frames.slice(before), [], `${label}: editing sends no index traffic`);
  results.listsAfterEdits[label] = lists() - listed;

  unlinkSync(path.join(root, name));
  await drive.reach((s) => !s.rows.length, `${label}: the removed file goes`, 3_500);
  await close();
  log('follows', label);
}

/** What an open slot reads on timers and slot events of its own. */
const BACKGROUND = new Set([
  'copilot.status',
  'fs.list',
  'fs.read',
  'git.branchDiff',
  'git.status',
  'native.session.list',
  'nodes.list',
  'resource.list',
  'run.forSlot',
  'slot.action.list',
  // The terminal's own replies; the keys are checked below.
  'terminal.input',
]);

async function budgets() {
  const { drive, keys, page, results, sent } = context;
  const measured = `window.__files={open:[],find:[]};(()=>{const m=window.__files;let at=0;
    const dialog=()=>document.querySelector('file-quick-open')?.shadowRoot.querySelector('dialog');
    addEventListener('keydown',e=>{if(e.metaKey&&e.key==='p'&&!dialog()?.open){const t=performance.now();
      const seen=()=>dialog()?.open&&dialog().querySelector('input').value&&dialog().querySelector('.row')?m.open.push(performance.now()-t):requestAnimationFrame(seen);
      requestAnimationFrame(seen);}},true);
    addEventListener('input',()=>{at=performance.now();},true);
    addEventListener('input',()=>{m.find.push(performance.now()-at);});})()`;
  await page.evaluate(measured);
  const listed = gitCalls().filter((line) => line.includes('ls-files')).length;
  for (let round = 0; round < 6; round++) {
    // A result shows that the saved list is there; a recent file alone would not.
    const [first, ...rest] = ['module 4', 'svdata', 'part-77', 'guide', 'nine.ts', 'src md'][round];
    await Promise.all([keys.press('p', META), keys.type(first)]);
    await drive.reach((s) => s.open && s.query === first && s.rows.length > 0, 'a first result');
    await keys.type(rest.join(''));
    await close();
  }
  await quickOpen();
  await delay(1_500);
  // A request that typing causes comes every time; those of the page's own timers do not.
  const asked = [];
  for (const query of ['module 4 ', 'part 77 ', 'guide sl', 'ot view ']) {
    const before = sent.length;
    await keys.type(query);
    await delay(300);
    const frames = sent.slice(before).map((text) => JSON.parse(text));
    asked.push(new Set(frames.map((frame) => frame.method)));
    for (const { method, params } of frames)
      if (method === 'terminal.input')
        assert.doesNotMatch(params.data, /^[ -~]+$/, 'no key reaches the terminal');
  }
  results.sentWhileTyping = asked.map((methods) => [...methods]);
  const foreign = asked.flatMap((methods) => [...methods]).filter((name) => !BACKGROUND.has(name));
  assert.deepEqual(foreign, [], "only the page's own timers ask meanwhile");
  const always = [...asked[0]].filter((method) => asked.every((methods) => methods.has(method)));
  assert.deepEqual(always, [], 'typing asks the gateway for nothing');
  const typed = await drive.reach((s) => s.open, 'still open');
  assert.equal(typed.query, 'module 4 part 77 guide slot view ', 'every key reached the box');
  await close();
  const { open: all, find } = await page.evaluate('window.__files');
  // The last one waited for its first key on purpose.
  const opened = all.slice(0, 6);
  const p95 = (values) =>
    values.sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * 0.95))];
  results.openMs = { samples: opened.length, p95: p95(opened) };
  results.keystrokeMs = { samples: find.length, p95: p95(find) };
  // The gateway polls Git status for its own reasons meanwhile; a file list is an `ls-files`. That
  // typing cannot start any process at all follows from the check above: it asks for nothing.
  results.listsWhileTyping = gitCalls().filter((line) => line.includes('ls-files')).length - listed;
  assert.equal(results.listsWhileTyping, 0, 'typing starts no Git process');
  withinBudget('open p95', results.openMs.p95, 50);
  withinBudget('keystroke p95', results.keystrokeMs.p95, 15);
  await drive.reach((s) => !s.open, 'closed');
  log('budgets', JSON.stringify(results.openMs) + JSON.stringify(results.keystrokeMs));
}

/** Reopened before the closing dialog's own event arrives, it still searches. */
async function reopenAtOnce() {
  const { drive, keys, page } = context;
  await quickOpen();
  await page.evaluate(
    `(()=>{addEventListener('keydown',e=>{if(e.key==='Escape')setTimeout(()=>{const end=performance.now()+250;while(performance.now()<end);});},{once:true,capture:true});})()`,
  );
  await Promise.all([keys.press('Escape'), keys.press('p', META)]);
  await drive.reach((s) => s.open, 'open again');
  await keys.type('svdata');
  const found = await drive.reach((s) => s.rows[0] === 'src/slot-view-data.ts', 'and searching');
  assert.equal(found.marks, 'svdata');
  assert.match(found.main, /slot-view-data\.ts$/, 'the open file stayed open');
  await close();
  log('reopened');
}

/** One file in both panes, a diff tab that becomes the file, and a slot left with the dialog open. */
async function awkwardOpens() {
  const { drive, keys, page } = context;
  await openSlot('files-git');
  await quickOpen('svdata');
  await drive.reach((s) => s.rows[0] === 'src/slot-view-data.ts', 'listed');
  await keys.press('Enter');
  await drive.reach((s) => s.main === 'src/slot-view-data.ts' && s.mainCaret, 'open');
  await quickOpen('svdata:50');
  await drive.reach((s) => s.rows[0] === 'src/slot-view-data.ts', 'the open file');
  await keys.press('Enter', META);
  await drive.reach(
    (s) => s.beside === s.main && s.besideCaret?.lineNumber === 50 && s.besideLine > 10,
    'the same file in both panes',
  );
  await drive.shot('2b-same-file');
  await page.evaluate(
    `(()=>{const v=document.querySelector('slot-view');v._handleChangeSelect('docs/slot-guide.md','M');})()`,
  );
  await drive.reach((s) => s.tabs.includes('diff:docs/slot-guide.md'), 'its changes');
  await quickOpen('slot-guide:42');
  await drive.reach((s) => s.rows[0] === 'docs/slot-guide.md', 'found');
  await keys.press('Enter');
  await drive.reach(
    (s) => s.main === 'docs/slot-guide.md' && s.mainCaret?.lineNumber === 42,
    'the file replaces its changes',
  );
  // A caret that was placed a moment ago must leave nothing behind when its file goes.
  await page.evaluate(`(async()=>{const v=document.querySelector('slot-view');
    const wait=ms=>new Promise(r=>setTimeout(r,ms));
    for(let i=0;i<8;i++){await v._handleOpenFile(i%2?'docs/slot-guide.md':'src/slot-view-data.ts',10+i);await wait(40+i*5);}
  })()`);
  await quickOpen('svdata');
  await page.evaluate(`location.hash='#slot/files-plain'`);
  await drive.reach((s) => s.slot === 'files-plain' && !s.open, 'the dialog stays behind');
  await page.evaluate(`location.hash='#slot/files-git'`);
  await drive.reach((s) => s.slot === 'files-git' && s.ready, 'back');
  log('awkward opens');
}

/** A worker writing all the time causes one list per two seconds at most. */
async function relistRate(root) {
  const { results } = context;
  await quickOpen('busy');
  await delay(2_500);
  const listed = lists();
  const started = Date.now();
  for (let file = 0; Date.now() - started < 8_000; file++) {
    writeFileSync(path.join(root, `busy-${file % 5}.md`), String(file));
    if (file % 7 === 0) rmSync(path.join(root, 'busy-3.md'), { force: true });
    await delay(100);
  }
  const at = listTimes().slice(listed);
  results.listGapsMs = at.slice(1).map((time, index) => Math.round(time - at[index]));
  assert.ok(results.listGapsMs.length >= 2, 'the list follows a steady writer');
  // Timed as Git starts, which takes a few milliseconds more or less each time.
  assert.ok(Math.min(...results.listGapsMs) >= 1_950, `lists ${results.listGapsMs} ms apart`);
  await close();
  log('relists', results.listGapsMs.join());
}

async function gitSlot() {
  const { call, drive, keys, results } = context;
  const root = path.join(temporary, 'files-git');
  const started = Date.now();
  const first = await call('fs.index', { slotId: 'files-git' });
  results.firstIndexMs = Date.now() - started;
  assert.equal(first.source, 'git');
  assert.ok(first.full.length > 50_000 && first.full.includes('.task/dev/proof/TASK.md'));
  withinBudget('first index', results.firstIndexMs, 1_000);
  const same = await call('fs.index', { slotId: 'files-git', since: first.revision });
  assert.deepEqual(same.delta, { from: first.revision, added: [], removed: [] });
  log('first index', `${results.firstIndexMs} ms`);

  await openSlot('files-git');
  await quickOpen('svdata');
  const found = await drive.reach((s) => s.rows[0] === 'src/slot-view-data.ts', 'initials');
  assert.equal(found.marks, 'svdata', 'the matched characters are marked');
  await drive.shot('1-quick-open');
  await keys.type(':78:3');
  await drive.reach((s) => s.query === 'svdata:78:3' && s.rows.length > 0, 'a position');
  await keys.press('Enter');
  const main = await drive.reach((s) => !s.open && s.mainCaret?.lineNumber === 78, 'opens at 78');
  assert.equal(main.mainCaret.column, 3);

  await quickOpen('slot-guide:120', 'o');
  await drive.reach((s) => s.rows[0] === 'docs/slot-guide.md', 'Cmd+O opens it too');
  await keys.press('Enter', META);
  const beside = await drive.reach(
    (s) => s.beside === 'docs/slot-guide.md' && s.besideCaret?.lineNumber === 120,
    'the other pane',
  );
  assert.equal(beside.mainCaret?.lineNumber, 78, 'the first pane keeps its file');
  await drive.reach((s) => /line.1\d\d/.test(s.besideText) && s.besideLine > 10, 'painted text');
  await drive.shot('2-other-pane');

  await quickOpen();
  const recent = await drive.reach((s) => s.rows.length >= 2, 'recent files');
  assert.deepEqual(recent.rows.slice(0, 2), ['docs/slot-guide.md', 'src/slot-view-data.ts']);
  assert.equal(recent.notes[0], 'recent');
  await close();

  await budgets();
  await reopenAtOnce();
  await followsWorker('git', root, 'docs/slot-guide.md');
  await relistRate(root);
}

async function plainSlot() {
  const { call } = context;
  const root = path.join(temporary, 'files-plain');
  await openSlot('files-plain');
  const { source, full } = await call('fs.index', { slotId: 'files-plain' });
  assert.equal(source, 'rg');
  assert.ok(full.includes('notes/plain-note.md'), 'a plain directory is listed');
  await followsWorker('plain', root, 'notes/plain-note.md');
}

async function remoteSlot() {
  const { call, drive, keys } = context;
  const root = path.join(temporary, 'files-remote');
  await openSlot('files-remote');
  assert.equal((await call('fs.index', { slotId: 'files-remote' })).source, 'git');
  await quickOpen('remote');
  await drive.reach((s) => s.rows[0] === 'src/remote-module.ts', 'files of the other machine');
  await keys.press('Enter');
  await drive.reach((s) => !s.open && s.main.endsWith('remote-module.ts'), 'and opens one');
  await followsWorker('remote', root, 'src/remote-module.ts');
}

async function session(chat) {
  const { page, drive, keys } = context;
  const root = fixture.cwd;
  mkdirSync(path.join(root, 'guide'), { recursive: true });
  writeFileSync(path.join(root, 'guide', 'session-note.md'), 'noted\n'.repeat(60));
  await open({ page }, `#native?sessionId=${chat.id}&executionNodeId=local`);
  await drive.reach((s) => s.chatId === chat.id && s.composer, 'Session Detail');
  await followsWorker('session', root, 'guide/session-note.md');

  await drive.click("id('native-message')");
  await keys.type('see @sessnote');
  await drive.reach((s) => s.mentions[0] === 'guide/session-note.md', 'the mention list');
  await drive.shot('3-mention');
  await keys.press('Tab');
  await drive.reach((s) => s.draft === 'see @guide/session-note.md ', 'Tab inserts the path');
  await keys.type('and @sessn');
  await drive.reach((s) => s.mentions.length > 0, 'a second mention');
  await keys.press('Escape');
  await drive.reach((s) => !s.mentions.length && s.draft.endsWith('@sessn'), 'Escape keeps it');
  await keys.type('o me@example');
  const mail = await drive.reach((s) => s.draft.endsWith('me@example'), 'an address');
  assert.deepEqual(mail.mentions, [], 'an address is no mention');

  await quickOpen('session-note:40');
  await drive.reach((s) => s.rows[0] === 'guide/session-note.md', 'Quick Open in a session');
  await keys.press('Enter');
  await drive.reach((s) => !s.open && s.workspace.includes('session-note.md'), 'Workspace opens');
  await quickOpen('session-note');
  await keys.press('Enter', META);
  await drive.reach((s) => s.beside === 'guide/session-note.md' && s.besideLine > 10, 'beside');
  await drive.shot('4-session-panes');
  log('session');
}

/** The gateway is gone, the page is loaded again, and only the saved list is left. */
async function offline() {
  const { drive, keys, page } = context;
  await openSlot('files-git');
  await quickOpen('svdata');
  await drive.reach((s) => s.rows.length > 0, 'saved');
  await keys.press('Enter');
  await drive.reach((s) => s.main.endsWith('slot-view-data.ts'), 'its content is saved');
  await delay(1_500);
  await stopGateway();
  // The page that is left still holds the browser's database for a moment. A page that cannot open
  // it starts without anything saved, whatever this proof is about, and says so.
  await page.session.call('Page.navigate', { url: 'about:blank' });
  await delay(1_000);
  await page.session.call('Page.navigate', { url: `${ui}/?open=offline#slot/files-git` });
  await drive.reach((s) => s.slot === 'files-git' && s.ready, 'the saved slot', 60_000);
  assert.doesNotMatch(
    await page.evaluate('document.body.innerText'),
    /will not survive a restart/,
    'the browser opened its saved data',
  );
  await quickOpen('unsaved');
  await drive.reach(
    (s) => s.rows[0] === 'src/unsaved-file.ts' && /Offline: file list saved .+ ago/.test(s.status),
    'the saved list and its age',
  );
  await keys.press('Enter');
  await drive.reach((s) => /Offline, and src\/unsaved-file\.ts is not saved/.test(s.status), 'why');
  await drive.shot('5-offline');
  await close();
  await quickOpen('svdata');
  await keys.press('Enter');
  await drive.reach((s) => !s.open && s.main.endsWith('slot-view-data.ts'), 'a saved file opens');
  log('offline');
}

const PARTS = (process.env.FILES_PROOF_PARTS ?? 'git,awkward,plain,remote,session,offline').split(
  ',',
);

async function prove({ call, create, page, drive }) {
  const results = { appearedMs: {}, listsAfterEdits: {} };
  await page.session.call('Network.enable');
  Object.assign(context, { call, page, drive, results, keys: keyboard(page) });
  context.frames = countIndexFrames(page);
  await resize(page, 1600, 1000, false);
  const chat = PARTS.includes('session')
    ? (await until(() => create({ name: 'files-chat' }), 'chat', 90_000)).session
    : undefined;
  if (PARTS.includes('git')) await gitSlot();
  if (PARTS.includes('awkward')) await awkwardOpens();
  if (PARTS.includes('plain')) await plainSlot();
  if (PARTS.includes('remote')) await withSecondNode(call, remoteSlot);
  if (chat) await session(chat);
  if (PARTS.includes('offline')) await offline();
  console.log(JSON.stringify(results));
  return { parts: PARTS, ...results };
}

const slotAt = (id) => ({
  id,
  enabled: true,
  mode: 'manual',
  session: id,
  repo: path.join(temporary, id),
});
addSecondPool([slotAt('files-remote')]);
await runProof('apps/command-center/scripts/workspace-files-proof-fixture.mts', STATE, prove, {
  slots: ['files-git', 'files-plain'].map(slotAt),
});
