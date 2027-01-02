// Opt-in isolated proof: what a refused COMPLETE does to the slot of a blind trial, of a trial
// whose evidence cannot be copied, of an ordinary run, and of a trial whose recording does not
// fit the local spool while its archive volume is unmounted; and that a trial whose REVIEW fails
// keeps its slot, so replaying REVIEW still judges the same frozen output. Real engine, store, RPC, Git and
// tmux panes (its own server) on a disposable root; no model.
//
// Run from services/gateway:
// TSX_TSCONFIG_PATH=tsconfig.json node --import tsx --experimental-test-module-mocks --test --test-force-exit src/run-engine/trial-completion-refusal.rpc.live.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { hostname, userInfo } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { FLOW_STEPS, isCompletionPrerequisiteFailure, Methods, type Run } from '@farmslot/protocol';
import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { createNativeProofFixture } from '../runtime/native-proof-fixture.live-support.js';

const PROJECT = 'trial-refusal-proof';
// The last case moves the store to the capped spool, so it stays last.
const CASES = [
  'trial',
  'trial-without-evidence',
  'ordinary',
  'trial-review-failed',
  'trial-over-quota',
] as const;
const NOTES = 'What the worker found.\n';
const WORKER_START_MS = 15_000;

test('a refused completion frees only the slot of a trial whose evidence is kept', async (t) => {
  const root = await realpath(await mkdtemp('/tmp/trial-refusal-'));
  // Never the operator's own gateway home: its settings name the live artifact store.
  for (const key of Object.keys(process.env))
    if (/^(FARMSLOT_|GATEWAY_|GIT_CONFIG)/.test(key)) delete process.env[key];
  const home = path.join(root, 'home');
  process.env.FARMSLOT_HOME = home;
  for (const dir of ['pool', 'scripts', 'services/gateway', `projects/${PROJECT}`, 'bin'])
    await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(path.join(root, 'CLAUDE.md'), '# Disposable trial proof\n');
  await writeFile(path.join(root, 'services/gateway/package.json'), '{}');
  await writeFile(path.join(root, 'scripts/dev.sh'), '#!/bin/sh\nexit 1\n');
  await writeFile(path.join(root, 'scripts/sync-fixtures.sh'), '#!/bin/sh\nexit 0\n');
  // Every tmux call goes to this proof's own server, named by socket so it has no fallback.
  const socket = path.join(root, 'tmux.sock');
  const realTmux = execFileSync('which', ['tmux'], { encoding: 'utf8' }).trim();
  await writeFile(
    path.join(root, 'bin/tmux'),
    `#!/bin/sh\nexec '${realTmux}' -S '${socket}' "$@"\n`,
    { mode: 0o755 },
  );
  // Stands in for the worker CLI: it stays open until it is stopped.
  await writeFile(
    path.join(root, 'bin/pi'),
    [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      "fs.mkdirSync('.agent', { recursive: true });",
      "fs.writeFileSync('.agent/worker.tmp', String(process.pid));",
      "fs.renameSync('.agent/worker.tmp', '.agent/worker.pid');",
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const tmux = (...args: string[]) =>
    execFileSync(realTmux, ['-S', socket, ...args], { encoding: 'utf8' }).trim();
  t.after(() => tmux('kill-server'));
  delete process.env.TMUX;
  delete process.env.TMUX_PANE;
  process.env.PATH = path.join(root, 'bin') + path.delimiter + process.env.PATH;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        ...['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'],
        ...['-c', 'commit.gpgsign=false', ...args],
      ],
      { cwd, encoding: 'utf8', stdio: 'pipe' },
    ).trim();
  const origin = path.join(root, 'origin');
  await mkdir(origin);
  git(origin, 'init', '-q', '-b', 'main');
  await writeFile(path.join(origin, '.gitignore'), '.agent/\n.task/\n');
  await writeFile(path.join(origin, 'source.ts'), 'export const answer = 1;\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-qm', 'test: fixture');
  const baseSha = git(origin, 'rev-parse', 'HEAD');
  for (const name of CASES) git(root, 'clone', '-q', origin, name);
  await writeFile(
    path.join(root, 'projects', PROJECT, 'project.json'),
    JSON.stringify({
      name: PROJECT,
      repo_url: origin,
      default_branch: 'main',
      paths: { runtime_dir: '.agent', artifact_dir: '.task' },
      hooks: {},
      review: { enabled: true, runner: 'codex', model: 'gpt-5.5', effort: 'high' },
    }),
  );
  await writeFile(
    path.join(root, 'pool/fixture.json'),
    JSON.stringify({
      machine: hostname(),
      host: 'localhost',
      ssh_user: userInfo().username,
      os: process.platform,
      platform: 'cli',
      project: PROJECT,
      slots: CASES.map((id) => ({
        id,
        enabled: true,
        mode: 'dispatch',
        repo: path.join(root, id),
        session: id,
      })),
    }),
  );
  const statusFile = path.join(root, 'status.json');
  process.env.FARMSLOT_TEST_STATUS_FILE = statusFile;
  await writeFile(
    statusFile,
    JSON.stringify({
      slots: CASES.map((slot) => ({
        slot,
        machine: hostname(),
        project: PROJECT,
        platform: 'cli',
        lifecycle: 'busy',
        phase: 'working',
        slot_epoch: 1,
      })),
    }),
  );
  const fixture = await createNativeProofFixture(t, root);
  const { createRun, getRun, updateRun } = await import('../runs/store.js');
  const { readSlotRow, updateSlotStatus } = await import('../core/index.js');
  const { getOrchestratorTaskRoot } = await import('../core/config.js');
  const { initRunEngine, startRun } = await import('./orchestrator.js');
  const { resolveWorkerTerminalContract } = await import('../tasks/worker-terminal-contract.js');
  const { freezeBlindTrialFirstOutput } = await import('../evals/blind-trial.js');
  const { freezeEvalWorkerFacts } = await import('./eval-worker-facts.js');
  const { readOptionalRetainedRunText } = await import('../run-completion/retained-artifacts.js');
  const { writeResultPackageManifest } = await import('../evals/package-store.js');
  const { makeEvalResultPackage } = await import('./test-fixtures.js');
  initRunEngine(() => {});
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
  };
  const rows: Record<string, Record<string, unknown>> = {};
  for (const slotId of CASES) {
    const repo = path.join(root, slotId);
    const isTrial = slotId !== 'ordinary';
    git(repo, 'switch', '-q', '-c', `eval/${slotId}`);
    await writeFile(path.join(repo, 'source.ts'), 'export const answer = 2;\n');
    const run = createRun({
      project: PROJECT,
      flowType: 'dev',
      mode: 'autonomous',
      ticketOrPr: `fixture/${slotId}#1`,
      slotId,
      runner: 'pi',
      model: 'fixture',
      completionPolicy: 'artifact-only',
    });
    await updateSlotStatus(slotId, {
      current_run_id: run.id,
      lifecycle: 'busy',
      phase: 'working',
      slot_epoch: 1,
    });
    const task = path.join(getOrchestratorTaskRoot(PROJECT), 'dev', run.id, 'TASK.md');
    await mkdir(path.dirname(task), { recursive: true });
    await writeFile(task, '# Refused completion fixture\n');
    await mkdir(path.join(path.dirname(task), 'inputs'));
    await writeFile(
      path.join(path.dirname(task), 'inputs/worker-terminal-contract.json'),
      JSON.stringify({
        ...resolveWorkerTerminalContract(null, 'dev', { mode: 'autonomous' }),
        recordedEvidenceContractVersion: 1,
      }),
    );
    await writeFile(
      path.join(path.dirname(task), 'inputs/handoff.json'),
      JSON.stringify({ attemptId: run.id, project: PROJECT, flow: 'dev' }),
    );
    const packagePath = path.join(root, 'evals', slotId, 'artifacts/packages/candidate.json');
    await writeResultPackageManifest(
      packagePath,
      makeEvalResultPackage({ status: 'draft', finalizedAt: undefined, runId: run.id }),
    );
    updateRun(run.id, {
      status: 'completing',
      branch: `eval/${slotId}`,
      taskFile: task,
      recordedEvidenceContractVersion: 1,
      ...(isTrial
        ? {
            lane: 'comparison' as const,
            engineState: {
              ...run.engineState,
              evalExperiment: {
                experimentId: 'fixture',
                experimentKey: 'fixture',
                experimentManifestPath: path.join(root, 'evals', slotId, 'manifest.json'),
                packagePath,
                candidateStrategyFingerprint: 'fixture',
                trialId: slotId,
                // A reviewer that cannot launch: its runner does not support the model.
                ...(slotId === 'trial-review-failed'
                  ? { reviewRunner: 'codex', reviewModel: 'opus' }
                  : { review: false as const }),
                blind: {
                  version: 1 as const,
                  executionPolicy: 'normal-slot' as const,
                  baseSha,
                  problemDigest: 'fixture',
                  referenceCommits: [],
                  referencePatchId: 'fixture',
                  forbiddenInputs: [],
                  workspace: { slotId, slotEpoch: 1, preparedAt: new Date().toISOString() },
                },
              },
            },
          }
        : {}),
      steps: FLOW_STEPS.dev.map((name, at) => ({
        name,
        status:
          at < FLOW_STEPS.dev.indexOf(slotId === 'trial-review-failed' ? 'review' : 'complete')
            ? 'done'
            : 'pending',
      })),
    });
    // The worker is still open in its pane when COMPLETE is refused, as a dispatch leaves it.
    const [paneId, panePid] = tmux(
      ...['new-session', '-d', '-P', '-F', '#{pane_id} #{pane_pid}', '-s', slotId, '-n', 'dev'],
      ...['-c', repo, '/bin/sh'],
    ).split(' ');
    tmux('send-keys', '-t', paneId, path.join(root, 'bin/pi'), 'Enter');
    const pidFile = path.join(repo, '.agent/worker.pid');
    const deadline = Date.now() + WORKER_START_MS;
    while (!existsSync(pidFile)) {
      if (Date.now() > deadline)
        throw new Error(
          `${slotId} worker did not start in ${WORKER_START_MS} ms: ${tmux('capture-pane', '-p', '-t', paneId)}`,
        );
      await delay(50, undefined, { signal: t.signal });
    }
    const workerPid = Number(await readFile(pidFile, 'utf8'));
    updateRun(run.id, {
      agentContexts: [
        {
          id: 'primary',
          runId: run.id,
          role: 'primary',
          label: 'Primary',
          status: slotId === 'trial-review-failed' ? 'complete' : 'working',
          slotId,
          runner: 'pi',
          target: { session: slotId, window: 'dev', paneId, target: `${slotId}:dev` },
        },
      ],
    });
    if (slotId !== 'trial-without-evidence') {
      const source = path.join(repo, '.task', 'dev', run.id, 'artifacts');
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, 'worker-notes.md'), NOTES);
      if (slotId === 'trial-over-quota') {
        await writeFile(path.join(source, 'recording.mp4'), Buffer.alloc(1024 * 1024, 1));
        const settings = path.join(
          resolveFarmPaths({ home, role: 'node' }).config,
          'run-bundle-retention.json',
        );
        await mkdir(path.dirname(settings), { recursive: true });
        await writeFile(
          settings,
          JSON.stringify({
            runBundleRetention: {
              storeRoot: `/Volumes/${path.basename(root)}/store`,
              maxSpoolBytes: 1024 * 1024,
              metadataReserveBytes: 4096,
            },
          }),
        );
      }
    }
    // The worker's turn ended and its output was frozen; its process is still open.
    if (slotId === 'trial-review-failed') {
      await freezeBlindTrialFirstOutput(run.id);
      await freezeEvalWorkerFacts(getRun(run.id)!, {
        readEvalWorkerProgress: async () => ({ kind: 'idle' }),
      });
    }
    await startRun(run.id);
    if (slotId === 'trial-review-failed') {
      const { run: failed } = await fixture.client.call<{ run: Run }>(Methods.RUN_GET, {
        runId: run.id,
      });
      const frozen = failed.engineState?.evalExperiment?.blind?.firstOutput;
      assert.ok(frozen, failed.error ?? 'the first output was not frozen');
      // The worker writes on after the freeze; the replay must not pick that up.
      await writeFile(path.join(repo, 'source.ts'), 'export const answer = 3;\n');
      await fixture.client.call(Methods.RUN_REPLAY_STEP, { runId: run.id, stepName: 'review' });
      // The fixture leaves engine starts to the test.
      await startRun(run.id);
      const { run: replayed } = await fixture.client.call<{ run: Run }>(Methods.RUN_GET, {
        runId: run.id,
      });
      assert.ok((replayed.engineState?.generation ?? 0) > (failed.engineState?.generation ?? 0));
      assert.equal(replayed.error, failed.error, 'the replay reached the reviewer again');
      assert.deepEqual(replayed.engineState?.evalExperiment?.blind?.firstOutput, frozen);
    }
    const { run: refused } = await fixture.client.call<{ run: Run }>(Methods.RUN_GET, {
      runId: run.id,
    });
    const row = await readSlotRow(slotId);
    const first = refused.engineState?.evalExperiment?.blind?.firstOutput;
    rows[slotId] = {
      runId: run.id,
      status: refused.status,
      error: refused.error,
      holdsSlot: isCompletionPrerequisiteFailure(refused),
      owner: row?.current_run_id ?? null,
      workerRunning: alive(workerPid),
      paneShellRunning: alive(Number(panePid)),
      lifecycle: row?.lifecycle,
      phase: row?.phase ?? null,
      heldReason: row?.held_reason ?? null,
      skipped: refused.slotTeardownSkipped ?? null,
      branch: git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'),
      artifacts: refused.output?.artifactManifest.map(({ path: file }) => file) ?? null,
      missing: refused.output?.retentionMissingData ?? null,
      notes: refused.artifactBundle
        ? ((await readOptionalRetainedRunText(refused, 'artifacts/worker-notes.md')) ?? null)
        : null,
      firstOutput: first ? await readFile(first.diffPath, 'utf8') : null,
    };
  }
  console.log(JSON.stringify(rows, null, 2));
  const { trial } = rows;
  assert.equal(trial.status, 'failed');
  assert.equal(trial.holdsSlot, false);
  assert.deepEqual(trial.artifacts, ['artifacts/worker-notes.md']);
  assert.equal(trial.notes, NOTES, 'the retained copy holds the bytes, not only an index entry');
  assert.match(String(trial.firstOutput), /\+export const answer = 2;/);
  assert.equal(trial.workerRunning, false);
  assert.deepEqual([trial.owner, trial.lifecycle, trial.branch], [null, 'ready', 'main']);
  assert.deepEqual(rows['trial-over-quota'].missing, ['media-capacity:artifacts/recording.mp4']);
  assert.equal(
    rows['trial-over-quota'].notes,
    NOTES,
    'the report was copied; the recording was not',
  );
  const judged = rows['trial-review-failed'];
  assert.match(String(judged.error), /'codex' does not support model 'opus'/);
  assert.match(String(judged.firstOutput), /\+export const answer = 2;/);
  for (const slotId of [
    'trial-without-evidence',
    'ordinary',
    'trial-review-failed',
    'trial-over-quota',
  ] as const) {
    const held = rows[slotId];
    assert.equal(held.holdsSlot, true, slotId);
    assert.equal(held.owner, held.runId, slotId);
    assert.equal(held.workerRunning, true, slotId);
    assert.equal(held.branch, `eval/${slotId}`);
  }
});
