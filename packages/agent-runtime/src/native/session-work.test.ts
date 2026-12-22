import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';

import {
  createWorkUnit,
  findWorkUnit,
  proveWorkUnit,
  putWorkUnit,
  replyToWorkUnit,
  resolveWorkRoot,
  sharesWorktreeRoot,
  unitEvidenceStore,
} from '../observable-work/index.js';

import { SessionWorkObserver } from './session-work.js';
import { displayText } from './session-work-unit.js';

type Row = Pick<
  NativeSessionInfo,
  'cwd' | 'state' | 'startedAt' | 'workerManaged' | 'observableWorkElsewhere'
>;

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.org', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe' },
  );
}

/** A real worktree whose state directory is this test's own. */
function worktree(t: TestContext) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'session-work-')));
  // An inherited explicit root would win over the state directory and receive these units.
  const { XDG_STATE_HOME, OBSERVABLE_WORK_ROOT } = process.env;
  process.env.XDG_STATE_HOME = path.join(base, 'state');
  delete process.env.OBSERVABLE_WORK_ROOT;
  const observer = new SessionWorkObserver();
  const waiting: (() => void)[] = [];
  observer.onChange(() => waiting.splice(0).forEach((resolve) => resolve()));
  /** Resolves with the next change notice; the file watch is what delivers it. */
  const nextChange = () => new Promise<void>((resolve) => waiting.push(resolve));
  t.after(() => {
    observer.close();
    if (XDG_STATE_HOME === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = XDG_STATE_HOME;
    if (OBSERVABLE_WORK_ROOT !== undefined) process.env.OBSERVABLE_WORK_ROOT = OBSERVABLE_WORK_ROOT;
    rmSync(base, { recursive: true, force: true });
  });
  const cwd = path.join(base, 'repo');
  mkdirSync(cwd);
  git(cwd, 'init', '-q');
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'first');
  const { path: root } = resolveWorkRoot({ cwd });
  assert.ok(root.startsWith(path.join(base, 'state')));
  const row: Row = { cwd, state: 'idle' };
  const read = async (extra: Partial<Row> = {}) =>
    (await observer.list([{ ...row, ...extra }], 'me'))[0]?.observableWork;
  return { base, cwd, root, observer, row, read, nextChange };
}

const start = (root: string, extra = {}) =>
  createWorkUnit(
    { producer: 'org.example.agent', title: 'Ship it', state: 'running', ...extra },
    { root },
  );

function treeDigest(directory: string): string {
  const hash = createHash('sha256');
  for (const name of readdirSync(directory, { recursive: true, encoding: 'utf8' }).sort()) {
    const file = path.join(directory, name);
    const stats = statSync(file);
    hash.update(`${name}:${stats.mtimeMs}:${stats.ino}`);
    if (stats.isFile()) hash.update(readFileSync(file));
  }
  return hash.digest('hex');
}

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
  });
  assert.equal(treeDigest(root), before);
  const others: Row[] = [
    { ...row, state: 'closed' },
    { ...row, state: 'failed' },
    { ...row, workerManaged: true },
  ];
  assert.deepEqual(await observer.list(others, 'me'), others);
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
  assert.equal((await read({ startedAt: new Date(2_500).toISOString() }))?.id, finished.id);
  assert.equal(await read({ startedAt: new Date(3_500).toISOString() }), undefined);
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
  const { cwd, root, read, nextChange } = worktree(t);
  const prove = async (command: string[]) => {
    const unit = start(root, { title: command.join(' ').slice(0, 40) });
    await proveWorkUnit(unit.id, unit.seq, { argv: command, cwd, recorder: 'test' }, { root });
    return unit.id;
  };
  const failed = await prove([process.execPath, '-e', 'process.exit(1)']);
  const first = await read();
  assert.equal(first?.id, failed);
  assert.equal(first?.verifiedPass, false);

  let changed = nextChange();
  const passed = await prove([process.execPath, '-e', '0']);
  await changed;
  const verified = await read();
  assert.equal(verified?.id, passed);
  assert.equal(verified?.verifiedPass, true);

  changed = nextChange();
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'second');
  await changed;
  assert.equal((await read())?.verifiedPass, false);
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
  const { cwd, root, read, nextChange } = worktree(t);
  git(cwd, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
  const prove = async () => {
    const unit = start(root);
    const argv = [process.execPath, '-e', 'console.log("ok")'];
    await proveWorkUnit(unit.id, unit.seq, { argv, cwd, recorder: 'test' }, { root });
    return unitEvidenceStore(root, unit.id);
  };
  const store = await prove();
  assert.equal((await read())?.verifiedPass, true);
  let changed = nextChange();
  git(cwd, 'remote', 'set-url', 'origin', 'https://github.com/acme/other.git');
  await changed;
  assert.equal((await read())?.verifiedPass, false);
  changed = nextChange();
  git(cwd, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
  await changed;
  assert.equal((await read())?.verifiedPass, true);

  changed = nextChange();
  const blobs = path.join(store, 'blobs', 'sha256');
  for (const name of readdirSync(blobs)) writeFileSync(path.join(blobs, name), 'no');
  await changed;
  assert.equal((await read())?.verifiedPass, false);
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
  await new Promise((resolve) => setTimeout(resolve, 400));
  writeFileSync(path.join(root, id, 'work.json'), older);
  await changed;
  assert.equal((await read())?.id, id);
});

test('a unit that went away does not come back older or reopened', async (t) => {
  for (const last of ['running', 'done']) {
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
  }
});

test('a chat with its own Observable Work root shows no unit of its worktree', async (t) => {
  const { root, observer, row } = worktree(t);
  start(root);
  const other: Row = { ...row, observableWorkElsewhere: true };
  assert.deepEqual(await observer.list([other], 'me'), [other]);
  const env = { HOME: '/home/a' };
  assert.equal(sharesWorktreeRoot(env, env), true);
  assert.equal(sharesWorktreeRoot({ ...env, OBSERVABLE_WORK_ROOT: '/units' }, env), false);
  assert.equal(sharesWorktreeRoot({ ...env, XDG_STATE_HOME: '/state' }, env), false);
  assert.equal(sharesWorktreeRoot({ HOME: '/home/b' }, env), false);
  // Another spelling of the same directory is the same collection.
  assert.equal(sharesWorktreeRoot({ ...env, XDG_STATE_HOME: '/home/a/.local/state' }, env), true);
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
