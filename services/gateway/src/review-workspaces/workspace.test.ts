import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { mock, test } from 'node:test';

import type { Run } from '@farmslot/protocol';

import type { ReviewWorkspaceAdmission } from './admission.js';
import { workspaceGitFixture as fixture } from './workspace-git.test-support.js';

const runs = new Map<string, Run>();
const persisted: Run[] = [];
// The gateway lifecycle recipe covers real tmux cleanup; these tests isolate Git ownership.
mock.module('../runtime/workspace-terminal.js', {
  namedExports: { workspaceTerminalOperation: async () => [] },
});
let nativeStateRoot = '';
mock.module('../runs/store.js', {
  namedExports: {
    getRun: (id: string) => runs.get(id),
    getAllRuns: () => [...runs.values()],
    getAllRunsWithArchived: async () => [...runs.values()],
    getRunWithArchived: async (id: string) => runs.get(id),
    claimReviewWorkspaceTransfer: () => {
      throw new Error('Unexpected workspace transfer');
    },
    updateRun: (id: string, patch: Partial<Run>) => Object.assign(runs.get(id)!, patch),
    persistRunNow: async (run: Run) => {
      persisted.push(structuredClone(run));
    },
  },
});
mock.module('../runners/native/node.js', {
  namedExports: {
    execNativeNodeArgv: () => {
      throw new Error('Unexpected remote workspace execution');
    },
    routeNativeExecution: async (owner: string, _method: string, params: { sessionId: string }) => {
      const stateDirectory = path.join(
        nativeStateRoot,
        'workers',
        createHash('sha256').update(owner).digest('hex'),
        params.sessionId,
      );
      mkdirSync(stateDirectory, { recursive: true });
      return { stateDirectory };
    },
  },
});
mock.module('../fleet/node-rpc.js', {
  namedExports: {
    nodeExec: () => {
      throw new Error('Unexpected remote shell execution');
    },
    nodeExecArgv: () => {
      throw new Error('Unexpected remote argv execution');
    },
    sendNodeRequest: () => {
      throw new Error('Unexpected source observation RPC');
    },
  },
});
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'owner';
const { REVIEW_WORKSPACE_SCRIPT, allocateReviewWorkspace, cleanupReviewWorkspace } =
  await import('./workspace.js');

test('cancellation before allocation is durable, idempotent and cleanable without a cache', (t) => {
  const f = fixture(t);
  assert.deepEqual(f.execute('cancel'), { state: 'cancelled' });
  assert.deepEqual(f.execute('cancel'), { state: 'cancelled' });
  assert.throws(() => f.execute(), /Workspace operation was cancelled/);
  assert(!existsSync(f.cache));
  assert(!existsSync(path.join(f.workspace, 'source')));
  assert.throws(() => f.execute('cleanup'), /Workspace operation was cancelled/);
  assert.deepEqual(f.execute('cleanup', {}, true), { state: 'cleaned' });
  assert.deepEqual(f.execute('cleanup', {}, true), { state: 'cleaned' });
  assert.throws(() => f.execute(), /Workspace operation was cancelled/);
});

test('cancellation refuses another identity for the same workspace', (t) => {
  const f = fixture(t);
  f.execute();
  assert.throws(() => f.execute('cancel', { runId: 'another-run' }), /identity conflict/);
  assert.deepEqual(f.execute(), { state: 'ready' });
  assert(!existsSync(path.join(f.workspace, 'cancel.json')));
});

test('review allocation pins real commits, retries without fetching, and retains reports on cleanup', (t) => {
  const f = fixture(t);
  assert.deepEqual(f.execute(), { state: 'ready' });
  const checkout = path.join(f.workspace, 'source');
  assert.equal(readFileSync(path.join(checkout, 'source.txt'), 'utf8'), 'head\n');
  assert.equal(
    execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    f.identity.headSha,
  );
  assert.throws(
    () =>
      execFileSync('git', ['-C', checkout, 'symbolic-ref', '-q', '--short', 'HEAD'], {
        encoding: 'utf8',
        stdio: 'ignore',
      }),
    (error: unknown) => (error as { status: number }).status === 1,
  );
});

test('ready retry survives unavailable upstream and cleanup retains exact source identity and cache refs', (t) => {
  const f = fixture(t);
  f.execute();
  const report = path.join(f.workspace, 'task', 'artifacts', 'review.md');
  writeFileSync(report, 'review findings');
  const sourceSnapshot = readFileSync(path.join(f.workspace, 'identity.json'), 'utf8');
  rmSync(f.source, { recursive: true });
  assert.deepEqual(f.execute(), { state: 'ready' });
  assert.deepEqual(f.execute('cleanup'), { state: 'cleaned' });
  assert.deepEqual(f.execute('cleanup'), { state: 'cleaned' });
  assert.equal(existsSync(path.join(f.workspace, 'source')), false);
  assert.equal(readFileSync(report, 'utf8'), 'review findings');
  assert.equal(readFileSync(path.join(f.workspace, 'identity.json'), 'utf8'), sourceSnapshot);
  for (const [kind, sha] of [
    ['head', f.identity.headSha],
    ['base', f.identity.baseSha],
  ]) {
    assert.equal(
      execFileSync(
        'git',
        ['--git-dir', f.cache, 'rev-parse', `refs/reviews/${f.identity.workspaceId}/${kind}`],
        { encoding: 'utf8' },
      ).trim(),
      sha,
    );
  }
  assert.throws(() => f.execute(), /Workspace was cleaned/);
});

test('changed source identity and dirty checkout fail closed without discarding operator data', (t) => {
  const f = fixture(t);
  f.execute();
  assert.throws(() => f.execute('allocate', { headSha: f.identity.baseSha }), /identity conflict/);
  const unexpected = path.join(f.workspace, 'source', 'unexpected.txt');
  writeFileSync(unexpected, 'retain me');
  assert.throws(() => f.execute('cleanup'), /refusing to discard/);
  assert.equal(readFileSync(unexpected, 'utf8'), 'retain me');
  rmSync(unexpected);
  writeFileSync(path.join(f.workspace, 'source', 'ignored.tmp'), 'ignored but valuable');
  assert.throws(() => f.execute('cleanup'), /refusing to discard/);
});

test('ignored tool runtime state does not block completion of a frozen review checkout', (t) => {
  const f = fixture(t);
  f.execute();
  const runtime = path.join(f.workspace, 'source', '.agent');
  mkdirSync(runtime);
  writeFileSync(path.join(runtime, 'tool-state.json'), '{"status":"finished"}\n');
  const report = path.join(f.workspace, 'task', 'artifacts', 'review.md');
  writeFileSync(report, 'retained review');

  assert.deepEqual(f.execute('cleanup'), { state: 'cleaned' });
  assert.equal(readFileSync(report, 'utf8'), 'retained review');
});

test('node allocation rejects substituted checkout and output directories', (t) => {
  const f = fixture(t);
  f.execute();
  const task = path.join(f.workspace, 'task');
  rmSync(task, { recursive: true });
  symlinkSync(f.source, task);
  assert.throws(() => f.execute(), /directory is not owned/);
  assert.equal(readFileSync(path.join(f.source, 'source.txt'), 'utf8'), 'head\n');
  rmSync(path.join(f.workspace, 'identity.json'));
  assert.throws(() => f.execute(), /no ownership marker/);
});

test('allocator persists binding before Git, rechecks generation, and requires process closure for cleanup', async (t) => {
  const f = fixture(t);
  nativeStateRoot = path.join(f.directory, 'native-sessions');
  const run = {
    id: f.identity.runId,
    flowType: 'review-pr',
    transport: 'native',
    slotId: null,
    nativeOwnerPrincipalId: 'owner',
    project: 'farm',
    reviewWorkspaceTarget: { machine: 'machine' },
    engineState: { generation: 1 },
    reviewWorkspaceSubject: {
      repositoryUrl: f.source,
      headSha: f.identity.headSha,
      baseSha: f.identity.baseSha,
    },
  } as Run;
  runs.set(run.id, run);
  const admission = {
    project: { name: 'farm', repoUrl: f.source },
    pool: { machine: 'machine', host: 'localhost' },
    executionNodeId: 'local',
  } as ReviewWorkspaceAdmission;
  const customRoot = path.join(f.directory, 'external-review-root');
  admission.project.staticReview = { workspace: { root: customRoot, retentionDays: 2 } };
  const options = { ...run.reviewWorkspaceSubject!, assertCurrent: () => undefined };
  const originalPersistCount = persisted.length;
  let checkpoint = 0;
  await assert.rejects(
    allocateReviewWorkspace(run.id, admission, {
      ...options,
      assertCurrent: () => {
        checkpoint += 1;
        if (checkpoint === 3) run.engineState!.generation = 2;
      },
    }),
    /generation changed/,
  );
  assert.equal(persisted.length, originalPersistCount + 1);
  assert.equal(existsSync(run.reviewWorkspace!.checkoutPath), false);
  const binding = await allocateReviewWorkspace(run.id, admission, options);
  assert.deepEqual(binding, persisted.at(-1)!.reviewWorkspace);
  assert.equal(readFileSync(path.join(binding.checkoutPath, 'source.txt'), 'utf8'), 'head\n');
  assert.equal(binding.artifactPath, path.join(binding.taskPath, 'artifacts'));
  assert.equal(binding.retentionDays, 2);
  assert.ok(binding.checkoutPath.startsWith(customRoot + path.sep));
  assert.equal(binding.checkoutPath.startsWith(binding.taskPath), false);
  run.reviewWorkspace!.support = {
    path: path.join(path.dirname(binding.taskPath), 'frozen-support'),
    sha256: 'a'.repeat(64),
    sources: [],
    skills: [],
    environment: {},
  };
  assert.deepEqual(
    (await allocateReviewWorkspace(run.id, admission, options)).support,
    run.reviewWorkspace!.support,
  );
  admission.project.staticReview = {
    workspace: { root: path.join(f.directory, 'new-root'), retentionDays: 14 },
  };
  assert.deepEqual(await allocateReviewWorkspace(run.id, admission, options), run.reviewWorkspace);
  assert.equal(existsSync(path.join(f.directory, 'new-root')), false);
  run.agentContexts = [{ nativeSession: { ownerPrincipalId: 'owner' } }] as Run['agentContexts'];
  await assert.rejects(
    cleanupReviewWorkspace(run.id, { assertCurrent: () => undefined }),
    /process closure/,
  );
  assert.equal(existsSync(binding.checkoutPath), true);
  run.agentContexts![0].nativeSession!.closedAt = new Date().toISOString();
  await cleanupReviewWorkspace(run.id, { assertCurrent: () => undefined });
  assert.equal(existsSync(binding.checkoutPath), false);
});

async function waitUntil(predicate: () => boolean, timeout = 30000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Process fixture did not reach its checkpoint');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function killAllocator(child: ChildProcess): Promise<void> {
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGKILL');
  await exited;
}

for (const phase of ['init-cache', 'fetch', 'add-worktree', 'remove-worktree']) {
  test(`a killed allocator recovers ${phase} and stops the exact surviving Git group`, async (t) => {
    const f = fixture(t);
    if (phase === 'remove-worktree') f.execute();
    let sibling: { workspaceId: string; runId: string } | undefined;
    if (phase === 'add-worktree') {
      sibling = { workspaceId: randomUUID(), runId: 'other-review-run' };
      f.execute('allocate', sibling);
    }
    const report = path.join(f.workspace, 'task', 'artifacts', 'review.md');
    const checkpoint = path.join(f.directory, 'git-checkpoint.json');
    const wrapperDirectory = path.join(f.directory, 'bin');
    mkdirSync(wrapperDirectory);
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const wrapper = `#!${process.execPath}
const fs = require('node:fs');
const {spawnSync,spawn} = require('node:child_process');
const args = process.argv.slice(2);
const phase = ${JSON.stringify(phase)};
const root = ${JSON.stringify(f.root)};
const cache = ${JSON.stringify(f.cache)};
const checkpoint = ${JSON.stringify(checkpoint)};
const matches = phase === 'init-cache' ? args.includes('init') : phase === 'fetch' ? args.includes('fetch') : phase === 'add-worktree' ? args.includes('worktree') && args.includes('add') : args.includes('worktree') && args.includes('remove');
if (matches) {
  if (phase === 'init-cache') fs.mkdirSync(cache,{recursive:true});
  else if (phase === 'fetch') fs.writeFileSync(require('node:path').join(cache,'FETCH_HEAD.lock'),'interrupted fetch');
  else {
    const result=spawnSync(${JSON.stringify(realGit)},args,{stdio:'inherit'});
    if(result.status!==0)process.exit(result.status || 1);
  }
  // A surviving helper must be stopped together with the gated Git process.
  const helper=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
  fs.writeFileSync(checkpoint+'.tmp',JSON.stringify({pid:process.pid,helper:helper.pid}));
  fs.renameSync(checkpoint+'.tmp',checkpoint);
  setInterval(()=>{},1000);
} else {
 const result=spawnSync(${JSON.stringify(realGit)},args,{stdio:'inherit'});
 process.exit(result.status || 0);
}
`;
    writeFileSync(path.join(wrapperDirectory, 'git'), wrapper, { mode: 0o755 });
    const child = spawn(
      process.execPath,
      [
        '-e',
        REVIEW_WORKSPACE_SCRIPT,
        JSON.stringify({
          root: f.root,
          identity: f.identity,
          action: phase === 'remove-worktree' ? 'cleanup' : 'allocate',
        }),
      ],
      {
        env: { ...process.env, PATH: `${wrapperDirectory}:${process.env.PATH}` },
        stdio: ['ignore', 'ignore', 'ignore'],
      },
    );
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    await waitUntil(() => existsSync(checkpoint));
    mkdirSync(path.dirname(report), { recursive: true });
    writeFileSync(report, 'retained through interrupted git');
    const operationPath = readlinkSync(path.join(f.root, 'locks', f.cacheKey));
    const commands = readdirSync(path.join(operationPath, 'commands')).map((id) =>
      path.join(operationPath, 'commands', id),
    );
    const command = commands.find(
      (directory) =>
        JSON.parse(readFileSync(path.join(directory, 'request.json'), 'utf8')).phase === phase,
    )!;
    const supervisor = JSON.parse(readFileSync(path.join(command, 'supervisor.json'), 'utf8'));
    const gitIdentity = JSON.parse(readFileSync(path.join(command, 'git.json'), 'utf8'));
    const checkpointState = JSON.parse(readFileSync(checkpoint, 'utf8'));
    assert.equal(gitIdentity.pid, checkpointState.pid);
    assert.throws(() => f.execute(), /REVIEW_WORKSPACE_OPERATION_PENDING/);
    await killAllocator(child);
    process.kill(supervisor.pid, 0);
    if (phase === 'add-worktree') {
      process.kill(supervisor.pid, 'SIGKILL');
      await waitUntil(() => {
        try {
          process.kill(supervisor.pid, 0);
          return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
          throw error;
        }
      });
    }
    process.kill(checkpointState.helper, 0);
    if (phase === 'add-worktree') {
      const identityFile = path.join(command, 'git.json');
      writeFileSync(
        identityFile,
        JSON.stringify({ ...gitIdentity, start: 'different process lifetime' }),
      );
      assert.throws(() => f.execute(), /process group ownership is unconfirmed/);
      process.kill(checkpointState.helper, 0);
      writeFileSync(identityFile, JSON.stringify(gitIdentity));
    }
    assert.deepEqual(f.execute(phase === 'remove-worktree' ? 'cleanup' : 'allocate'), {
      state: phase === 'remove-worktree' ? 'cleaned' : 'ready',
    });
    assert.equal(readFileSync(report, 'utf8'), 'retained through interrupted git');
    assert.equal(existsSync(path.join(f.cache, 'FETCH_HEAD.lock')), false);
    const live = execFileSync('ps', ['-axo', 'pid=,pgid=,stat='], { encoding: 'utf8' }).split('\n');
    assert.equal(
      live.some((line) => {
        const match = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line);
        return match && Number(match[2]) === supervisor.pid && !match[3].startsWith('Z');
      }),
      false,
    );
    if (phase === 'add-worktree') assert.ok(readdirSync(path.join(f.workspace, 'recovery')).length);
    assert.ok(existsSync(path.join(operationPath, 'recovered.json')));
    if (sibling) {
      assert.equal(
        readFileSync(
          path.join(f.root, 'runs', sibling.workspaceId, 'source', 'source.txt'),
          'utf8',
        ),
        'head\n',
      );
      assert.deepEqual(f.execute('cleanup', sibling), { state: 'cleaned' });
    }
  });
}

test('support retirement holds allocator ownership against another gateway until rename', async (t) => {
  const f = fixture(t);
  const digest = 'a'.repeat(64);
  const support = path.join(f.root, 'support', digest);
  mkdirSync(support, { recursive: true });
  writeFileSync(
    path.join(support, 'manifest.json'),
    JSON.stringify({ version: 1, sha256: digest }),
  );
  const checkpoint = path.join(f.directory, 'retirement-ready');
  const release = path.join(f.directory, 'release-retirement');
  // Pause the real rename while the existing allocator claim is held in a separate process.
  const instrument = `
const originalRename = require('node:fs').renameSync;
require('node:fs').renameSync = (from, to) => {
  if (from === ${JSON.stringify(support)}) {
    require('node:fs').writeFileSync(${JSON.stringify(checkpoint)}, 'ready');
    const deadline = Date.now() + 10000;
    while (!require('node:fs').existsSync(${JSON.stringify(release)})) {
      if (Date.now() > deadline) throw Error('Retirement fixture was not released');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  return originalRename(from, to);
};
`;
  const child = spawn(
    process.execPath,
    [
      '-e',
      instrument + REVIEW_WORKSPACE_SCRIPT,
      JSON.stringify({ root: f.root, action: 'reclaim-support', digests: [digest] }),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (data) => {
    stdout += data;
  });
  child.stderr.on('data', (data) => {
    stderr += data;
  });
  const completed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  await waitUntil(() => existsSync(checkpoint));
  const next = {
    workspaceId: randomUUID(),
    runId: 'another-gateway',
    project: 'different-project',
  };
  assert.throws(() => f.execute('allocate', next), /REVIEW_WORKSPACE_OPERATION_PENDING/);
  assert(existsSync(support));
  writeFileSync(release, 'release');
  assert.equal(await completed, 0, stderr);
  const receipt: { retired: string[] } = JSON.parse(stdout);
  assert.equal(receipt.retired.length, 1);
  assert(!existsSync(support));
  assert(existsSync(path.join(f.root, 'support', receipt.retired[0])));
  const pending = path.join(f.root, 'runs', next.workspaceId);
  mkdirSync(pending, { recursive: true });
  writeFileSync(path.join(pending, 'allocation.json'), JSON.stringify({ state: 'ready' }));
  mkdirSync(support);
  writeFileSync(
    path.join(support, 'manifest.json'),
    JSON.stringify({ version: 1, sha256: digest }),
  );
  assert.deepEqual(
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          '-e',
          REVIEW_WORKSPACE_SCRIPT,
          JSON.stringify({ root: f.root, action: 'reclaim-support', digests: [digest] }),
        ],
        { encoding: 'utf8' },
      ),
    ),
    { retired: [] },
  );
  assert(existsSync(support), 'another allocated workspace still needs its support');
});

test('support retirement does not inspect a workspace retention detached', (t) => {
  const f = fixture(t);
  const digest = 'b'.repeat(64);
  const support = path.join(f.root, 'support', digest);
  mkdirSync(support, { recursive: true });
  writeFileSync(
    path.join(support, 'manifest.json'),
    JSON.stringify({ version: 1, sha256: digest }),
  );
  // Given-up storage being removed: as an ordinary workspace it would not be idle.
  const detached = path.join(f.root, 'runs', '.retention-detached');
  mkdirSync(path.join(detached, 'source'), { recursive: true });
  writeFileSync(path.join(detached, 'allocation.json'), JSON.stringify({ state: 'ready' }));
  const receipt: { retired: string[] } = JSON.parse(
    execFileSync(
      process.execPath,
      [
        '-e',
        REVIEW_WORKSPACE_SCRIPT,
        JSON.stringify({ root: f.root, action: 'reclaim-support', digests: [digest] }),
      ],
      { encoding: 'utf8' },
    ),
  );
  assert.equal(receipt.retired.length, 1);
  assert(!existsSync(support));
});

test('an unmounted configured external volume is rejected before directory creation', (t) => {
  const f = fixture(t);
  const root = '/Volumes/farmslot-unmounted-' + randomUUID();
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          '-e',
          REVIEW_WORKSPACE_SCRIPT,
          JSON.stringify({ root, identity: f.identity, action: 'allocate' }),
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ),
    /volume is not mounted/,
  );
  assert.equal(existsSync(root), false);
});

test('foreign conversation preflight keeps the real checkout intact before any deletion', (t) => {
  const f = fixture(t);
  f.execute();
  const id = randomUUID(),
    file = path.join(f.directory, 'rollout-' + id + '.jsonl');
  writeFileSync(
    file,
    JSON.stringify({
      type: 'session_meta',
      payload: { id: 'foreign', cwd: path.join(f.workspace, 'source') },
    }) + '\n',
  );
  assert.throws(
    () =>
      f.execute('purge', {}, false, {
        session: {
          runnerSessionId: id,
          format: 'codex-jsonl',
          path: file,
          cwd: path.join(f.workspace, 'source'),
        },
      }),
    /does not match the review/,
  );
  assert.equal(readFileSync(path.join(f.workspace, 'source/source.txt'), 'utf8'), 'head\n');
  assert.ok(existsSync(file));
});

test('allocation fetches and retains a contribution base advanced independently from the warm delta', (t) => {
  const f = fixture(t);
  const oldHead = f.identity.headSha;
  f.git('checkout', '--detach', f.identity.baseSha);
  writeFileSync(path.join(f.source, 'main-only.txt'), 'new publication base\n');
  f.git('add', '.');
  f.git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '-m',
    'advance base',
  );
  const contributionBaseSha = f.git('rev-parse', 'HEAD');
  assert.notEqual(contributionBaseSha, oldHead);
  f.execute('allocate', {}, false, { contributionBaseSha });
  const checkout = path.join(f.workspace, 'source');
  assert.equal(
    execFileSync(
      'git',
      ['-C', checkout, 'rev-parse', `refs/reviews/${f.identity.workspaceId}/contribution-base`],
      { encoding: 'utf8' },
    ).trim(),
    contributionBaseSha,
  );
  assert.match(
    execFileSync(
      'git',
      ['-C', checkout, 'diff', '--name-status', `${contributionBaseSha}...${oldHead}`],
      { encoding: 'utf8' },
    ),
    /source.txt/,
  );
});

test('workspace transfer admits native predecessors without .terminal-cancelled while tmux still requires it', (t) => {
  const f = fixture(t);
  f.execute();
  const source = path.join(f.workspace, 'source');
  const oldTask = path.join(f.workspace, 'task');
  writeFileSync(path.join(oldTask, 'report.md'), 'Native prior evidence\n');
  writeFileSync(path.join(f.source, 'source.txt'), 'next head\n');
  f.git('add', '.');
  f.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'next');
  const headSha = f.git('rev-parse', 'HEAD');
  const next = { runId: 'native-next', baseSha: f.identity.headSha, headSha };
  const nextTask = path.join(f.workspace, 'tasks', next.runId);

  assert.throws(
    () =>
      f.execute('allocate', next, false, {
        previousTransport: 'tmux',
        previousIdentity: f.identity,
        previousTaskPath: oldTask,
        taskPath: nextTask,
      }),
    /terminal-cancelled|owned stop receipt/i,
  );

  assert.deepEqual(
    f.execute('allocate', next, false, {
      previousTransport: 'native',
      previousIdentity: f.identity,
      previousTaskPath: oldTask,
      taskPath: nextTask,
    }),
    { state: 'ready' },
  );
  assert.equal(
    execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    headSha,
  );
  assert.equal(readFileSync(path.join(oldTask, 'report.md'), 'utf8'), 'Native prior evidence\n');
  assert.equal(existsSync(path.join(nextTask, 'artifacts')), true);

  // Purging with extraNativeStates removes an orphaned predecessor native state directory
  // (e.g. after a cold fallback) while enforcing the exact same owner/session path checks.
  const ownerHash = createHash('sha256').update(f.identity.owner).digest('hex');
  const priorState = path.join(f.directory, 'workers', ownerHash, 'prior-native-session');
  const nextState = path.join(f.directory, 'workers', ownerHash, 'next-native-session');
  mkdirSync(priorState, { recursive: true });
  mkdirSync(nextState, { recursive: true });
  assert.deepEqual(
    f.execute('purge', next, false, {
      previousTransport: 'native',
      previousIdentity: f.identity,
      previousTaskPath: oldTask,
      taskPath: nextTask,
      session: {
        cwd: source,
        stateDirectory: nextState,
        nativeSessionId: 'next-native-session',
        ownerPrincipalId: f.identity.owner,
        extraNativeStates: [
          {
            stateDirectory: priorState,
            nativeSessionId: 'prior-native-session',
            ownerPrincipalId: f.identity.owner,
          },
        ],
      },
    }),
    { state: 'purged' },
  );
  assert.equal(existsSync(nextState), false);
  assert.equal(existsSync(priorState), false);
});
