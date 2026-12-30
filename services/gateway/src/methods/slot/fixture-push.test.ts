import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';

import type { NodeLinkCommandEnvelope } from '@farmslot/protocol';

const suite = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fixture-push-')));
const farm = path.join(suite, 'farm');
const pack = path.join(farm, 'projects/demo');
const poolDir = path.join(farm, 'pool');
process.env.NODE_TEST_CONTEXT = '1';
process.env.FARMSLOT_HOME = path.join(suite, 'home');
process.env.FARMSLOT_POOL_DIR = poolDir;
process.env.FARMSLOT_PROJECTS_DIR = path.join(farm, 'projects');
process.env.FARMSLOT_RUNS_DIR = path.join(suite, 'runs');
process.env.FARMSLOT_TEST_STATUS_FILE = path.join(suite, 'status.json');
delete process.env.DOMAIN;
after(() => rm(suite, { recursive: true, force: true }));

await mkdir(poolDir, { recursive: true });
const fixtures = path.join(pack, 'fixtures');
await mkdir(path.join(fixtures, 'kit/deep/empty'), { recursive: true });
await mkdir(path.join(fixtures, 'kit/skipped'), { recursive: true });
await writeFile(
  path.join(pack, 'project.json'),
  JSON.stringify({
    name: 'demo',
    repo: 'example/demo',
    fixtures: {
      templates: [
        { src: 'guide.md', dst: 'GUIDE.md' },
        { src: 'run.sh', dst: 'bin/run.sh' },
        { dst: 'mode.txt', compose: { var: 'FLOW_TYPE', variants: { dev: 'dev.txt' } } },
        { src: 'wins.md', dst: 'kit/wins.md' },
      ],
      directories: [{ src: 'kit', dst: 'kit', exclude: ['*.log', '/skipped/'] }],
    },
  }),
);
for (const [name, content] of Object.entries({
  'guide.md': 'slot {{slot_id}} domain {{domain}} support {{node_support_dir}}\n',
  'run.sh': 'echo hi\n',
  'dev.txt': 'dev\n',
  'wins.md': 'template\n',
  'kit/wins.md': 'directory\n',
  'kit/note.md': 'at {{node_support_dir}}\n',
  'kit/deep/noise.log': 'no\n',
  'kit/deep/tool.py': 'print()\n',
  'kit/skipped/a.md': 'no\n',
}))
  await writeFile(path.join(fixtures, name), content);
await chmod(path.join(fixtures, 'kit/deep/tool.py'), 0o755);
await symlink('note.md', path.join(fixtures, 'kit/link.md'));

const { loadSlotVars } = await import('../../core/index.js');
const { connectNodeAgent } = await import('../../fleet/settling-node.test-support.js');
const { runFixtureSync } = await import('./fixtures.js');
const { fixtureSyncPaths, readFixtureSyncRecordFile } = await import('@farmslot/slot-config');

let sequence = 0;
const logPath = path.join(suite, 'sync.log');

async function remoteSlot(t: TestContext, connect = true) {
  const machine = `push-node-${++sequence}`;
  const slotId = `${machine}-slot`;
  const repo = path.join(suite, machine, 'repo');
  await mkdir(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]).toString();
  git('init', '-q');
  await writeFile(path.join(repo, 'GUIDE.md'), 'upstream\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  await writeFile(
    path.join(poolDir, `${machine}.json`),
    JSON.stringify({
      machine,
      host: 'node.invalid',
      ssh_user: 'nobody',
      project: 'demo',
      platform: 'cli',
      os: process.platform === 'darwin' ? 'darwin' : 'linux',
      env: { FARMSLOT_NODE_LINK_ENABLED: '1' },
      slots: [{ id: slotId, repo, session: slotId }],
    }),
  );
  const node = connect ? await connectNodeAgent(machine, path.join(suite, machine)) : undefined;
  t.after(() => node?.disconnect());
  const vars = await loadSlotVars(slotId);
  const sync = (options: { domain?: string; signal?: AbortSignal } = {}) =>
    runFixtureSync(vars, {
      ...{ slotId, logPath, flowType: 'dev', nodeSupportDir: '/node/support' },
      ...options,
    });
  return { repo, slotId, node, git, sync, record: () => readFixtureSyncRecordFile(slotId) };
}

async function withoutFixtures(t: TestContext) {
  const config = path.join(pack, 'project.json');
  const declared = await readFile(config, 'utf8');
  await writeFile(config, JSON.stringify({ name: 'demo', repo: 'example/demo', fixtures: {} }));
  t.after(() => writeFile(config, declared));
}

test('a remote slot gets the whole plan over its node link and one record of it', async (t) => {
  const { repo, slotId, node, git, sync, record } = await remoteSlot(t);
  await sync({ domain: 'blue' });
  const read = (name: string) => readFile(path.join(repo, name), 'utf8');
  assert.equal(await read('GUIDE.md'), `slot ${slotId} domain blue support /node/support\n`);
  assert.equal(await read('mode.txt'), 'dev\n');
  assert.equal(await read('kit/note.md'), 'at /node/support\n');
  assert.equal(await read('kit/wins.md'), 'template\n', 'a template wins over a directory');
  assert.equal(await readlink(path.join(repo, 'kit/link.md')), 'note.md');
  assert.deepEqual((await readdir(path.join(repo, 'kit'))).sort(), [
    'deep',
    'link.md',
    'note.md',
    'wins.md',
  ]);
  assert.deepEqual((await readdir(path.join(repo, 'kit/deep'))).sort(), ['empty', 'tool.py']);
  for (const script of ['bin/run.sh', 'kit/deep/tool.py'])
    assert.equal((await stat(path.join(repo, script))).mode & 0o100, 0o100, script);
  assert.doesNotMatch(git('status', '--porcelain'), /GUIDE\.md/u);
  assert.match(git('ls-files', '-v', 'GUIDE.md'), /^S /u);

  const outcome = await record();
  assert.equal(outcome.kind, 'applied');
  assert.ok(outcome.kind === 'applied');
  assert.equal(outcome.record.domain, 'blue');
  assert.equal(outcome.record.nodeSupportDir, '/node/support');
  await assert.rejects(readlink(fixtureSyncPaths(slotId).lock), { code: 'ENOENT' });
  // Nothing of the transfer stays behind, and only node-link commands carried it.
  await assert
    .rejects(stat(path.join(repo, '.agent')), { code: 'ENOENT' })
    .catch(async () => assert.deepEqual(await readdir(path.join(repo, '.agent')), []));
  assert.ok(node!.methods.every((method) => method.startsWith('node.link.')));
  const log = await readFile(logPath, 'utf8');
  assert.match(log, /\[PLAN\] GUIDE\.md/u);
  assert.match(log, /\[OK\] kit\/ \(directory\)/u);
  assert.match(log, /\[WARN\] forced fixture patch onto tracked upstream file 'GUIDE\.md'/u);

  // A second sync replaces what the first one installed, links included.
  await sync();
  assert.equal(await read('GUIDE.md'), `slot ${slotId} domain  support /node/support\n`);
});

test('an archive larger than one request arrives whole', async (t) => {
  const { repo, node, sync } = await remoteSlot(t);
  const { randomBytes } = await import('node:crypto');
  const large = randomBytes(1_500_000);
  const source = path.join(fixtures, 'kit/large.bin');
  await writeFile(source, large);
  t.after(() => rm(source));
  await sync();
  assert.ok((await readFile(path.join(repo, 'kit/large.bin'))).equals(large));
  const writes = node!.frames.filter(
    ({ method, params }) =>
      method === 'node.link.command' &&
      (params as NodeLinkCommandEnvelope).command.operation === 'file.write-files',
  );
  assert.ok(writes.length >= 3, String(writes.length));
});

test('an offline node fails the sync at once and names the machine', async (t) => {
  const { repo, sync, record } = await remoteSlot(t, false);
  await assert.rejects(sync(), (error: Error & { failedLogPath?: string }) => {
    assert.match(error.message, /push-node-\d+.*offline/u);
    assert.equal(error.failedLogPath, logPath);
    return true;
  });
  assert.equal(await readFile(path.join(repo, 'GUIDE.md'), 'utf8'), 'upstream\n');
  assert.equal((await record()).kind, 'missing');
});

test('a destination that leaves the checkout changes nothing and stays unapplied', async (t) => {
  const { repo, sync, record } = await remoteSlot(t);
  const outside = path.join(suite, 'outside');
  await mkdir(outside, { recursive: true });
  await symlink(outside, path.join(repo, 'bin'));
  await assert.rejects(sync(), /Fixture sync failed \(exit 1\)/u);
  assert.match(await readFile(logPath, 'utf8'), /parent escapes checkout/u);
  assert.equal(await readFile(path.join(repo, 'GUIDE.md'), 'utf8'), 'upstream\n');
  assert.deepEqual(await readdir(outside), []);
  assert.equal((await record()).kind, 'applying');
});

test('a cancelled sync whose installer may still run stays unconfirmed', async (t) => {
  const { repo, slotId, node, sync, record } = await remoteSlot(t);
  // Holds the installer at its lock until this test lets go.
  const holder = spawn(
    'python3',
    [
      ...['-I', '-c'],
      'import fcntl,os,sys; fcntl.flock(os.open(sys.argv[1], 0), fcntl.LOCK_EX); print("held", flush=True); sys.stdin.read()',
      repo,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  t.after(() => holder.kill('SIGKILL'));
  await once(holder.stdout, 'data');
  const cancel = new AbortController();
  const outcome = sync({ signal: cancel.signal }).then(
    () => assert.fail('the sync was cancelled'),
    (error: Error & { failedLogPath?: string }) => error,
  );
  const installing = () =>
    node!.frames.some(
      ({ method, params }) =>
        method === 'node.link.command' &&
        (params as NodeLinkCommandEnvelope).command.operation === 'process.run',
    );
  while (!installing()) await new Promise((resolve) => setTimeout(resolve, 10));
  // The connection drops without the node saying what became of the installer.
  const { getNode, unregisterByWs } = await import('../../fleet/machine-registry.js');
  const { failRequestsBoundTo } = await import('../../fleet/node-rpc.js');
  const { ws } = getNode(slotId.replace(/-slot$/u, ''))!;
  unregisterByWs(ws);
  failRequestsBoundTo(ws);
  cancel.abort();
  const error = await outcome;
  assert.equal(error.name, 'NodeExecUnconfirmedError', String(error));
  assert.equal(error.failedLogPath, logPath);
  assert.equal((await record()).kind, 'applying');

  // Even a sync with nothing to install must shut that installer out before it reports success.
  await withoutFixtures(t);
  await assert.rejects(sync(), /offline/u);
  assert.equal((await record()).kind, 'applying');
  holder.stdin.end();
  const back = await connectNodeAgent(slotId.replace(/-slot$/u, ''), path.dirname(repo));
  t.after(() => back.disconnect());
  await sync();
  assert.equal((await record()).kind, 'applied');
});

test('a sync cancelled before it starts leaves the last record, even with nothing to install', async (t) => {
  const { sync, record } = await remoteSlot(t);
  await sync({ domain: 'blue' });
  const before = await record();
  await withoutFixtures(t);
  await assert.rejects(sync({ signal: AbortSignal.abort() }), /failed \(exit 130\)/u);
  assert.deepEqual(await record(), before);
});

test('a cancelled sync ends as cancelled, and one sync runs per slot at a time', async (t) => {
  const { repo, sync } = await remoteSlot(t);
  await assert.rejects(sync({ signal: AbortSignal.abort() }), /failed \(exit 130\)/u);
  assert.equal(await readFile(path.join(repo, 'GUIDE.md'), 'utf8'), 'upstream\n');
  // Either may take the lock first.
  const outcomes = await Promise.allSettled([sync(), sync()]);
  const refused = outcomes.filter((outcome) => outcome.status === 'rejected');
  assert.equal(refused.length, 1, refused.map(({ reason }) => String(reason)).join('\n'));
  assert.match(String(refused[0].reason), /Another fixture sync for slot/u);
});
