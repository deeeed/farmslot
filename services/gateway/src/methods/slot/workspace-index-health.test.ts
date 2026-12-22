import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { isRecord } from '@farmslot/protocol/recipe';

import { execLocal } from '../../core/exec.js';

import { WORKSPACE_INDEX_HEALTH_PROGRAM } from './workspace-index-health-program.js';
import { workspaceMetadataCommand } from './workspace-metadata-program.js';

test('a packed object is found at any position of a large range, and only on an entry boundary', async () => {
  const program = `import json,hashlib
index_budget=1
${WORKSPACE_INDEX_HEALTH_PROGRAM}
names=sorted(hashlib.sha1(str(i).encode()).digest() for i in range(3000))
data=bytes(1032)+b''.join(names)+bytes(40)
span=lambda oid: pack_has(data,oid,0,len(names))
absent=[hashlib.sha1(('absent%d'%i).encode()).digest() for i in range(3000)]
straddling=data[1032+7:1032+27]
print(json.dumps([all(map(span,names)),any(map(span,absent)),pack_has(data,straddling,0,10),pack_has(data,names[0],1,len(names)),pack_has(data,names[-1],0,len(names)-1)]))
`;
  const result = await execLocal(`python3 - <<'EOF'\n${program}\nEOF`, { timeout: 5000 });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [true, false, false, false, false]);
});

test('Doctor index check reports the indexes its time limit left unread', async (t) => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'index-budget-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  await writeFile(path.join(repo, 'one'), 'one\n');
  execFileSync('git', ['-C', repo, 'add', '.']);
  const roots = [{ slotId: 'fixture', machine: 'fixture', repo, defaultBranch: 'main' }];
  const inspect = async (...budget: number[]) => {
    const result = await execLocal(workspaceMetadataCommand(roots, true, ...budget), {
      timeout: 5000,
    });
    assert.equal(result.exitCode, 0, result.stderr);
    const rows: unknown = JSON.parse(result.stdout);
    assert.ok(Array.isArray(rows) && isRecord(rows[0]));
    return rows[0];
  };
  assert.deepEqual((await inspect()).indexWarnings, []);
  const cut = await inspect(0);
  assert.equal(typeof cut.version, 'string', 'the slot itself is still reported');
  assert.deepEqual(cut.indexErrors, []);
  assert.deepEqual(cut.indexWarnings, [
    'slot Git index not inspected: this host reached its 0 s limit',
  ]);

  // Time can also run out mid-lookup: the index is then unread, not reported as broken. The clock
  // ticks once per check: before the index, before its one loose lookup, before its one pack.
  const tree = execFileSync('git', ['-C', repo, 'write-tree'], { encoding: 'utf8' });
  execFileSync('git', ['-C', repo, 'pack-objects', '-q', '.git/objects/pack/pack'], {
    input: tree,
  });
  execFileSync('git', ['-C', repo, 'prune-packed', '-q']);
  const program = `import json,pathlib
index_budget=8
${WORKSPACE_INDEX_HEALTH_PROGRAM}
gitdir=pathlib.Path('.git')
results=[]
for limit in (1,2,3):
 ticks=iter(range(99));time.monotonic=lambda: next(ticks)
 index_deadline=limit;object_results.clear();index_results.clear()
 results.append([live_index_health(gitdir,gitdir),len(object_results)])
print(json.dumps(results))
`;
  const late = await execLocal(`python3 - <<'EOF'\n${program}\nEOF`, { cwd: repo, timeout: 5000 });
  assert.equal(late.exitCode, 0, late.stderr);
  const unread = [
    {
      indexErrors: [],
      indexWarnings: ['slot Git index not inspected: this host reached its 8 s limit'],
      indexNotes: [],
    },
    0,
  ];
  assert.deepEqual(JSON.parse(late.stdout), [
    unread,
    unread,
    [{ indexErrors: [], indexWarnings: [], indexNotes: [] }, 1],
  ]);
});

test('every slot index is read before any scratch worktree index of a shared store', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'index-order-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'main');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', repo, ...args], {
      stdio: 'pipe',
    });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  await writeFile(path.join(repo, 'one'), 'one\n');
  git('add', '.');
  git(
    ...['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'],
    ...['-c', 'commit.gpgsign=false', 'commit', '-qm', 'test: fixture'],
  );
  // The names sort scratch first, and the first slot's store holds every scratch worktree.
  const scratch = ['a-scratch-1', 'a-scratch-2', 'a-scratch-3'];
  const slots = ['slot-1', 'slot-2'];
  for (const name of [...scratch, ...slots])
    git('worktree', 'add', '-q', '--detach', path.join(root, name));
  const roots = slots.map((slotId) => ({
    slotId,
    machine: 'fixture',
    repo: path.join(root, slotId),
    defaultBranch: 'main',
  }));
  // The clock moves only when an index has been read: `reads` indexes fit in the budget.
  const inspect = async (reads: number) => {
    const command = workspaceMetadataCommand(roots, true, reads).replace(
      '\nvalues=[]\n',
      `
clock=[0];time.monotonic=lambda: clock[0]
index_deadline=index_budget
lookup=missing_objects
def missing_objects(objects,oids,seen=None):
 found=lookup(objects,oids,seen)
 if seen is None: clock[0]+=1
 return found
values=[]
`,
    );
    const result = await execLocal(command, { timeout: 5000 });
    assert.equal(result.exitCode, 0, result.stderr);
    const rows: unknown = JSON.parse(result.stdout);
    assert.ok(Array.isArray(rows));
    return rows.map((row: unknown) => {
      assert.ok(isRecord(row));
      return [row.slotId, row.indexErrors, row.indexWarnings, row.indexNotes];
    });
  };
  const note = (unread: number, limit: number) =>
    `${unread} of 4 scratch worktree index(es) not inspected: this host reached its ${limit} s limit`;
  assert.deepEqual(await inspect(2), [
    ['slot-1', [], [], [note(4, 2)]],
    ['slot-2', [], [], []],
  ]);
  assert.deepEqual(await inspect(3), [
    ['slot-1', [], [], [note(3, 3)]],
    ['slot-2', [], [], []],
  ]);
  assert.deepEqual(await inspect(9), [
    ['slot-1', [], [], []],
    ['slot-2', [], [], []],
  ]);
  // A slot index the budget does not reach is still a warning on that slot alone.
  assert.deepEqual(await inspect(1), [
    ['slot-1', [], [], [note(4, 1)]],
    ['slot-2', [], ['slot Git index not inspected: this host reached its 1 s limit'], []],
  ]);
});

test('Doctor index check accepts native v2/v3/v4 indexes and loose/packed trees, flags broken linked indexes', async (t) => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'index-health-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-C',
        repo,
        ...args,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      },
    ).trim();
  git('init', '-q', '-b', 'main');
  await mkdir(path.join(repo, 'nested'));
  await writeFile(path.join(repo, 'nested/one'), 'one\n');
  await writeFile(path.join(repo, 'nested/two'), 'two\n');
  git('add', '.');
  git('commit', '-qm', 'test: fixture');
  const roots = [{ slotId: 'fixture', machine: 'fixture', repo, defaultBranch: 'main' }];
  const inspect = async (enabled = true) => {
    const result = await execLocal('ulimit -n 32; ' + workspaceMetadataCommand(roots, enabled), {
      timeout: 5000,
    });
    assert.equal(result.exitCode, 0, result.stderr);
    const rows: unknown = JSON.parse(result.stdout);
    assert.ok(Array.isArray(rows) && isRecord(rows[0]));
    return rows[0];
  };
  const index = path.join(repo, '.git/index');
  for (const version of [2, 3, 4]) {
    if (version === 3) git('update-index', '--skip-worktree', 'nested/one');
    git('update-index', `--index-version=${version}`);
    git('write-tree');
    assert.equal((await readFile(index)).readUInt32BE(4), version);
    const row = await inspect();
    assert.deepEqual(row.indexErrors, [], `index version ${version}`);
    assert.deepEqual(row.indexWarnings, [], `index version ${version}`);
  }
  git('repack', '-a', '-d');
  git('prune-packed');
  assert.deepEqual((await inspect()).indexErrors, [], 'packed tree lookup');
  const packDir = path.join(repo, '.git/objects/pack');
  const packFiles = await readdir(packDir);
  for (let i = 0; i < 40; i++) {
    for (const file of packFiles) {
      await copyFile(
        path.join(packDir, file),
        path.join(packDir, `extra-${i}${path.extname(file)}`),
      );
    }
  }
  const tree = git('write-tree');
  const bytes = await readFile(index);
  const broken = Buffer.from(bytes);
  const treeOffset = broken.indexOf(Buffer.from(tree, 'hex'));
  assert.ok(treeOffset > 12);
  broken.fill(0xbb, treeOffset, treeOffset + 20);
  createHash('sha1')
    .update(broken.subarray(0, -20))
    .digest()
    .copy(broken, broken.length - 20);
  const linkedIndex = path.join(repo, '.git/worktrees/retired/index');
  await mkdir(path.dirname(linkedIndex), { recursive: true });
  await writeFile(linkedIndex, broken);
  const failed = await inspect();
  assert.deepEqual(
    failed.indexWarnings,
    [],
    'pack index descriptors are closed under a low fd limit',
  );
  assert.ok(Array.isArray(failed.indexErrors));
  assert.match(
    failed.indexErrors.join('\n'),
    /worktrees\/retired\/index: missing cache-tree object b{40}/,
  );
  assert.equal(
    (await inspect(false)).indexErrors,
    undefined,
    'passive polling does not inspect indexes',
  );
  await writeFile(linkedIndex, bytes);
  assert.deepEqual((await inspect()).indexErrors, []);
  broken[0] = 0;
  await writeFile(linkedIndex, broken);
  const invalid = await inspect();
  assert.ok(Array.isArray(invalid.indexWarnings));
  assert.match(invalid.indexWarnings.join('\n'), /retired\/index: invalid index header/);
});
