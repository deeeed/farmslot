// A native eval trial and a node's detached host that a deploy left on another build, through the
// real eval.trial.start on an isolated gateway and node. A busy session keeps the node's host from
// refreshing. Its host.json is then given what an older deploy would have recorded:
//   1. another build only: the trial starts on that host and records its build;
//   2. another eval capsule version, none, or an incompatible protocol: EVAL_NATIVE_HOST_STALE;
//   3. the busy session ends: the host refreshes, and the next trial records the new build.
// The runner is a fixture; no model is called.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type {
  EvalExperimentCreateResult,
  EvalTrialNativeHost,
  EvalTrialStartResult,
  NodesListResult,
  Run,
} from '../../../packages/protocol/src/index.js';
import { writeResultPackageManifest } from '../../../services/gateway/src/evals/package-store.js';
import { makeEvalResultPackage } from '../../../services/gateway/src/run-engine/test-fixtures.js';
import { PIPE_PROJECT, projectPacks, SEED, slotCli } from '../canary/fixtures.mjs';
import { cleanupOnExit, poll, startReaper } from '../lib/isolated-stack.mjs';
import { startRemoteNodeStack } from '../lib/remote-node-stack.mjs';

const root = process.cwd();
const evidence = path.resolve(process.argv[2] ?? 'temp/eval-capsule-drift');
await mkdir(evidence, { recursive: true });
const log = async (event: string, detail?: Record<string, unknown>) => {
  await appendFile(path.join(evidence, 'smoke.jsonl'), JSON.stringify({ event, ...detail }) + '\n');
  console.log(event, detail ? JSON.stringify(detail) : '');
};
const HOLD = '.hold-turn';
/** Native stream-json peer: a turn ends at once, or when `.hold-turn` leaves its directory. */
const fakeClaude = `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('2.1.269'); process.exit(0); }
if (process.argv.includes('auth')) { console.log(JSON.stringify({ loggedIn: true, authMethod: 'api_key' })); process.exit(0); }
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const conversation = process.argv.includes('--resume') ? arg('--resume') : arg('--session-id');
const send = (m) => process.stdout.write(JSON.stringify({ ...m, session_id: conversation }) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request' && m.request?.subtype === 'initialize') {
    send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id } });
    send({ type: 'system', subtype: 'init' });
  }
  if (m.type !== 'user') return;
  send({ type: 'user', message: m.message });
  const timer = setInterval(() => {
    if (fs.existsSync('${HOLD}')) return;
    clearInterval(timer);
    send({ type: 'result', subtype: 'success', is_error: false });
  }, 100);
});
process.on('SIGTERM', () => process.exit(143));
`;

const reaper = startReaper();
let stopStack: (() => Promise<string[]>) | undefined;
let receipt: Record<string, unknown> = { status: 'fail' };
const cleanup = cleanupOnExit(async () => {
  const errors = (await stopStack?.()) ?? [];
  if (errors.length) {
    receipt.status = 'fail';
    process.exitCode = 1;
  } else reaper.done();
  await writeFile(
    path.join(evidence, 'receipt.json'),
    JSON.stringify({ ...receipt, cleanupErrors: errors }, null, 2),
  );
  console.log(errors.length ? `CLEANUP errors ${errors.join('; ')}` : 'CLEANUP clean');
});

try {
  const machine = 'drift-node';
  const [busySlot, ...trialSlots] = [1, 2, 3, 4].map((n) => `${PIPE_PROJECT}-${n}`) as [
    string,
    string,
    string,
    string,
  ];
  const stack = await startRemoteNodeStack({
    root,
    evidence,
    machine,
    nodeLink: true,
    // A tiny fixture: this host's free space is not what the proof is about.
    gatewayEnv: { FARMSLOT_DISPATCH_DISK_FLOOR_GB: '1' },
    slots: [busySlot, ...trialSlots],
    projects: (holds) =>
      projectPacks(holds)
        .filter((pack) => pack.name === PIPE_PROJECT)
        .map((pack) => ({
          ...pack,
          projectJson: {
            ...pack.projectJson,
            // The fixture repository has nothing to install.
            prepare: { default: 'fixture', profiles: { fixture: { phases: ['git'] } } },
          },
        })),
    seeds: { [PIPE_PROJECT]: SEED },
    slotFiles: slotCli(root),
    cliSnapshots: path.join(evidence, '..', 'cli-snapshots'),
    binFiles: () => ({ claude: fakeClaude }),
    ownerTag: 'smoke-eval-capsule-drift',
    reaper,
    onCleanup: (stop) => {
      stopStack = stop;
    },
    log,
  });
  const hostFile = path.join(
    stack.fixture,
    'node-home/native-sessions/nodes',
    machine,
    'host.json',
  );
  type Host = Record<string, unknown> & { pid: number; runtimeBuild: string };
  const readHost = () => JSON.parse(readFileSync(hostFile, 'utf8')) as Host;

  // A busy session holds the host, as an operator's chat does after a deploy.
  const cwd = stack.slotRepo(busySlot);
  writeFileSync(path.join(cwd, HOLD), '');
  const target = { executionNodeId: machine };
  const { session: busy } = await stack.call<{ session: { id: string } }>('native.session.create', {
    ...target,
    runner: 'claude',
    cwd,
  });
  await stack.call('native.session.send', {
    ...target,
    sessionId: busy.id,
    commandId: 'held-turn',
    text: 'hold',
  });
  const current = readHost();
  assert.equal(current.evalCapsuleVersion, 1, 'the real supervisor recorded its version');

  const node = async () =>
    (await stack.call<NodesListResult>('nodes.list')).nodes.find(
      (entry) => entry.machine === machine,
    );
  const OLD_BUILD = 'd'.repeat(64);
  /** A deploy: the node restarts, and finds the busy host on what an older deploy recorded. */
  const leaveHost = async (change: Record<string, unknown>) => {
    await stack.restartNode(async () => {
      writeFileSync(
        hostFile,
        JSON.stringify({ ...current, runtimeVersion: '0.1.0', runtimeBuild: OLD_BUILD, ...change }),
      );
    });
    const reported = await poll(
      'the node reports the older host',
      async () => {
        const entry = await node();
        return entry?.nativeHostSkew ? entry : undefined;
      },
      30_000,
    );
    assert.equal(reported.nativeHostRuntimeBuild, OLD_BUILD);
    assert.equal(readHost().pid, current.pid, 'the busy host kept running');
    return reported;
  };

  // The reference answer lives outside every slot.
  const answer = path.join(stack.fixture, 'reference');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        ...['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'],
        ...['-c', 'commit.gpgsign=false', '-C', answer, ...args],
      ],
      { encoding: 'utf8', stdio: 'pipe' },
    ).trim();
  execFileSync('git', ['clone', '--no-local', '-q', stack.slotRepo(trialSlots[0]!), answer]);
  const baseSha = git('rev-parse', 'HEAD');
  writeFileSync(path.join(answer, 'src/index.ts'), "export const fixture = 'answer';\n");
  git('commit', '-qam', 'fixture: answer');
  const headSha = git('rev-parse', 'HEAD');
  const packagePath = path.join(answer, 'artifacts/packages/reference.result-package.json');
  await mkdir(path.dirname(packagePath), { recursive: true });
  await writeFile(path.join(answer, 'reference.diff'), git('diff', baseSha, headSha) + '\n');
  await writeResultPackageManifest(
    packagePath,
    makeEvalResultPackage({
      project: PIPE_PROJECT,
      role: 'reference',
      taskProfile: 'dev',
      packageHash: '',
      source: { kind: 'git-ref', ref: headSha, baseSha, headSha },
      baseline: { source: 'local-git', baseSha, capturedAt: new Date().toISOString() },
      diff: {
        source: 'artifact',
        available: true,
        files: 1,
        additions: 1,
        deletions: 1,
        kind: 'contribution',
        baseSha,
        headSha,
        artifactPath: 'reference.diff',
      },
    }),
  );
  const { experimentManifestPath } = await stack.call<EvalExperimentCreateResult>(
    'eval.experiment.create',
    {
      project: PIPE_PROJECT,
      source: { kind: 'package', packagePath },
      taskProfile: 'dev',
      objective: 'Change the exported value.\n\nAcceptance criteria:\n- The value is changed.',
    },
  );
  const start = (trialId: string, slotId: string, isolation: 'capsule' | 'exposed') =>
    stack.call<EvalTrialStartResult>('eval.trial.start', {
      project: PIPE_PROJECT,
      experimentManifestPath,
      axes: {},
      runner: 'claude',
      model: 'haiku',
      transport: 'native',
      isolation,
      review: false,
      postFreezeDebrief: false,
      slotId,
      allowedSlots: [slotId],
      trialId,
    });
  /** Starts a trial and waits until its worker took the task. */
  const dispatched = async (
    trialId: string,
    slotId: string,
    isolation: 'capsule' | 'exposed' = 'capsule',
  ): Promise<Run> => {
    const { run } = await start(trialId, slotId, isolation);
    assert.ok(run, 'the trial created its run');
    return poll(
      `${trialId} dispatched`,
      async () => {
        const latest = (await stack.call<{ run: Run }>('run.get', { runId: run.id })).run;
        await writeFile(path.join(evidence, `${trialId}.json`), JSON.stringify(latest, null, 2));
        assert.ok(!['failed', 'blocked'].includes(latest.status), latest.error ?? latest.status);
        const binding = latest.agentContexts?.find((item) => item.nativeSession)?.nativeSession;
        return binding?.acceptedAt ? latest : undefined;
      },
      120_000,
    );
  };
  const nativeHost = (run: Run): EvalTrialNativeHost | undefined =>
    run.engineState?.evalExperiment?.blind?.nativeHost;
  const workerGeneration = (run: Run) =>
    run.agentContexts?.find((item) => item.nativeSession)?.nativeSession?.generation;

  const refusals: Record<string, string> = {};
  for (const [name, change] of Object.entries({
    'another eval capsule version': { evalCapsuleVersion: 2 },
    'no eval capsule version': { evalCapsuleVersion: undefined },
    'an incompatible protocol': { protocolVersion: 0 },
  })) {
    const reported = await leaveHost(change);
    assert.equal(reported.nativeHostEvalCapsuleIncompatible, true, name);
    await assert.rejects(
      start('refused', trialSlots[0]!, 'capsule'),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, 'EVAL_NATIVE_HOST_STALE', error.message);
        refusals[name] = error.message;
        return true;
      },
    );
    await log(`refused: ${name}`, { message: refusals[name] });
  }

  const reported = await leaveHost({});
  assert.equal(reported.nativeHostEvalCapsuleIncompatible, false);
  const drifted = await dispatched('drifted', trialSlots[0]!);
  await log('admitted on the draining host', { nativeHost: nativeHost(drifted) });
  assert.deepEqual(nativeHost(drifted), {
    workerGeneration: workerGeneration(drifted),
    hostRuntimeBuild: OLD_BUILD,
    hostEvalCapsuleVersion: 1,
    hostUpdatePending: true,
  });
  // A trial on a normal slot has no capsule boundary; its host is recorded all the same.
  const exposed = await dispatched('exposed', trialSlots[2]!, 'exposed');
  await log('a normal-slot trial on the draining host', { nativeHost: nativeHost(exposed) });
  assert.deepEqual(nativeHost(exposed), {
    ...nativeHost(drifted),
    workerGeneration: workerGeneration(exposed),
  });
  assert.equal(readHost().pid, current.pid, 'the trials ran on the host that was draining');
  assert.equal((await node())?.nativeHostSkew, true, 'the refresh is still pending');

  // Nothing holds the host any more: it refreshes by itself, as before this rule.
  for (const { id: runId } of [drifted, exposed])
    await stack.call('run.cancel', { runId, reason: 'proof recorded' });
  rmSync(path.join(cwd, HOLD));
  const refreshed = await poll(
    'the host refreshes once idle',
    async () => {
      const host = existsSync(hostFile) ? readHost() : undefined;
      return host && host.pid !== current.pid && !(await node())?.nativeHostSkew ? host : undefined;
    },
    120_000,
  );
  assert.equal(refreshed.runtimeBuild, current.runtimeBuild);
  const fresh = await dispatched('fresh', trialSlots[1]!);
  await log('admitted on the refreshed host', { nativeHost: nativeHost(fresh) });
  assert.deepEqual(nativeHost(fresh), {
    workerGeneration: workerGeneration(fresh),
    hostRuntimeBuild: refreshed.runtimeBuild,
    hostEvalCapsuleVersion: 1,
    hostUpdatePending: false,
  });
  await stack.call('run.cancel', { runId: fresh.id, reason: 'proof recorded' });
  receipt = {
    status: 'pass',
    refusals,
    drifted: nativeHost(drifted),
    fresh: nativeHost(fresh),
    hostPids: { draining: current.pid, refreshed: refreshed.pid },
  };
} catch (error) {
  receipt = { status: 'fail', error: error instanceof Error ? error.stack : String(error) };
  process.exitCode = 1;
  console.error(error);
} finally {
  await cleanup();
}
