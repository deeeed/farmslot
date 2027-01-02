import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createWorkUnit,
  findWorkUnit,
  proveWorkUnit,
  putWorkUnit,
  replyToWorkUnit,
  resolveWorkRoot,
  unitEvidenceStore,
  workStoreId,
  worktreeStoreId,
} from '../observable-work/index.js';

import {
  git,
  type Row,
  settled,
  start,
  treeDigest,
  worktree,
} from './session-work.test-support.js';
import { displayText, WorktreeUnits } from './session-work-unit.js';
import { worktreeIdentity } from './session-work-worktree.js';

test('a worktree without a unit adds nothing and creates nothing', async (t) => {
  const { base, read, observer, row } = worktree(t);
  assert.deepEqual(await observer.list([row], 'me'), [row]);
  assert.equal(await read(), undefined);
  assert.equal(readdirSync(base).includes('state'), false);
  // Neither does a directory outside any worktree.
  assert.deepEqual(await observer.list([{ ...row, cwd: base }], 'me'), [{ ...row, cwd: base }]);
});

test('live rows get a bounded summary, and reading leaves the work root untouched', async (t) => {
  const { root, observer, row, read } = worktree(t);
  const unit = start(root, {
    note: 'private note',
    plan: { total: 7, done: 3, current: 'Write tests' },
    ext: { 'org.example.agent': { secret: 'private' } },
  });
  const before = treeDigest(root);
  assert.deepEqual(await read(), {
    id: unit.id,
    title: 'Ship it',
    state: 'running',
    done: 3,
    total: 7,
    currentStep: 'Write tests',
    verifiedPass: false,
    updatedAt: unit.at,
    seq: unit.seq,
    unitCount: 0,
  });
  assert.equal(treeDigest(root), before);
  const others: Row[] = [
    { ...row, state: 'closed' },
    { ...row, state: 'failed' },
    { ...row, workerManaged: true },
  ];
  assert.deepEqual(await observer.list(others, 'me'), others);
});

test('named steps are carried in order, scrubbed, and never written by the observer', async (t) => {
  const { root, read } = worktree(t);
  const steps = [
    { id: 'a', title: `Read ${homedir()}/notes`, status: 'done' },
    { id: 'b', title: 'Write tests', status: 'in_progress' },
    { id: 'c', title: 'Ship', status: 'pending' },
  ];
  start(root, { steps });
  const before = treeDigest(root);
  const shown = await read();
  assert.deepEqual(shown?.steps, [{ ...steps[0], title: 'Read ~/notes' }, steps[1], steps[2]]);
  assert.deepEqual([shown?.done, shown?.total, shown?.currentStep], [1, 3, 'Write tests']);
  assert.equal(treeDigest(root), before);
});

test('between turns one row has all its last turn wrote, and a list does not wait', async (t) => {
  const { root, observer, row, read } = worktree(t);
  const first = start(root, { title: 'First' });
  assert.equal((await read())?.title, 'First');
  const options = { root, now: () => first.at + 1 };
  putWorkUnit(first.id, first.seq, { state: 'done' }, options);
  const ask = { text: 'Which port?', choices: { a: 'One', b: 'Two' } };
  const next = { producer: 'org.example.agent', title: 'Next', state: 'blocked', ask };
  const { id } = createWorkUnit(next, { root, now: () => first.at + 2 });
  const idle = { ...row, state: 'idle' as const, lastTurnEndedAt: new Date().toISOString() };
  const [listed] = await observer.list([idle], 'me');
  assert.equal(listed?.observableWork?.title, 'First');
  const { observableWork } = await observer.row(idle, 'me');
  assert.deepEqual([observableWork?.title, observableWork?.question], ['Next', 'q1']);
  assert.deepEqual(observableWork?.ended, {
    ...{ id: first.id, title: 'First', state: 'done', updatedAt: first.at + 1 },
  });
  // A reply closes the question for display, and names no other one.
  replyToWorkUnit(id, 1, 'a', options);
  await settled();
  const { observableWork: replied } = await observer.row(idle, 'me');
  assert.deepEqual([replied?.ask, replied?.question], [undefined, 'q1']);
});

test('the newest open unit wins over a newer finished one, and older leftovers are skipped', async (t) => {
  const { root, read } = worktree(t);
  let at = 1_000;
  const options = { root, now: () => at };
  const make = (title: string, state: string) =>
    createWorkUnit({ producer: 'org.example.agent', title, state }, options);
  make('Old finished', 'done');
  at = 2_000;
  const open = make('Still open', 'running');
  at = 3_000;
  const finished = make('Newer finished', 'done');
  assert.equal((await read())?.id, open.id);
  // A session that started after the open unit last moved never claims it.
  const later = await read({ startedAt: new Date(2_500).toISOString() });
  assert.deepEqual([later?.id, later?.unitCount], [finished.id, 1], 'counts only its own');
  assert.equal((await read())?.unitCount, 2);
  assert.equal(await read({ startedAt: new Date(3_500).toISOString() }), undefined);
  // The count follows a unit that ends after it was first taken.
  at = 4_000;
  putWorkUnit(open.id, open.seq, { state: 'done' }, options);
  await settled();
  assert.equal((await read({ startedAt: new Date(2_500).toISOString() }))?.unitCount, 2);
});

test('an open question shows until it is answered', async (t) => {
  const { root, read, nextChange } = worktree(t);
  const unit = start(root);
  await read();
  let changed = nextChange();
  const asked = putWorkUnit(
    unit.id,
    unit.seq,
    {
      state: 'blocked',
      ask: { text: `Use ${homedir()}/keys?`, choices: { yes: 'Yes', no: 'No' } },
    },
    { root },
  );
  await changed;
  assert.deepEqual((await read())?.ask, { text: 'Use ~/keys?' });
  changed = nextChange();
  replyToWorkUnit(unit.id, asked.seq, 'yes', { root });
  await changed;
  const replied = await read();
  assert.equal(replied?.state, 'blocked');
  assert.equal(replied?.ask, undefined);
});

test('the first unit and each later write notify, with no list in between', async (t) => {
  const { root, read, nextChange } = worktree(t);
  assert.equal(await read(), undefined);
  // The whole state directory is still missing: its closest parent is what is watched.
  let changed = nextChange();
  const unit = start(root, { plan: { total: 2, done: 0 } });
  await changed;
  assert.equal((await read())?.done, 0);
  changed = nextChange();
  putWorkUnit(unit.id, unit.seq, { plan: { total: 2, done: 1, current: 'Second' } }, { root });
  await changed;
  assert.equal((await read())?.currentStep, 'Second');
});

test('Verified needs bytes, target and outcome, and ends with the next commit', async (t) => {
  const { cwd, root, read, until } = worktree(t);
  const prove = async (command: string[]) => {
    const unit = start(root, { title: command.join(' ').slice(0, 40) });
    await proveWorkUnit(unit.id, unit.seq, { argv: command, cwd, recorder: 'test' }, { root });
    return unit.id;
  };
  const failed = await prove([process.execPath, '-e', 'process.exit(1)']);
  const first = await read();
  assert.equal(first?.id, failed);
  assert.equal(first?.verifiedPass, false);

  const passed = await prove([process.execPath, '-e', '0']);
  await until((unit) => unit?.id === passed && unit.verifiedPass);
  await settled();

  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'second');
  await until((unit) => unit?.id === passed && !unit.verifiedPass);
});

test('changed evidence bytes are never verified', async (t) => {
  const { cwd, root, read } = worktree(t);
  const unit = start(root);
  await proveWorkUnit(
    unit.id,
    unit.seq,
    { argv: [process.execPath, '-e', 'console.log("ok")'], cwd, recorder: 'test' },
    { root },
  );
  const blobs = path.join(unitEvidenceStore(root, unit.id), 'blobs', 'sha256');
  for (const name of readdirSync(blobs)) writeFileSync(path.join(blobs, name), 'no');
  assert.equal((await read())?.verifiedPass, false);
});

test('Verified ends when the evidence or the repository changes, without a new commit', async (t) => {
  const { cwd, root, read, until } = worktree(t);
  git(cwd, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
  const prove = async () => {
    const unit = start(root);
    const argv = [process.execPath, '-e', 'console.log("ok")'];
    await proveWorkUnit(unit.id, unit.seq, { argv, cwd, recorder: 'test' }, { root });
    return unitEvidenceStore(root, unit.id);
  };
  const store = await prove();
  assert.equal((await read())?.verifiedPass, true);
  git(cwd, 'remote', 'set-url', 'origin', 'https://github.com/acme/other.git');
  await until((unit) => unit?.verifiedPass === false);
  git(cwd, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
  await until((unit) => unit?.verifiedPass === true);

  const blobs = path.join(store, 'blobs', 'sha256');
  for (const name of readdirSync(blobs)) writeFileSync(path.join(blobs, name), 'no');
  await until((unit) => unit?.verifiedPass === false);
});

/** The bytes of a unit's revisions, written elsewhere: what a slow or misbehaving writer has. */
function revisions(base: string, last: string) {
  const root = path.join(base, 'elsewhere');
  const { id, seq } = start(root);
  const file = path.join(root, id, 'work.json');
  const older = readFileSync(file);
  putWorkUnit(id, seq, { title: 'Second', state: last }, { root });
  return { id, older, newer: readFileSync(file) };
}

test('a first snapshot that comes long after its directory is still noticed', async (t) => {
  const { base, root, read, nextChange } = worktree(t);
  const { id, older } = revisions(base, 'running');
  start(root, { state: 'done', title: 'Before' });
  assert.equal((await read())?.title, 'Before');
  const changed = nextChange();
  mkdirSync(path.join(root, id));
  // Past the settle time: the directory was seen empty.
  await settled();
  writeFileSync(path.join(root, id, 'work.json'), older);
  await changed;
  assert.equal((await read())?.id, id);
});

for (const last of ['running', 'done'])
  test(`a ${last} unit that went away does not come back older or reopened`, async (t) => {
    const { base, root, read, nextChange } = worktree(t);
    const { id, older, newer } = revisions(base, last);
    const directory = path.join(root, id);
    const publish = async (bytes: Uint8Array) => {
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, 'work.json'), bytes);
    };
    await publish(newer);
    assert.equal((await read())?.title, 'Second', last);
    let changed = nextChange();
    rmSync(directory, { recursive: true });
    await changed;
    assert.equal(await read(), undefined, last);
    await publish(older);
    // A second unit's notice shows that the restored one was read as well.
    changed = nextChange();
    const marker = start(root, { state: 'done', title: 'Marker' });
    await changed;
    assert.equal((await read())?.id, marker.id, last);
  });

test('a chat that reports to another collection shows no unit of its worktree', async (t) => {
  const { root, observer, row } = worktree(t);
  start(root);
  const shown = async (env: NodeJS.ProcessEnv) => {
    const [listed] = await observer.list([{ ...row, observableWorkStore: workStoreId(env) }], 'me');
    return listed?.observableWork !== undefined;
  };
  assert.equal(await shown(process.env), true);
  assert.equal(await shown({ ...process.env, XDG_STATE_HOME: '/state' }), false);
  // An explicit root wins for the writer, even one the reader inherited as well.
  assert.equal(await shown({ ...process.env, OBSERVABLE_WORK_ROOT: '/units' }), false);
  process.env.OBSERVABLE_WORK_ROOT = '/units';
  assert.equal(await shown(process.env), false);
  // The reader restarted with another state directory than the host that launched the chat.
  const launched = workStoreId({ ...process.env, OBSERVABLE_WORK_ROOT: undefined });
  process.env.XDG_STATE_HOME = '/restarted';
  assert.notEqual(worktreeStoreId(), launched);
  assert.equal(workStoreId({ HOME: '/a' }), workStoreId({ XDG_STATE_HOME: '/a/.local/state' }));
});

test('a replaced proof is unverified until its own check, and a lost snapshot is not shown', async (t) => {
  const { cwd, root } = worktree(t);
  const prove = (unit: { id: string; seq: number }, script: string) => {
    const argv = [process.execPath, '-e', script];
    return proveWorkUnit(unit.id, unit.seq, { argv, cwd, recorder: 'test' }, { root });
  };
  const units = new WorktreeUnits((await worktreeIdentity(cwd))!);
  const all = { target: true, evidence: true };
  const { snapshot: proven } = await prove(start(root), '0');
  await units.discover();
  await units.verify(all);
  assert.equal(units.summary()?.verifiedPass, true);
  // The same digest under a format this reader cannot check is not the proof that passed.
  const proof = { ...proven.proof!, format: 'org.example.other' };
  const snapshot = putWorkUnit(proven.id, proven.seq, { proof }, { root });
  await units.read([proven.id]);
  assert.equal(units.summary()?.verifiedPass, false);
  const failed = await prove(snapshot, 'process.exit(1)');
  await units.read([snapshot.id]);
  // What a list answers while the check of the new proof is still running.
  assert.equal(units.summary()?.verifiedPass, false);
  await units.verify(all);
  assert.equal(units.summary()?.verifiedPass, false);

  putWorkUnit(snapshot.id, failed.snapshot.seq, { state: 'done' }, { root });
  await units.read([snapshot.id]);
  assert.equal(units.summary()?.state, 'done');
  rmSync(path.join(root, snapshot.id, 'work.json'));
  await units.discover();
  assert.equal(units.summary(), undefined);
});

test('an old open unit behind a long history is found, and then followed', async (t) => {
  const { cwd, root, until } = worktree(t);
  const open = start(root, { title: 'Old but open' });
  const done = start(root, { state: 'done' });
  const bytes = readFileSync(path.join(root, done.id, 'work.json'), 'utf8');
  for (let index = 0; index < 1_030; index++) {
    const id = index.toString(16).padStart(32, '0');
    mkdirSync(path.join(root, id));
    writeFileSync(path.join(root, id, 'work.json'), bytes.replaceAll(done.id, id));
  }
  const old = new Date(1_000);
  utimesSync(path.join(root, open.id), old, old);
  const units = new WorktreeUnits((await worktreeIdentity(cwd))!);
  assert.equal(await units.discover(), true);
  assert.equal(await units.discover(), true);
  assert.equal(units.summary()?.state, 'done');
  assert.equal(await units.discover(), false);
  assert.equal(units.summary()?.title, 'Old but open');

  // The observer takes every pass by itself, and watches what it found.
  await until((unit) => unit?.id === open.id);
  await settled();
  putWorkUnit(open.id, open.seq, { title: 'Advanced' }, { root });
  await until((unit) => unit?.title === 'Advanced');
});

test('sixteen open units are all watched, and so is a late first snapshot next to them', async (t) => {
  const { base, root, read, until, nextChange } = worktree(t);
  const { id, older } = revisions(base, 'running');
  const [oldest] = Array.from({ length: 16 }, () => start(root));
  await read();
  await settled();
  putWorkUnit(oldest!.id, oldest!.seq, { title: 'Oldest moved' }, { root });
  await until((unit) => unit?.title === 'Oldest moved');
  mkdirSync(path.join(root, id));
  await settled();
  const bytes = JSON.stringify({ ...JSON.parse(older.toString()), at: Date.now() });
  const changed = nextChange();
  writeFileSync(path.join(root, id, 'work.json'), bytes);
  await changed;
  assert.equal((await read())?.id, id);
});

test("a linked worktree's own origin is part of the target", async (t) => {
  const { base, cwd, observer, row, nextChange } = worktree(t);
  git(cwd, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
  git(cwd, 'config', 'extensions.worktreeConfig', 'true');
  const linked = path.join(base, 'linked');
  git(cwd, 'worktree', 'add', '-q', linked);
  const { path: root } = resolveWorkRoot({ cwd: linked });
  const unit = start(root);
  const argv = [process.execPath, '-e', '0'];
  await proveWorkUnit(unit.id, unit.seq, { argv, cwd: linked, recorder: 'test' }, { root });
  const verified = async () =>
    (await observer.list([{ ...row, cwd: linked }], 'me'))[0]?.observableWork?.verifiedPass;
  assert.equal(await verified(), true);
  await settled();
  const changed = nextChange();
  git(linked, 'config', '--worktree', 'remote.origin.url', 'https://github.com/acme/other.git');
  await changed;
  assert.equal(await verified(), false);
});

test('a corrupt or conflicting unit disappears and its neighbours stay', async (t) => {
  const { root, observer, row, read, nextChange } = worktree(t);
  const unit = start(root, { title: 'Good' });
  const bad = start(root, { title: 'Bad' });
  assert.equal((await read())?.title, 'Bad');
  const file = path.join(root, bad.id, 'work.json');
  const original = findWorkUnit(root, bad.id)!.bytes;
  const publish = async (bytes: string | Uint8Array) => {
    const changed = nextChange();
    writeFileSync(file, bytes);
    await changed;
    return read();
  };
  assert.equal((await publish('{"v":1'))?.id, unit.id);
  assert.equal((await publish(original))?.id, bad.id);
  // Two different snapshots with one seq: neither is shown.
  const conflict = JSON.stringify({ ...bad, title: 'Rewritten' });
  assert.equal((await publish(conflict))?.id, unit.id);
  assert.equal((await observer.list([row], 'me')).length, 1);
});

test('a worktree is let go only when no owner lists a live session in it', async (t) => {
  const { root, observer, row, nextChange } = worktree(t);
  const unit = start(root);
  await observer.list([row], 'me');
  await observer.list([row], 'you');
  await observer.list([], 'me');
  const changed = nextChange();
  putWorkUnit(unit.id, unit.seq, { title: 'Renamed' }, { root });
  await changed;

  await observer.list([], 'you');
  let notified = false;
  observer.onChange(() => (notified = true));
  const { seq } = findWorkUnit(root, unit.id)!.snapshot;
  putWorkUnit(unit.id, seq, { title: 'Unseen' }, { root });
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(notified, false);
});

test('display text hides credentials and home paths, on one bounded line', () => {
  const token = `ghp_${'a'.repeat(36)}`;
  assert.equal(displayText(`Push with ${token}`, 120), 'Push with [redacted]');
  assert.equal(displayText(`Read ${homedir()}/a\nnow`, 120), 'Read ~/a now');
  assert.equal([...displayText('😀'.repeat(200), 120)].length, 120);
});
