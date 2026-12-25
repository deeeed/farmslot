import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { makeRun } from '../run-engine/test-fixtures.js';

import {
  buildNodeSupportActivationCommand,
  type NodeSupportActivationParams,
  persistedNodeSupportRuns,
  wrapNodeSupportReadCommand,
} from './activation.js';
import { nodeSupportInventoryCommand, parseNodeSupportInventory } from './node-inventory.js';
import { referencedNodeSupportHashes } from './support-hash-scan.js';

const exec = promisify(execFile);
// Nodes run newer Pythons than CI may: an invalid escape warns there today and fails later.
process.env.PYTHONWARNINGS = 'error::SyntaxWarning';
const hash = (letter: string) => letter.repeat(64);

/** Lists the node as it is now, as the gateway does, plus run journals a test says were listed. */
function activationCommand(
  params: Omit<NodeSupportActivationParams, 'nodeInventory'>,
  journalled: string[] = [],
): string {
  const listing = nodeSupportInventoryCommand(path.dirname(params.supportDir));
  const { bundles, runIds } = parseNodeSupportInventory(
    execFileSync('/bin/sh', ['-c', listing], { encoding: 'utf8', stdio: 'pipe' }).trim(),
  ) ?? { bundles: {}, runIds: [] };
  return buildNodeSupportActivationCommand({
    ...params,
    nodeInventory: { bundles, runIds: [...runIds, ...journalled] },
  });
}

async function present(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

test('one-shot activation retains persisted non-archived run references without a loaded store', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'support-run-refs-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(
    path.join(directory, 'done.json'),
    JSON.stringify(
      makeRun({
        id: 'done',
        status: 'done',
        steps: [{ name: 'prepare', status: 'done', outputs: { nodeSupportHash: hash('a') } }],
      }),
    ),
  );
  await mkdir(path.join(directory, 'archive'));
  await writeFile(
    path.join(directory, 'archive', 'old.json'),
    JSON.stringify({ bundle: hash('b') }),
  );
  await writeFile(
    path.join(directory, 'archived.json'),
    JSON.stringify({
      ...makeRun({
        id: 'archived',
        steps: [{ name: 'prepare', status: 'done', outputs: { nodeSupportHash: hash('c') } }],
      }),
      archivedAt: 'now',
    }),
  );
  for (const [id, fields] of [
    ['read-only', { readOnly: true }],
    ['unconvertible', { conversionStatus: 'unconvertible-historical' }],
    ['legacy', { readOnly: true, conversionStatus: 'unconvertible-historical' }],
  ] as const) {
    await writeFile(path.join(directory, `${id}.json`), JSON.stringify({ id, ...fields }));
  }
  assert.deepEqual(referencedNodeSupportHashes(await persistedNodeSupportRuns(directory)), [
    hash('a'),
  ]);
  assert.deepEqual(
    referencedNodeSupportHashes([
      {
        ...makeRun({ steps: [{ name: 'prepare', status: 'done', outputs: { hash: hash('d') } }] }),
        readOnly: true,
      },
    ]),
    [],
  );
  // A listed entry whose target vanished produces the same read-time ENOENT as archiving.
  await symlink(path.join(directory, 'removed-run'), path.join(directory, 'vanished.json'));
  assert.deepEqual(referencedNodeSupportHashes(await persistedNodeSupportRuns(directory)), [
    hash('a'),
  ]);
  await writeFile(path.join(directory, 'broken.json'), '{');
  await assert.rejects(persistedNodeSupportRuns(directory));
  await writeFile(path.join(directory, 'broken.json'), JSON.stringify({ id: 'broken' }));
  await assert.rejects(
    persistedNodeSupportRuns(directory),
    /Unreadable node-support run references/,
  );
});

async function fixture(t: test.TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'support-activation-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = path.join(home, 'farmslot-node', 'support');
  await mkdir(root, { recursive: true });
  const bundle = async (id: string) => {
    await mkdir(path.join(root, id), { recursive: true });
    await writeFile(path.join(root, id, 'manifest.json'), JSON.stringify({ hash: id }));
  };
  const pointer = async (name: string, id: string) => {
    const file = path.join(home, name, 'node-support-hash');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${id}\n`);
    return file;
  };
  return { home, root, bundle, pointer };
}

test('activation retains all slot selections and non-archived run references, and prunes the rest', async (t) => {
  const f = await fixture(t);
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map(hash);
  for (const id of ids) await f.bundle(id);
  const mine = await f.pointer('mine', hash('a'));
  const disabled = await f.pointer('disabled-slot', hash('b'));
  const runs = [
    makeRun({
      status: 'done',
      steps: [
        { name: 'prepare', status: 'done', outputs: { nodeSupportDir: `${f.root}/${hash('c')}` } },
      ],
    }),
    makeRun({
      status: 'cancelled',
      steps: [
        {
          name: 'dispatch',
          status: 'done',
          inputs: { command: `bash '${f.root}/${hash('d')}/scripts/worker.sh'` },
        },
      ],
    }),
    {
      ...makeRun({
        steps: [
          {
            name: 'prepare',
            status: 'done',
            outputs: { nodeSupportDir: `${f.root}/${hash('e')}` },
          },
        ],
      }),
      archivedAt: '2026-10-23T00:00:00Z',
    },
  ];
  const command = activationCommand({
    supportDir: path.join(f.root, hash('f')),
    supportHash: hash('f'),
    selectionPath: mine,
    references: { selectionPaths: [mine, disabled], runHashes: referencedNodeSupportHashes(runs) },
    verifyCommand: 'true',
  });
  await exec('/bin/sh', ['-c', command]);
  assert.deepEqual(
    (await readdir(f.root)).filter((id) => /^[a-f0-9]{64}$/.test(id)).sort(),
    ['b', 'c', 'd', 'f'].map(hash),
  );
  assert.equal((await readFile(disabled, 'utf8')).trim(), hash('b'));
  assert.equal((await readFile(mine, 'utf8')).trim(), hash('f'));
});

test('an unreadable selection or failed verification prevents activation and pruning', async (t) => {
  const f = await fixture(t);
  await f.bundle(hash('a'));
  await f.bundle(hash('b'));
  const mine = await f.pointer('mine', hash('a'));
  const unknown = await f.pointer('other-slot', 'not-a-bundle-hash');
  const params = {
    supportDir: path.join(f.root, hash('b')),
    supportHash: hash('b'),
    selectionPath: mine,
    references: { selectionPaths: [mine, unknown], runHashes: [] },
    verifyCommand: 'true',
  };
  await assert.rejects(
    exec('/bin/sh', ['-c', activationCommand(params)]),
    /Invalid node support selection/,
  );
  await assert.rejects(
    exec('/bin/sh', ['-c', activationCommand({ ...params, verifyCommand: 'false' })]),
  );
  assert.equal((await readFile(mine, 'utf8')).trim(), hash('a'));
  assert.ok((await readdir(f.root)).includes(hash('a')));
});

test('a failed activation leads its stderr with the exception, then the traceback', async (t) => {
  const f = await fixture(t);
  await f.bundle(hash('b'));
  const mine = await f.pointer('mine', hash('b'));
  const unknown = await f.pointer('other-slot', 'not-a-bundle-hash');
  const failure = await exec('/bin/sh', [
    '-c',
    activationCommand({
      supportDir: path.join(f.root, hash('b')),
      supportHash: hash('b'),
      selectionPath: mine,
      references: { selectionPaths: [mine, unknown], runHashes: [] },
      verifyCommand: 'true',
    }),
  ]).then(
    () => assert.fail('activation succeeded'),
    (error: { stderr: string }) => error.stderr,
  );
  const [first, second] = failure.split('\n');
  assert.equal(first, `ValueError: Invalid node support selection: ${unknown}`);
  assert.equal(second, 'Traceback (most recent call last):');
});

for (const { state, leftover, otherCase } of [
  { state: 'with no directory', leftover: false, otherCase: false },
  { state: 'that left its directory behind', leftover: true, otherCase: false },
  { state: 'spelled in another case', leftover: true, otherCase: true },
]) {
  test(`a slot repo on an unmounted volume ${state} is named, with nothing created or pruned`, async (t) => {
    const f = await fixture(t);
    for (const id of ['a', 'b'].map(hash)) await f.bundle(id);
    const volumesRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'support-volumes-')));
    t.after(() => rm(volumesRoot, { recursive: true, force: true }));
    const volume = path.join(volumesRoot, 'external');
    if (leftover) await mkdir(volume);
    const spelled = otherCase
      ? path.join(path.dirname(volumesRoot), path.basename(volumesRoot).toUpperCase(), 'external')
      : volume;
    if (otherCase && !(await present(spelled)))
      return t.skip('this disk is case-sensitive: another case is another directory');
    const failure = await exec('/bin/sh', [
      '-c',
      activationCommand({
        supportDir: path.join(f.root, hash('b')),
        supportHash: hash('b'),
        selectionPath: path.join(spelled, 'repo/.agent/node-support-hash'),
        volumesRoot,
        references: { selectionPaths: [], runHashes: [] },
        verifyCommand: 'true',
      }),
    ]).then(
      () => assert.fail('activation succeeded'),
      (error: { stderr: string }) => error.stderr,
    );
    assert.equal(failure, `repo volume not mounted: ${volume}\n`);
    assert.deepEqual(await readdir(volumesRoot), leftover ? ['external'] : []);
    if (leftover) assert.deepEqual(await readdir(volume), []);
    assert.ok((await readdir(f.root)).includes(hash('a')), 'nothing is pruned');
  });
}

test('unknown run inventory selects verified support without pruning bundles or retention journals', async (t) => {
  const f = await fixture(t);
  for (const id of ['a', 'b', 'c'].map(hash)) await f.bundle(id);
  const mine = await f.pointer('mine', hash('a'));
  const journal = path.join(f.root, '.active-run-references', 'unknown.json');
  await mkdir(path.dirname(journal));
  await writeFile(journal, 'unreadable retained ownership');
  const params = {
    supportDir: path.join(f.root, hash('b')),
    supportHash: hash('b'),
    selectionPath: mine,
    references: null,
    verifyCommand: 'false',
  };
  await assert.rejects(exec('/bin/sh', ['-c', activationCommand(params)]));
  assert.equal((await readFile(mine, 'utf8')).trim(), hash('a'));
  const result = await exec('/bin/sh', [
    '-c',
    activationCommand({ ...params, verifyCommand: 'true' }),
  ]);
  assert.deepEqual(JSON.parse(result.stdout), { selected: hash('b'), removed: [] });
  assert.equal((await readFile(mine, 'utf8')).trim(), hash('b'));
  assert.deepEqual(
    (await readdir(f.root)).filter((id) => /^[a-f0-9]{64}$/.test(id)).sort(),
    ['a', 'b', 'c'].map(hash),
  );
  assert.equal(await readFile(journal, 'utf8'), 'unreadable retained ownership');
});

test('pruning ignores staging, active publishers and symlinks outside the bundle root', async (t) => {
  const f = await fixture(t);
  await f.bundle(hash('a'));
  await f.bundle(hash('b'));
  await mkdir(path.join(f.root, '.incoming'));
  await mkdir(path.join(f.root, '.locks', `${hash('b')}.lock`), { recursive: true });
  const outside = path.join(f.home, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'keep'), 'evidence');
  await symlink(outside, path.join(f.root, hash('c')));
  const mine = await f.pointer('mine', hash('a'));
  await exec('/bin/sh', [
    '-c',
    activationCommand({
      supportDir: path.join(f.root, hash('a')),
      supportHash: hash('a'),
      selectionPath: mine,
      references: { selectionPaths: [mine], runHashes: [] },
      verifyCommand: 'true',
    }),
  ]);
  assert.equal(await readFile(path.join(outside, 'keep'), 'utf8'), 'evidence');
  assert.ok((await readdir(f.root)).includes(hash('b')));
  assert.ok((await readdir(f.root)).includes('.incoming'));
});

test('concurrent activations serialize publication, selection and pruning', async (t) => {
  const f = await fixture(t);
  const one = await f.pointer('one', hash('a'));
  const two = await f.pointer('two', hash('b'));
  const activate = (id: string, selectionPath: string) => {
    const dir = path.join(f.root, id);
    const publishCommand = `mkdir -p '${dir}' && printf '%s' '{"hash":"${id}"}' > '${dir}/manifest.json'`;
    return exec('/bin/sh', [
      '-c',
      activationCommand({
        supportDir: dir,
        supportHash: id,
        selectionPath,
        references: { selectionPaths: [one, two], runHashes: [] },
        publishCommand,
        verifyCommand: 'true',
      }),
    ]);
  };
  await Promise.all([activate(hash('c'), one), activate(hash('d'), two)]);
  assert.equal((await readFile(one, 'utf8')).trim(), hash('c'));
  assert.equal((await readFile(two, 'utf8')).trim(), hash('d'));
  assert.ok((await readdir(f.root)).includes(hash('c')));
  assert.ok((await readdir(f.root)).includes(hash('d')));
});

test('a cached read-only bundle survives another activation and preserves command failure status', async (t) => {
  const f = await fixture(t);
  await f.bundle(hash('a'));
  await f.bundle(hash('b'));
  await writeFile(path.join(f.root, hash('a'), 'payload'), 'retained\n');
  await exec('/bin/sh', [
    '-c',
    activationCommand({
      supportDir: path.join(f.root, hash('a')),
      supportHash: hash('a'),
      readerTtlMs: 60_000,
      references: { selectionPaths: [], runHashes: [] },
      verifyCommand: 'true',
    }),
  ]);
  const pointer = await f.pointer('other-project', hash('b'));
  const cached = wrapNodeSupportReadCommand(
    `cat '${f.root}/${hash('a')}/payload'; exit 7`,
    path.join(f.root, hash('a')),
  );
  await assert.rejects(
    exec('/bin/sh', ['-c', cached]),
    (error) => error instanceof Error && 'code' in error && error.code === 7,
  );
  await exec('/bin/sh', [
    '-c',
    activationCommand({
      supportDir: path.join(f.root, hash('b')),
      supportHash: hash('b'),
      selectionPath: pointer,
      references: { selectionPaths: [pointer], runHashes: [] },
      verifyCommand: 'true',
    }),
  ]);
  await assert.rejects(
    exec('/bin/sh', ['-c', cached]),
    (error) => error instanceof Error && 'code' in error && error.code === 7,
  );
  assert.equal(await readFile(path.join(f.root, hash('a'), 'payload'), 'utf8'), 'retained\n');
  // Observe the wrapper's signal before an outer shell can convert it to exit 137.
  await assert.rejects(
    exec('/bin/sh', [
      '-c',
      `exec ${wrapNodeSupportReadCommand('kill -KILL $$', path.join(f.root, hash('a')))}`,
    ]),
    (error) => error instanceof Error && 'signal' in error && error.signal === 'SIGKILL',
  );
});

test('an in-flight read stays protected after its cache reference expires', async (t) => {
  const f = await fixture(t);
  await f.bundle(hash('a'));
  await f.bundle(hash('b'));
  await mkdir(path.join(f.root, '.readers'));
  const lease = path.join(f.root, '.readers', `${hash('a')}.json`);
  await writeFile(lease, JSON.stringify({ expiresAt: Date.now() / 1000 + 60 }));
  const started = path.join(f.home, 'read-started');
  const finish = path.join(f.home, 'read-finish');
  const pointer = await f.pointer('other-project', hash('b'));
  const reader = exec('/bin/sh', [
    '-c',
    wrapNodeSupportReadCommand(
      `touch '${started}'; while ! test -f '${finish}'; do sleep 0.02; done`,
      path.join(f.root, hash('a')),
    ),
  ]);
  let activation: ReturnType<typeof exec> | undefined;
  try {
    const deadline = Date.now() + 2500;
    while (!(await present(started))) {
      assert.ok(Date.now() < deadline, 'the owned read did not start');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await writeFile(lease, JSON.stringify({ expiresAt: 0 }));
    const exclusiveProbe =
      "import fcntl,sys\nf=open(sys.argv[1],'a')\ntry:fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept BlockingIOError:sys.exit(42)\n";
    await assert.rejects(
      exec('python3', ['-c', exclusiveProbe, path.join(f.root, '.activation.lock')]),
      (error) => error instanceof Error && 'code' in error && error.code === 42,
    );
    activation = exec('/bin/sh', [
      '-c',
      activationCommand({
        supportDir: path.join(f.root, hash('b')),
        supportHash: hash('b'),
        selectionPath: pointer,
        references: { selectionPaths: [pointer], runHashes: [] },
        verifyCommand: 'true',
      }),
    ]);
    assert.ok(await present(path.join(f.root, hash('a'))));
  } finally {
    await writeFile(finish, 'finish');
    await reader;
    if (activation) await activation;
  }
  assert.equal(await present(path.join(f.root, hash('a'))), false);
});

test('a read-only command preserves the executing shell and pipefail support', async (t) => {
  const f = await fixture(t);
  await f.bundle(hash('a'));
  const command = wrapNodeSupportReadCommand(
    'set -o pipefail; printf "%s" "$0"',
    path.join(f.root, hash('a')),
  );
  const result = await exec('/bin/bash', ['-c', command]);
  assert.equal(result.stdout, '/bin/bash');
});

test('a read-only zsh command preserves the node no-startup-file policy', async (t) => {
  if (!(await present('/bin/zsh'))) return t.skip('zsh is unavailable on this platform');
  const f = await fixture(t);
  await f.bundle(hash('a'));
  const sentinel = path.join(f.home, 'startup-read');
  await writeFile(
    path.join(f.home, '.zshenv'),
    'touch "$ZDOTDIR/startup-read"; printf unexpected-startup',
  );
  const command = wrapNodeSupportReadCommand('printf expected', path.join(f.root, hash('a')));
  const result = await exec('/bin/zsh', ['-f', '-c', command], {
    env: { ...process.env, ZDOTDIR: f.home },
  });
  assert.equal(result.stdout, 'expected');
  assert.equal(await present(sentinel), false);
});

test('an active run retains an old fixture bundle until it ends, across later selections and fixture refresh', async (t) => {
  const f = await fixture(t);
  for (const id of ['a', 'b', 'c']) await f.bundle(hash(id));
  await writeFile(path.join(f.root, hash('a'), 'payload'), 'active runtime');
  const parity = path.join(f.home, 'slot/temp/farmslot/ci-parity');
  await mkdir(path.dirname(parity), { recursive: true });
  await writeFile(parity, `PROJECT_ROOT="${f.root}/${hash('a')}/projects/fixture"\n`);
  const selected = await f.pointer('slot', hash('b'));
  const active = [{ runId: 'active-run', paths: [parity, selected] }];
  const activate = (id: string, activeRuns = active, endedRunIds: string[] = []) =>
    exec('/bin/sh', [
      '-c',
      activationCommand({
        supportDir: path.join(f.root, hash(id)),
        supportHash: hash(id),
        selectionPath: selected,
        references: { selectionPaths: [selected], runHashes: [], activeRuns, endedRunIds },
        verifyCommand: 'true',
      }),
    ]);
  await activate('b');
  assert.equal(await readFile(path.join(f.root, hash('a'), 'payload'), 'utf8'), 'active runtime');
  await writeFile(parity, `PROJECT_ROOT="${f.root}/${hash('b')}/projects/fixture"\n`);
  await f.bundle(hash('c'));
  await activate('c');
  assert.equal(
    await present(path.join(f.root, hash('a'))),
    true,
    'references observed during the active run remain retained',
  );
  await activate('c', []);
  assert.equal(
    await present(path.join(f.root, hash('a'))),
    true,
    'an unloaded or unrelated caller cannot release active references',
  );
  await activate('c', [], ['active-run']);
  assert.equal(
    await present(path.join(f.root, hash('a'))),
    false,
    'run completion releases its fixture references',
  );
});

test('a failed run keeps the bundle it captured while active, but not later bundles on its slot', async (t) => {
  const f = await fixture(t);
  for (const id of ['a', 'b']) await f.bundle(hash(id));
  const parity = path.join(f.home, 'slot/temp/farmslot/ci-parity');
  await mkdir(path.dirname(parity), { recursive: true });
  const point = (id: string) =>
    writeFile(parity, `PROJECT_ROOT="${f.root}/${hash(id)}/projects/fixture"\n`);
  await point('a');
  const selected = await f.pointer('slot', hash('b'));
  const activate = (id: string, activeRuns: { runId: string; paths: string[] }[]) =>
    exec('/bin/sh', [
      '-c',
      activationCommand({
        supportDir: path.join(f.root, hash(id)),
        supportHash: hash(id),
        selectionPath: selected,
        references: { selectionPaths: [selected], runHashes: [], activeRuns, endedRunIds: [] },
        verifyCommand: 'true',
      }),
    ]);
  // While it runs, the run's fixtures name bundle a.
  await activate('b', [{ runId: 'failed-run', paths: [parity, selected] }]);
  // It fails and its slot is reused: the next run's fixtures name c, then d. The failed run is
  // frozen, not rescanned, so its captured record stays as it was.
  const frozen = [{ runId: 'failed-run', paths: [parity, selected], freeze: true }];
  await f.bundle(hash('c'));
  await point('c');
  await activate('c', frozen);
  await f.bundle(hash('d'));
  await point('d');
  await activate('d', frozen);
  assert.equal(
    await present(path.join(f.root, hash('a'))),
    true,
    'the failed run keeps its bundle',
  );
  assert.equal(
    await present(path.join(f.root, hash('c'))),
    false,
    'a later bundle on the slot is not acquired by the failed run',
  );
});

test('a failed run with no recorded capture is captured once, then frozen', async (t) => {
  const f = await fixture(t);
  for (const id of ['a', 'b']) await f.bundle(hash(id));
  const parity = path.join(f.home, 'slot/temp/farmslot/ci-parity');
  await mkdir(path.dirname(parity), { recursive: true });
  const point = (id: string) =>
    writeFile(parity, `PROJECT_ROOT="${f.root}/${hash(id)}/projects/fixture"\n`);
  const selected = await f.pointer('slot', hash('b'));
  const frozen = [{ runId: 'failed-run', paths: [parity], freeze: true }];
  const activate = (id: string) =>
    exec('/bin/sh', [
      '-c',
      activationCommand({
        supportDir: path.join(f.root, hash(id)),
        supportHash: hash(id),
        selectionPath: selected,
        references: {
          selectionPaths: [selected],
          runHashes: [],
          activeRuns: frozen,
          endedRunIds: [],
        },
        verifyCommand: 'true',
      }),
    ]);
  // Its wrappers name a, but no activation journaled it while it ran (inventory was unavailable).
  await point('a');
  await activate('b');
  assert.equal(await present(path.join(f.root, hash('a'))), true, 'the missing capture is taken');
  await f.bundle(hash('c'));
  await point('c');
  await activate('c');
  await f.bundle(hash('d'));
  await point('d');
  await activate('d');
  assert.equal(await present(path.join(f.root, hash('a'))), true, 'the captured bundle stays');
  assert.equal(
    await present(path.join(f.root, hash('c'))),
    false,
    'after its one capture, the failed run acquires no later bundle',
  );
});

test('only the owning run inventory releases a deleted run journal', async (t) => {
  const f = await fixture(t);
  for (const id of ['a', 'b']) await f.bundle(hash(id));
  const selected = await f.pointer('slot', hash('b'));
  const parity = path.join(f.home, 'ci-parity');
  await writeFile(parity, `PROJECT_ROOT="${f.root}/${hash('a')}/projects/fixture"\n`);
  let generation = 0;
  const activate = (active: boolean, scope: string, runIds: string[]) =>
    exec('/bin/sh', [
      '-c',
      activationCommand({
        supportDir: path.join(f.root, hash('b')),
        supportHash: hash('b'),
        selectionPath: selected,
        references: {
          selectionPaths: [selected],
          runHashes: [],
          activeRuns: active ? [{ runId: 'deleted-owner', paths: [parity] }] : [],
          runInventory: {
            scope,
            runIds,
            generation: String(++generation),
            capturedThrough: String(++generation),
          },
        },
        verifyCommand: 'true',
      }),
    ]);
  await activate(true, 'owning-gateway', ['deleted-owner']);
  await activate(false, 'other-gateway', []);
  assert.equal(
    await present(path.join(f.root, hash('a'))),
    true,
    'another gateway cannot infer deletion',
  );
  await activate(false, 'owning-gateway', []);
  assert.equal(
    await present(path.join(f.root, hash('a'))),
    false,
    'a removed run does not leak its journal indefinitely',
  );
});

test('an older inventory executing last cannot release newer active references', async (t) => {
  const f = await fixture(t);
  for (const id of ['a', 'b']) await f.bundle(hash(id));
  const selected = await f.pointer('slot', hash('b'));
  const parity = path.join(f.home, 'ci-parity');
  await writeFile(parity, `PROJECT_ROOT="${f.root}/${hash('a')}/projects/fixture"\n`);
  const command = (id: string, generation: string, active: boolean, endedRunIds: string[] = []) =>
    activationCommand(
      {
        supportDir: path.join(f.root, hash(id)),
        supportHash: hash(id),
        selectionPath: selected,
        references: {
          selectionPaths: [selected],
          runHashes: [],
          activeRuns: active ? [{ runId: 'new-owner', paths: [parity] }] : [],
          endedRunIds,
          runInventory: {
            scope: 'owning-gateway',
            generation,
            capturedThrough: String(BigInt(generation) + 1n),
            runIds: active ? ['new-owner'] : [],
          },
        },
        verifyCommand: 'true',
      },
      ['new-owner'],
    );
  const stale = command('c', '1', false);
  await exec('/bin/sh', ['-c', command('b', '3', true)]);
  await f.bundle(hash('c'));
  await exec('/bin/sh', ['-c', stale]);
  assert.equal(
    await present(path.join(f.root, hash('a'))),
    true,
    'stale absence cannot release a newer owner',
  );
  await exec('/bin/sh', ['-c', command('c', '1', false, ['new-owner'])]);
  assert.equal(
    await present(path.join(f.root, hash('a'))),
    true,
    'a stale terminal receipt cannot release a newer owner',
  );
  await exec('/bin/sh', ['-c', command('c', '5', false)]);
  assert.equal(
    await present(path.join(f.root, hash('a'))),
    false,
    'a fresh owning inventory can release a deleted owner',
  );
});

test('overlapping captures cannot release an observation completed after their start', async (t) => {
  const f = await fixture(t);
  for (const id of ['a', 'b']) await f.bundle(hash(id));
  const selected = await f.pointer('slot', hash('b'));
  const parity = path.join(f.home, 'ci-parity');
  await writeFile(parity, `PROJECT_ROOT="${f.root}/${hash('a')}/projects/fixture"\n`);
  const capture = (id: string, generation: string, capturedThrough: string, active: boolean) =>
    activationCommand(
      {
        supportDir: path.join(f.root, hash(id)),
        supportHash: hash(id),
        selectionPath: selected,
        references: {
          selectionPaths: [selected],
          runHashes: [],
          activeRuns: active ? [{ runId: 'overlapping-owner', paths: [parity] }] : [],
          runInventory: {
            scope: 'owning-gateway',
            generation,
            capturedThrough,
            runIds: active ? ['overlapping-owner'] : [],
          },
        },
        verifyCommand: 'true',
      },
      ['overlapping-owner'],
    );
  // A starts first; B captures absence; the run starts; A observes it and finishes last.
  const absence = capture('c', '2', '3', false);
  await exec('/bin/sh', ['-c', capture('b', '1', '4', true)]);
  await f.bundle(hash('c'));
  await exec('/bin/sh', ['-c', absence]);
  assert.equal(
    await present(path.join(f.root, hash('a'))),
    true,
    'an overlapping absence cannot release the later observation',
  );
  await exec('/bin/sh', ['-c', capture('c', '5', '6', false)]);
  assert.equal(
    await present(path.join(f.root, hash('a'))),
    false,
    'a capture starting after the observation can release it',
  );
});
