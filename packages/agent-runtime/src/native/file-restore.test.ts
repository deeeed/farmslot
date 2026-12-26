import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { NativeCheckpoints } from './checkpoint.js';
import { allEvents, setup, testRepository, until } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';

const allowed = () => Promise.resolve();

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
