import assert from 'node:assert/strict';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { NativeCheckpoints } from './checkpoint.js';
import { allEvents, setup, testRepository, until } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';

const allowed = () => {};

async function checkout(t: TestContext) {
  const { repo, git } = testRepository();
  const indexDir = mkdtempSync(join(tmpdir(), 'native-restore-index-'));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(indexDir, { recursive: true, force: true });
  });
  const checkpoints = (await NativeCheckpoints.open(repo, 'session', { indexDir }))!;
  const file = (name: string) => join(repo, name);
  const read = (name: string) =>
    existsSync(file(name)) ? readFileSync(file(name), 'utf8') : undefined;
  /** Everything a restore must leave alone. */
  const gitState = () => ({
    head: git('rev-parse', 'HEAD'),
    branch: git('symbolic-ref', 'HEAD'),
    branches: git('for-each-ref', 'refs/heads'),
    index: git('ls-files', '--stage'),
    indexFile: readFileSync(join(repo, '.git/index')).toString('hex'),
  });
  return { repo, git, checkpoints, file, read, gitState };
}

test('a restore puts back an edit, a deletion, an untracked file and a mid-turn commit, and its undo returns them', async (t) => {
  const { git, checkpoints, file, read, gitState } = await checkout(t);
  writeFileSync(file('gone.txt'), 'keep me\n');
  writeFileSync(file('committed.txt'), 'v1\n');
  git('add', '.');
  git('commit', '-q', '-m', 'files');
  writeFileSync(file('staged.txt'), 'staged\n');
  git('add', 'staged.txt');
  writeFileSync(file('draft.txt'), 'untracked before the turn\n');
  const before = await checkpoints.take();

  // The turn: an edit, a deletion, an untracked file edited and one added, and a commit.
  writeFileSync(file('README.md'), 'edited\n');
  rmSync(file('gone.txt'));
  writeFileSync(file('draft.txt'), 'untracked after\n');
  mkdirSync(file('new'));
  writeFileSync(file('new/file.txt'), 'new\n');
  writeFileSync(file('committed.txt'), 'v2\n');
  git('commit', '-q', '-m', 'mid-turn', '--', 'committed.txt');
  const after = {
    'README.md': 'edited\n',
    'gone.txt': undefined,
    'draft.txt': 'untracked after\n',
    'new/file.txt': 'new\n',
    'committed.txt': 'v2\n',
    'staged.txt': 'staged\n',
  };
  const files = () => Object.fromEntries(Object.keys(after).map((name) => [name, read(name)]));
  assert.deepEqual(files(), after);
  const state = gitState();

  const restored = (await checkpoints.restore(before, allowed))!;
  assert.deepEqual(files(), {
    'README.md': 'base\n',
    'gone.txt': 'keep me\n',
    'draft.txt': 'untracked before the turn\n',
    'new/file.txt': undefined,
    'committed.txt': 'v1\n',
    'staged.txt': 'staged\n',
  });
  assert.equal(restored.incomplete, undefined);
  assert.deepEqual(restored.changes.files.map((entry) => entry.path).sort(), [
    'README.md',
    'committed.txt',
    'draft.txt',
    'gone.txt',
    'new/file.txt',
  ]);
  assert.deepEqual(gitState(), state, 'HEAD, the index and branches did not move');

  // The undo is a restore of the safety checkpoint, and can itself be undone.
  const undone = (await checkpoints.restore(restored.changes.from!, allowed))!;
  assert.deepEqual(files(), after);
  assert.deepEqual(gitState(), state);
  await checkpoints.restore(undone.changes.from!, allowed);
  assert.equal(read('README.md'), 'base\n');
  assert.deepEqual(gitState(), state);
});

test('a restore refuses to write over an ignored file, a missing checkpoint and a late objection', async (t) => {
  const { checkpoints, file, read } = await checkout(t);
  writeFileSync(file('settings'), 'checkpointed\n');
  const before = await checkpoints.take();
  // Ignored during the turn, so no checkpoint holds what it says now.
  writeFileSync(file('.gitignore'), 'settings\nold/\n');
  rmSync(file('settings'));
  await checkpoints.take();
  writeFileSync(file('settings'), 'only copy\n');
  await assert.rejects(checkpoints.restore(before, allowed), /settings is in the way/);
  assert.equal(read('settings'), 'only copy\n');
  assert.equal(read('.gitignore'), 'settings\nold/\n');

  rmSync(file('settings'));
  await assert.rejects(
    checkpoints.restore(before, () => Promise.reject(new Error('a session opened'))),
    /a session opened/,
  );
  assert.equal(read('settings'), undefined);
  assert.equal(await checkpoints.restore('0'.repeat(40), allowed), undefined);

  // Ignored files that are not in the way stay.
  mkdirSync(file('old'));
  writeFileSync(file('old/cache'), 'cache\n');
  assert.ok(await checkpoints.restore(before, allowed));
  assert.equal(read('settings'), 'checkpointed\n');
  assert.equal(read('old/cache'), 'cache\n');
});

test('an ignored file where a restored folder goes refuses the restore', async (t) => {
  const { checkpoints, file, read } = await checkout(t);
  mkdirSync(file('data'));
  writeFileSync(file('data/a.txt'), 'a\n');
  const before = await checkpoints.take();
  rmSync(file('data'), { recursive: true });
  writeFileSync(file('.gitignore'), 'data\n');
  writeFileSync(file('data'), 'only copy\n');
  await assert.rejects(checkpoints.restore(before, allowed), /is in the way/);
  assert.equal(read('data'), 'only copy\n');
});

test('a restore leaves files that the state it returns to ignores', async (t) => {
  const { git, checkpoints, file, read } = await checkout(t);
  const older = await checkpoints.take();
  writeFileSync(file('.gitignore'), '/settings\ncache/\n');
  writeFileSync(file('settings'), 'secret\n');
  mkdirSync(file('sub/cache'), { recursive: true });
  writeFileSync(file('sub/cache/a'), 'a\n');
  const ignoring = await checkpoints.take();
  const kept = () => [read('settings'), read('sub/cache/a')];

  // Undo of a restore that took the ignore rules away.
  const restored = (await checkpoints.restore(older, allowed))!;
  assert.equal(read('.gitignore'), undefined);
  const undone = (await checkpoints.restore(restored.changes.from!, allowed))!;
  assert.deepEqual(kept(), ['secret\n', 'a\n']);
  assert.deepEqual(
    undone.changes.files.map((entry) => entry.path),
    ['.gitignore'],
  );
  assert.ok(await checkpoints.restore(undone.changes.from!, allowed), 'and again');

  // A turn that took them away itself; what it added is still deleted.
  writeFileSync(file('settings'), 'edited\n');
  writeFileSync(file('added'), 'added\n');
  assert.equal((await checkpoints.restore(ignoring, allowed))!.incomplete, undefined);
  assert.deepEqual(kept(), ['edited\n', 'a\n']);
  assert.equal(read('added'), undefined);
  assert.equal(git('status', '--porcelain'), '?? .gitignore\n');
});

test('files that cannot be read back after the restore still leave a way to undo it', async (t) => {
  const { checkpoints, file, read } = await checkout(t);
  writeFileSync(file('a.txt'), 'before\n');
  const before = await checkpoints.take();
  writeFileSync(file('a.txt'), 'after\n');
  const restored = (await checkpoints.restore(before, () => chmodSync(file('README.md'), 0)))!;
  assert.equal(restored.incomplete, true);
  assert.equal(read('a.txt'), 'before\n');
  assert.deepEqual(
    restored.changes.files.map((entry) => entry.path),
    ['a.txt'],
  );
  chmodSync(file('README.md'), 0o644);
  await checkpoints.restore(restored.changes.from!, allowed);
  assert.equal(read('a.txt'), 'after\n');
});

function chat(t: TestContext) {
  const fixture = setup();
  const { repo, git } = testRepository();
  const managers: NativeSessionManager[] = [];
  const open = (root: string) => {
    const manager = new NativeSessionManager(root);
    managers.push(manager);
    return manager;
  };
  t.after(async () => {
    for (const manager of managers)
      for (const owner of ['owner', 'other'])
        for (const item of manager.list(owner)) await manager.close(owner, item.id);
    fixture.restore();
    rmSync(repo, { recursive: true, force: true });
  });
  const manager = open(fixture.root);
  const turn = async () => {
    const session = await manager.create('owner', { runner: 'codex', cwd: repo });
    await manager.send('owner', session.id, 'first', 'first');
    const changed = () =>
      allEvents(manager, session.id).find((event) => event.type === 'turn.changes');
    await until(() => Boolean(changed()) && manager.inspect('owner', session.id).state === 'idle');
    return { session, changed: changed()! };
  };
  return { fixture, repo, git, manager, open, turn };
}

/** The disk of a host that died once Git had written: nothing journaled after the intent. */
function diedRestoring(from: string, to: string, id: string): void {
  const lines = readFileSync(join(from, `${id}.journal`), 'utf8').split('\n');
  const intent = lines
    .map((line) => Boolean(line && JSON.parse(line).fileRestore?.writing))
    .lastIndexOf(true);
  assert.ok(intent > 0);
  mkdirSync(to, { mode: 0o700 });
  copyFileSync(join(from, 'metadata.json'), join(to, 'metadata.json'));
  writeFileSync(join(to, `${id}.journal`), `${lines.slice(0, intent + 1).join('\n')}\n`, {
    mode: 0o600,
  });
}

test('a host that dies while restoring leaves an undo, and the resumed agent is told', async (t) => {
  const { fixture, repo, manager, open, turn } = chat(t);
  const { session, changed } = await turn();
  await manager.restoreFiles('owner', session.id, changed.sequence);
  process.kill(manager.inspect('owner', session.id).processPid!, 'SIGKILL');
  await until(() => manager.inspect('owner', session.id).processStopped === true);
  const root = join(fixture.cwd, 'next-state');
  diedRestoring(fixture.root, root, session.id);

  const next = open(root);
  const restores = () =>
    allEvents(next, session.id).filter((event) => event.type === 'files.restored');
  assert.equal(restores().length, 1);
  assert.deepEqual(restores()[0]!.data, { sequence: changed.sequence, incomplete: true });
  assert.equal(existsSync(join(repo, 'effects')), false);
  await next.restoreFiles('owner', session.id, restores()[0]!.sequence);
  assert.equal(readFileSync(join(repo, 'effects'), 'utf8'), 'first\n');
  const input = () => readFileSync(join(repo, 'native-turn.json'), 'utf8');
  await next.send('owner', session.id, 'second', 'second');
  await until(() => /second/.test(input()));
  assert.match(input(), /restored files in this working tree.*effects.*second/);
  await until(() => next.inspect('owner', session.id).state === 'idle');
});

test('a failed session is restored one at a time, and its interrupted restore is not lost', async (t) => {
  const { fixture, repo, manager, open, turn } = chat(t);
  const first = await turn();
  const fail = async (id: string) => {
    process.kill(manager.inspect('owner', id).processPid!, 'SIGKILL');
    await until(() => manager.inspect('owner', id).processStopped === true);
  };
  await fail(first.session.id);
  const second = await turn();
  await fail(second.session.id);
  assert.equal(manager.inspect('owner', first.session.id).state, 'failed');

  // Neither is open, so only the restores themselves keep each other out.
  const restores = await Promise.allSettled(
    [first, second].map(({ session, changed }) =>
      manager.restoreFiles('owner', session.id, changed.sequence),
    ),
  );
  assert.deepEqual(restores.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  const { session, changed } = restores[0]!.status === 'fulfilled' ? first : second;

  const root = join(fixture.cwd, 'next-state');
  diedRestoring(fixture.root, root, session.id);
  const next = open(root);
  const restored = allEvents(next, session.id).filter((event) => event.type === 'files.restored');
  assert.deepEqual(restored[0]?.data, { sequence: changed.sequence, incomplete: true });
  await next.restoreFiles('owner', session.id, restored[0]!.sequence);
  assert.match(readFileSync(join(repo, 'effects'), 'utf8'), /^first\n/);
});

test('a session that starts in a checkout being restored waits until its files are back', async (t) => {
  const { repo, git, manager, turn } = chat(t);
  mkdirSync(join(repo, 'sub'));
  const { session, changed } = await turn();
  await manager.restoreFiles('owner', session.id, changed.sequence);
  const undo = allEvents(manager, session.id).find((event) => event.type === 'files.restored')!;
  // Git takes a while to write this file, and says when it began.
  const writing = join(repo, '.git/writing');
  git('config', 'filter.slow.smudge', `touch '${writing}'; sleep 0.7; cat`);
  writeFileSync(join(repo, '.git/info/attributes'), 'effects filter=slow\n');

  const restoring = manager.restoreFiles('owner', session.id, undo.sequence);
  await until(() => existsSync(writing));
  const starting = manager.create('other', { runner: 'codex', cwd: join(repo, 'sub') });
  await Promise.all([restoring, starting]);
  assert.equal(readFileSync(join(repo, 'effects'), 'utf8'), 'first\n');
  const started = statSync(join(repo, 'sub/native-start.json')).mtimeMs;
  assert.ok(started >= statSync(join(repo, 'effects')).mtimeMs, 'its runner started after');
});

test('a chat restores a turn and undoes it, tells the agent once, and refuses while busy or sharing its checkout', async (t) => {
  const fixture = setup();
  const { repo, git } = testRepository();
  const manager = new NativeSessionManager(fixture.root);
  t.after(async () => {
    for (const item of manager.list('owner')) await manager.close('owner', item.id);
    fixture.restore();
    rmSync(repo, { recursive: true, force: true });
  });
  const session = await manager.create('owner', { runner: 'codex', cwd: repo });
  const events = (type: string) =>
    allEvents(manager, session.id).filter((event) => event.type === type);
  const inputs = () => readFileSync(join(repo, 'native-turn.json'), 'utf8');
  const restore = (sequence: number) => manager.restoreFiles('owner', session.id, sequence);
  const busy = { code: 'NATIVE_SESSION_BUSY' };

  await manager.send('owner', session.id, 'first', 'first');
  // The runner is working on the turn.
  await assert.rejects(restore(1), busy);
  await until(() => events('turn.changes').length === 1);
  const turn = events('turn.changes')[0]!;
  await assert.rejects(restore(1), { code: 'INVALID_PARAMS' });
  await assert.rejects(manager.restoreFiles('other', session.id, turn.sequence));

  // Another owner's session in a subfolder of the same checkout counts too.
  mkdirSync(join(repo, 'sub'));
  const neighbour = await manager.create('other', { runner: 'codex', cwd: join(repo, 'sub') });
  await assert.rejects(restore(turn.sequence), busy);
  assert.ok(existsSync(join(repo, 'effects')));
  await manager.close('other', neighbour.id);

  const head = git('rev-parse', 'HEAD');
  const { changes } = await restore(turn.sequence);
  assert.ok(changes.files.some((file) => file.path === 'effects'));
  assert.equal(existsSync(join(repo, 'effects')), false);
  assert.equal(git('rev-parse', 'HEAD'), head);
  const restored = events('files.restored')[0]!;
  assert.deepEqual(restored.data, { sequence: turn.sequence });
  assert.equal(restored.changes!.from, changes.from);
  await assert.rejects(restore(turn.sequence), /already as they were/);

  await restore(restored.sequence);
  assert.equal(readFileSync(join(repo, 'effects'), 'utf8'), 'first\n');
  assert.deepEqual(events('files.restored')[1]!.data, {
    sequence: restored.sequence,
    undo: true,
  });

  // A host that took over from this one still tells the agent.
  await until(() => manager.inspect('owner', session.id).state === 'idle');
  await manager.send('owner', session.id, 'second', 'second');
  await until(() => events('turn.changes').length === 2);
  assert.match(inputs(), /restored files in this working tree.*effects.*second/);
  assert.equal(events('command.submitted')[1]!.text, 'second');
  await until(() => manager.inspect('owner', session.id).state === 'idle');
  await manager.send('owner', session.id, 'third', 'third');
  await until(() => events('turn.changes').length === 3);
  assert.doesNotMatch(inputs(), /restored files/);
});
