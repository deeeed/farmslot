// Starting a chat in a new worktree from the workspace picker, and putting a turn's files back and
// forth again, end to end on the built bundle: a private gateway and native host, real Git
// repositories, a fixture runner, real pointer and text input, at 1440 and 390 wide. Proves that the
// chat works apart from its checkout, that a restore brings back an edit, a deletion and a new file
// without moving HEAD, the index or the branch, that it can be undone, that the runner is told, and
// that a running turn and a second chat in the checkout refuse it.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-turn-restore-and-worktrees.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { at } from './lib/front-door-stack.mjs';
import { log, open, resize, runProof, until } from './lib/sessions-proof-stack.mjs';

const PICKER = "all.find(e=>e.getAttribute?.('aria-label')==='Choose workspace or folder')";
const RESTORE = "all.filter(e=>e.tagName==='NATIVE-FILE-RESTORE'&&shown(e)).at(-1)";
const CHANGES = `all.filter(e=>e.tagName==='SUMMARY'&&/^Changed \\d+ file/.test(text(e))&&shown(e)).at(-1)`;
const STATE = `const view=all.find(e=>e.tagName==='NATIVE-SESSION-VIEW');
  const button=n=>{const e=ids(n).at(-1);return e?text(e)+(e.disabled?'!':''):'';};
  return {selected:view?.selectedId??'',session:view?.session?.state??'',cwd:view?.session?.cwd??'',
    trigger:text(id('native-workspace-trigger')),picker:Boolean(${PICKER}),
    base:id('native-worktree-base')?.value??null,branch:id('native-worktree-branch')?.value??null,
    create:Boolean(id('native-create')&&!id('native-create').disabled),
    changes:text(${CHANGES}),
    restored:all.filter(e=>e.classList?.contains('changes')&&/Restored|Undid/.test(text(e))&&shown(e)).map(text),
    restore:button('native-file-restore'),ask:text(id('native-file-restore-confirm')),
    apply:button('native-file-restore-apply'),error:text(id('native-file-restore-error')),
    notice:text(all.find(e=>e.getAttribute?.('role')==='alert'&&shown(e)))};`;

/** The lowest contrast of any enabled words in a surface, against what is painted behind them. */
const contrast = (surface) => `
  const canvas=new OffscreenCanvas(1,1).getContext('2d',{willReadFrequently:true});
  const over=(below,color)=>{canvas.fillStyle='rgb('+below.join()+')';canvas.fillRect(0,0,1,1);
    canvas.fillStyle=color;canvas.fillRect(0,0,1,1);return [...canvas.getImageData(0,0,1,1).data].slice(0,3);};
  const lum=c=>{const [r,g,b]=c.map(v=>(v/=255)<=0.04045?v/12.92:((v+0.055)/1.055)**2.4);
    return 0.2126*r+0.7152*g+0.0722*b;};
  const ratio=(a,b)=>{const [x,y]=[lum(a),lum(b)].sort((p,q)=>q-p);return (x+0.05)/(y+0.05);};
  const behind=e=>{const layers=[];for(let n=e;n;n=n.parentElement??n.getRootNode().host)
    layers.push(getComputedStyle(n).backgroundColor);return layers.reverse().reduce(over,[0,0,0]);};
  const top=${surface};
  const measured=[top,...walk(top.shadowRoot??top)].filter(e=>shown(e)&&!e.disabled&&
    [...e.childNodes].some(n=>n.nodeType===3&&n.data.trim())).map(e=>{const b=behind(e);
    return [ratio(over(b,getComputedStyle(e).color),b),e.localName+':'+text(e).slice(0,40)];}).sort(([a],[b])=>a-b);
  const wide=[top,...walk(top.shadowRoot??top)].filter(e=>shown(e)&&e.getBoundingClientRect().right>innerWidth+1).map(e=>e.localName+'.'+e.className);
  return {count:measured.length,lowest:measured[0],low:measured.filter(([r])=>r<4.5),wide};`;

const git = (cwd, ...args) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Proof',
      '-c',
      'user.email=proof@localhost',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  ).trim();

/** A repository whose chats stop at a gate in each turn, so the proof can play the agent. */
function makeRepo(cwd) {
  mkdirSync(cwd, { recursive: true });
  git(cwd, 'init', '-q', '-b', 'main');
  for (const [name, text] of [
    ['edited.txt', 'one\ntwo\n'],
    ['deleted.txt', 'still here\n'],
    ['.manual-turns', ''],
  ])
    writeFileSync(path.join(cwd, name), text);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', 'start');
  // The fixture runner's own notes.
  writeFileSync(
    path.join(cwd, '.git/info/exclude'),
    ['native-*.json', 'inputs', 'effects', 'descendant', '.turn-ready', '.release-*'].join('\n'),
  );
}

const files = (cwd) => ({
  edited: readFileSync(path.join(cwd, 'edited.txt'), 'utf8'),
  deleted: existsSync(path.join(cwd, 'deleted.txt')),
  added: existsSync(path.join(cwd, 'added.txt')),
});
/** What a restore must leave alone. */
const pointers = (cwd) => ({
  head: git(cwd, 'rev-parse', 'HEAD'),
  branch: git(cwd, 'branch', '--show-current'),
  index: git(cwd, 'ls-files', '--stage'),
});
const BEFORE = { edited: 'one\ntwo\n', deleted: true, added: false };
const AFTER = { edited: 'one\nchanged\n', deleted: false, added: true };

async function prove({ call, create, page, drive }) {
  const { click, reach, read, type } = drive;
  const target = (id) => ({ sessionId: id, executionNodeId: 'local' });
  const readable = async (surface, label) => {
    const seen = await read(contrast(surface));
    assert.ok(seen.count > 0 && seen.lowest[0] >= 4.5, `${label}: ${JSON.stringify(seen)}`);
    assert.deepEqual(seen.wide, [], `${label} fits the screen`);
    return seen.lowest;
  };
  const gate = async (cwd) => {
    const ready = path.join(cwd, '.turn-ready');
    await until(() => existsSync(ready), 'the turn at its gate', 60_000);
    return () => writeFileSync(path.join(cwd, readFileSync(ready, 'utf8')), '');
  };
  // The first chat starts the native host, which a busy machine may keep waiting.
  await until(() => create({ name: 'warm-up' }), 'the native host', 180_000);
  const results = {};

  for (const [size, width, height, mobile] of [
    ['1440', 1440, 900, false],
    ['390', 390, 844, true],
  ]) {
    await resize(page, width, height, mobile);
    const repo = at(`repo-${size}`);
    makeRepo(repo);
    const branch = `fix/login-${size}`;

    // The picker: New worktree, its base and its branch.
    await open(
      { page },
      `#native?cwd=${encodeURIComponent(repo)}&executionNodeId=local&custom=true&runner=codex`,
    );
    await reach((s) => s.trigger, `${size}: the launch form`, 60_000);
    await click("id('native-workspace-trigger')");
    const off = await reach((s) => s.picker, 'the picker');
    assert.equal(off.base, null, 'off until chosen');
    await click("id('native-worktree-toggle')");
    await reach((s) => s.base === '' && s.branch === '', 'base and branch, both optional');
    await type("id('native-worktree-base')", 'main');
    await type("id('native-worktree-branch')", branch);
    await reach((s) => s.base === 'main' && s.branch === branch, 'both typed');
    await drive.shot(`${size}-1-new-worktree`);
    results[size] = { picker: await readable(PICKER, `${size} picker`) };
    await click("id('native-modal-custom-confirm')");
    await reach((s) => !s.picker && /new worktree/.test(s.trigger), 'kept after picking');
    await type("id('native-prompt')", 'Fix the login page');
    await reach((s) => s.create, 'ready to start');
    await click("id('native-create')");
    const chat = await reach((s) => s.selected && s.session === 'running', 'the chat', 60_000);
    const { selected: id, cwd } = chat;
    assert.match(cwd, /\/chat-worktrees\//);
    assert.deepEqual(
      [git(cwd, 'branch', '--show-current'), git(repo, 'branch', '--show-current')],
      [branch, 'main'],
    );
    log(`${size}: chat in its own worktree`, cwd);

    // The agent's turn: an edit, a deletion, a new file and a commit of its own.
    const finish = await gate(cwd);
    writeFileSync(path.join(cwd, 'committed.txt'), 'from the turn\n');
    git(cwd, 'add', 'committed.txt');
    git(cwd, 'commit', '-qm', 'mid-turn');
    writeFileSync(path.join(cwd, 'edited.txt'), AFTER.edited);
    rmSync(path.join(cwd, 'deleted.txt'));
    writeFileSync(path.join(cwd, 'added.txt'), 'new\n');
    finish();
    await reach((s) => s.session === 'idle' && s.changes, "the turn's changes");
    assert.deepEqual(files(repo), BEFORE, 'the checkout it came from is untouched');
    const kept = pointers(cwd);

    // Asked first, then restored.
    await click(CHANGES);
    await reach((s) => s.restore === 'Restore files', 'the restore button');
    await click("ids('native-file-restore').at(-1)");
    const ask = await reach((s) => s.ask, 'the question');
    assert.match(ask.ask, /Every later change is undone too, including edits made by hand/);
    assert.deepEqual(files(cwd), AFTER, 'nothing yet');
    results[size].confirm = await readable(RESTORE, `${size} question`);
    await drive.shot(`${size}-2-restore-question`);

    // Another open chat in the same checkout refuses it, in words.
    const { session: second } = await create({ name: 'second', cwd });
    await click("ids('native-file-restore-apply').at(-1)");
    const refused = await reach((s) => s.error, 'refused');
    assert.match(refused.error, /Another open session \(second\) uses this checkout/);
    assert.deepEqual(files(cwd), AFTER, 'and nothing changed');
    results[size].refused = [refused.error, await readable(RESTORE, `${size} refusal`)];
    await drive.shot(`${size}-3-refused`);
    await call('native.session.close', target(second.id));

    await click("ids('native-file-restore-apply').at(-1)");
    const restored = await reach((s) => s.restored.length === 1, 'the restore');
    assert.match(restored.restored[0], /^.*Restored 4 files/);
    assert.deepEqual(files(cwd), BEFORE);
    assert.equal(existsSync(path.join(cwd, 'committed.txt')), false);
    assert.deepEqual(pointers(cwd), kept, 'HEAD, the branch and the index stay');
    await reach((s) => s.restore === 'Undo restore', 'the undo');
    results[size].undo = await readable(RESTORE, `${size} undo`);
    await drive.shot(`${size}-4-restored`);

    // And back again.
    await click("ids('native-file-restore').at(-1)");
    await reach((s) => /before this restore/.test(s.ask), 'the second question');
    await click("ids('native-file-restore-apply').at(-1)");
    await reach((s) => s.restored.length === 2 && s.restore === 'Restore again', 'the undo');
    assert.deepEqual(files(cwd), AFTER);
    assert.deepEqual(pointers(cwd), kept);
    await drive.shot(`${size}-5-undone`);

    // The runner hears of it with the next message, and a running turn locks the button.
    await type("id('native-message')", 'Now the signup');
    await click("id('native-send')");
    const finishNext = await gate(cwd);
    const inputs = readFileSync(path.join(cwd, 'inputs'), 'utf8');
    const note = inputs.slice(inputs.indexOf('Fix the login page') + 'Fix the login page'.length);
    assert.match(note, /added\.txt[\s\S]*Now the signup/);
    results[size].note = note.trim();
    await reach((s) => s.session === 'running' && s.restore === 'Restore again!', 'locked');
    const { events } = await call('native.session.read', target(id));
    const { sequence } = events.find((event) => event.type === 'turn.changes');
    const busy = await call('native.session.restoreFiles', { ...target(id), sequence }).then(
      () => null,
      (error) => error.code,
    );
    assert.equal(busy, 'NATIVE_SESSION_BUSY');
    finishNext();
    await reach((s) => s.session === 'idle', 'idle again');
    log(`${size}: restored, undone and told`, JSON.stringify(results[size]));
  }
  return results;
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
