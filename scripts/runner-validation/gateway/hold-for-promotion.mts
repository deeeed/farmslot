#!/usr/bin/env tsx
// Live proof of a `hold-for-promotion` run, a shared eval case and an archive purge on an isolated
// gateway and node (own pool, projects, runs, home and private tmux server). The scripted worker
// commits one change. The run must finish `done` with that commit frozen under a parked ref, the
// remote unchanged and no GitHub write. `gh`, `codex` and `claude` on both PATHs are fixtures that
// record the call and refuse.
//
// Run: yarn tsx scripts/runner-validation/gateway/hold-for-promotion.mts [evidence-dir]
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  cleanupOnExit,
  type IsolatedStackParts,
  linkCheckout,
  poll,
  startIsolatedStack,
  startReaper,
  stopProcess,
  writeJson as json,
} from '../lib/isolated-stack.mjs';
import { readRetainedTaskFileReadOnly } from '../../../packages/run-bundle/src/index.js';
import type {
  EvalArchivePurgeResult,
  EvalDatasetCaseUpsertResult,
  FleetStatusResult,
  Run,
} from '../../../packages/protocol/src/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const evidence = path.resolve(root, process.argv[2] ?? `temp/hold-for-promotion/${Date.now()}`);
await mkdir(evidence, { recursive: true });
// The node resolves the checkout's real path (macOS /var is /private/var); the pool names it.
const fixture = await realpath(await mkdtemp(path.join(tmpdir(), 'hold-for-promotion-')));
// Every tmux call here, the gateway's and the node's, reaches only this proof's private server.
const tmuxDir = await mkdtemp('/tmp/hfp-');
const machine = 'hold-proof-node';
const slotId = 'hold-proof-slot';
const session = path.basename(fixture);
const repo = path.join(fixture, 'repo');
const remote = path.join(fixture, 'remote.git');
// Created once MONITOR watches the worker; the worker's command waits for it.
const release = path.join(fixture, 'worker-release');
const baseEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxDir };
delete baseEnv.TMUX;
delete baseEnv.TMUX_PANE;
const jira = createServer((request, response) => {
  response.setHeader('Content-Type', 'application/json');
  response.end(
    JSON.stringify(
      request.url?.includes('/comment')
        ? { comments: [] }
        : {
            fields: {
              summary: 'Held candidate',
              description: 'Commit one fixture file.',
              issuetype: { name: 'Task' },
              status: { name: 'Open' },
              labels: [],
            },
          },
    ),
  );
});
const reaper = startReaper();
reaper.path(fixture);
reaper.path(tmuxDir);
reaper.command(['tmux', 'kill-server'], baseEnv);
const parts: IsolatedStackParts = {};
let run: Run | undefined;
const cleanupErrors: unknown[] = [];
const cleanup = cleanupOnExit(async () => {
  const attempt = (step: () => Promise<unknown>) =>
    step().catch((error: unknown) => cleanupErrors.push(error));
  const { connection } = parts;
  if (connection && run && !['done', 'failed', 'cancelled'].includes(run.status)) {
    const { id } = run;
    await attempt(() =>
      connection.call('run.cancel', { runId: id, reason: 'hold fixture cleanup' }),
    );
  }
  connection?.close();
  jira.close();
  await attempt(() => stopProcess(parts.node));
  await attempt(() => stopProcess(parts.gateway));
  spawnSync('tmux', ['kill-server'], { stdio: 'ignore', env: baseEnv });
  await attempt(() => rm(fixture, { recursive: true, force: true }));
  await attempt(() => rm(tmuxDir, { recursive: true, force: true }));
  reaper.done();
});
const tmux = (...args: string[]) =>
  execFileSync('tmux', args, { encoding: 'utf8', env: baseEnv }).trim();

let failure: unknown;
let result: Record<string, unknown> | undefined;
try {
  // The autonomous run takes a ticket key, and the gateway reads that ticket.
  jira.listen(0, '127.0.0.1');
  await once(jira, 'listening');
  await linkCheckout(root, fixture, 'Isolated hold fixture');
  await linkCheckout(root, repo, 'Isolated hold checkout');
  await symlink(path.join(fixture, 'projects'), path.join(repo, 'projects'));
  // The slot's own history: one file, and a bare remote that must not change.
  await rm(path.join(repo, '.git'), { recursive: true });
  await writeFile(path.join(repo, '.gitignore'), '*\n!.gitignore\n!hold-proof.txt\n');
  await writeFile(path.join(repo, 'hold-proof.txt'), 'base\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  git('init', '-q', '-b', 'main');
  // A held commit has to be signed like any other the farm might publish.
  const key = path.join(fixture, 'signing-key');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  for (const [name, value] of [
    ['user.name', 'Fixture'],
    ['user.email', 'fixture@example.invalid'],
    ['gpg.format', 'ssh'],
    ['gpg.ssh.program', 'ssh-keygen'],
    ['user.signingkey', `${key}.pub`],
    ['commit.gpgsign', 'true'],
  ])
    git('config', name!, value!);
  git('add', '.');
  git('commit', '-qm', 'base');
  git('remote', 'add', 'origin', remote);
  git('push', '-q', 'origin', 'main');
  git('remote', 'set-head', 'origin', 'main');
  const project = path.join(fixture, 'projects/hold-proof');
  await mkdir(path.join(project, 'templates/prompts'), { recursive: true });
  await writeFile(
    path.join(project, 'templates/prompts/worker-dispatch.md'),
    'Read {{TASK_FILE}} and run the configured command.\n',
  );
  await mkdir(path.join(project, 'templates/worker'), { recursive: true });
  await writeFile(
    path.join(project, 'templates/worker/dev.md'),
    '# Worker: dev\n\n- [ ] Run the configured command.\n',
  );
  // The worker's whole turn: one committed change and the two reports a dev run hands over. It
  // holds until the proof sees MONITOR watching it (the launch check needs a live worker), and gives
  // up after 120 s if that never comes.
  const work = [
    `deadline=$(( $(date +%s) + 120 )); until [ -e '${release}' ]; do [ $(date +%s) -lt $deadline ] || exit 1; sleep 0.2; done`,
    // The run skips slot preparation, so the worker creates the run's branch itself.
    `git checkout -qb "$(cat '${release}')"`,
    'printf "proof\\n" > hold-proof.txt',
    'git add hold-proof.txt',
    'git commit -qm "test: held candidate"',
    'printf "# Held candidate\\n\\nOne fixture change.\\n" > "$FARMSLOT_TASK_DIR/artifacts/pr-description.md"',
    'printf "# Learnings\\n\\n- Scripted proof worker.\\n" > "$FARMSLOT_TASK_DIR/artifacts/learnings.md"',
  ].join(' && ');
  await json(path.join(project, 'project.json'), {
    name: 'hold-proof',
    repo_url: remote,
    paths: { runtime_dir: '.agent', artifact_dir: '.task' },
    execution_templates: { sources: [] },
    jira: {
      base_url: `http://127.0.0.1:${(jira.address() as AddressInfo).port}`,
      email_env: 'HOLD_PROOF_JIRA_EMAIL',
      api_token_env: 'HOLD_PROOF_JIRA_TOKEN',
    },
    review: { enabled: false },
    // With a repository configured, a run that is not held would try to publish here.
    ci: { repo: 'example/app' },
    scripted: { commands: { change: { command: work, timeout_ms: 180_000 } } },
    monitoring: { poll_interval_min: 0.02, total_timeout_min: 10 },
  });
  // Anything the engine might still launch finds these first and refuses: no model or GitHub write.
  const shimCalls = path.join(evidence, 'shim-calls.log');
  await writeFile(shimCalls, '');
  const shimDir = path.join(fixture, 'shim');
  await mkdir(shimDir);
  for (const runner of ['gh', 'codex', 'claude']) {
    await writeFile(
      path.join(shimDir, runner),
      `#!/bin/sh\necho "${runner} $*" >> '${shimCalls}'\necho "${runner} is disabled in this fixture" >&2\nexit 1\n`,
    );
    await chmod(path.join(shimDir, runner), 0o755);
  }
  await json(path.join(fixture, 'pool/hold-proof.json'), {
    machine,
    host: 'localhost',
    ssh_user: process.env.USER ?? 'operator',
    project: 'hold-proof',
    platform: 'cli',
    os: process.platform,
    env: { PATH: `${shimDir}:${process.env.PATH}` },
    slots: [{ id: slotId, enabled: true, repo, session, resources: {} }],
  });
  await json(path.join(fixture, '.farm-status.json'), {
    checked_at: new Date().toISOString(),
    slots: [
      {
        slot: slotId,
        machine,
        project: 'hold-proof',
        platform: 'cli',
        repo,
        session,
        lifecycle: 'ready',
        phase: null,
        agent: 'idle',
        enabled: true,
        health: { ssh: 'LOCAL', device: '-', devserver: 'OK', fixtures: '-' },
      },
    ],
  });
  tmux('new-session', '-d', '-s', session, '-c', repo);
  const { connection: gw } = await startIsolatedStack(
    {
      root,
      evidence,
      env: { ...baseEnv, PATH: `${shimDir}:${process.env.PATH}` },
      fixture,
      reaper,
      gatewayEnv: {
        HOLD_PROOF_JIRA_EMAIL: 'fixture@example.invalid',
        HOLD_PROOF_JIRA_TOKEN: 'fixture-only',
        // As in gateway tests: this throwaway home holds a few KB, whatever the host has free.
        FARMSLOT_HEAVY_WRITE_FLOOR_GB: '0',
      },
      node: { machine, env: { PATH: `${shimDir}:${process.env.PATH}` } },
    },
    parts,
  );

  const remoteHeads = () => git('ls-remote', '--heads', 'origin');
  const remoteBefore = remoteHeads();
  /** Checked while the run is watched too, so a breach fails here and not on what follows it. */
  const assertUnpublished = async () => {
    assert.equal(remoteHeads(), remoteBefore, 'the remote has no new or moved branch');
    const calls = (await readFile(shimCalls, 'utf8')).split('\n').filter(Boolean);
    assert.deepEqual(
      calls.filter((call) =>
        /^gh (?:pr (?!view|list|status|diff|checks)|api .*(?:-X|--method|-f|-F))/.test(call),
      ),
      [],
      'no GitHub write was attempted',
    );
    return calls;
  };
  await assert.rejects(
    gw.call('run.create', {
      project: 'hold-proof',
      flowType: 'update-branch',
      ticketOrPr: 'example/app#7',
      completionPolicy: 'hold-for-promotion',
    }),
    /only for dev and fix-bug runs/,
  );
  await assert.rejects(
    gw.call('run.create', {
      project: 'hold-proof',
      flowType: 'dev',
      mode: 'interactive',
      ticketOrPr: 'HOLD-1',
      slotId,
      runner: 'scripted',
      model: 'scripted',
      scripted: { mode: 'command', commandRef: 'change' },
      completionPolicy: 'hold-for-promotion',
    }),
    /only for autonomous runs/,
  );
  run = (
    await gw.call<{ run: Run }>('run.create', {
      project: 'hold-proof',
      flowType: 'dev',
      mode: 'autonomous',
      ticketOrPr: 'HOLD-1',
      slotId,
      runner: 'scripted',
      model: 'scripted',
      scripted: { mode: 'command', commandRef: 'change' },
      skipPrepare: true,
      completionPolicy: 'hold-for-promotion',
    })
  ).run;
  const runId = run.id;
  await poll(
    'MONITOR to watch the worker',
    async () => {
      run = (await gw.call<{ run: Run }>('run.get', { runId })).run;
      if (['failed', 'cancelled'].includes(run.status))
        throw new Error(`The run ended before MONITOR (${run.status}): ${run.error ?? ''}`);
      return run.steps.find((step) => step.name === 'monitor')?.status === 'running'
        ? run
        : undefined;
    },
    180_000,
  );
  assert.ok(run.branch);
  // Renamed into place, so the worker never reads it half written.
  await writeFile(`${release}.tmp`, run.branch);
  await rename(`${release}.tmp`, release);
  const finished = await poll(
    'the held run to finish',
    async () => {
      run = (await gw.call<{ run: Run }>('run.get', { runId })).run;
      if (['failed', 'cancelled', 'blocked'].includes(run.status))
        throw new Error(`The held run ended ${run.status}: ${run.error ?? ''}`);
      await assertUnpublished();
      // Publishing starts with a request for approval; a held run asks for nothing.
      const asked = run.decisions.find((decision) => !decision.resolvedAt);
      assert.equal(asked, undefined, `the held run asked for a decision: ${asked?.title}`);
      return run.status === 'done' ? run : undefined;
    },
    60_000,
  );
  await json(path.join(evidence, 'run-final.json'), finished);
  const complete = finished.steps.find((step) => step.name === 'complete');
  const held = complete?.outputs?.heldCandidate as
    | {
        ref: string;
        headSha: string;
        branch: string;
        commitCount: number;
        output: { manifestDigest: string; bundleDigest: string; reportPath: string };
      }
    | undefined;
  assert.ok(held, `COMPLETE froze no candidate: ${JSON.stringify(complete?.outputs)}`);
  assert.equal(held.commitCount, 1);
  assert.equal(git('rev-parse', held.ref), held.headSha);
  assert.equal(git('show', `${held.ref}:hold-proof.txt`), 'proof');
  assert.equal(held.branch, finished.branch);
  // The result package belongs to that commit, and the released slot no longer holds it.
  assert.equal(finished.output?.manifestDigest, held.output.manifestDigest);
  assert.equal(finished.output?.reportPath, 'artifacts/pr-description.md');
  const report = finished.output?.artifactManifest.find(
    (artifact) => artifact.path === held.output.reportPath,
  );
  assert.ok(report?.sha256, 'the package lists the worker report');
  await poll(
    'the slot to be released',
    async () => {
      const { fleet } = await gw.call<FleetStatusResult>('fleet.status');
      const row = fleet.slots.find((entry) => entry.slot === slotId);
      return row?.lifecycle === 'ready' && row.current_run_id !== runId ? row : undefined;
    },
    60_000,
  );
  await rm(path.join(repo, '.task'), { recursive: true, force: true });
  // The report is read from the recorded bundle, not from a staging copy that may also exist.
  const bundle = finished.output?.artifactBundle;
  assert.equal(bundle?.bundleDigest, held.output.bundleDigest);
  const stored = (await readdir(fixture, { recursive: true, withFileTypes: true })).find(
    (entry) => entry.isDirectory() && entry.name === held.output.bundleDigest,
  );
  assert.ok(stored, 'the bundle is stored');
  const retained = await readRetainedTaskFileReadOnly({
    storeRoot: path.dirname(stored.parentPath),
    bundleDigest: held.output.bundleDigest,
    taskKey: bundle!.taskKey,
    relativePath: held.output.reportPath,
  });
  assert.ok(retained, 'the bundle holds the report');
  assert.equal(createHash('sha256').update(retained).digest('hex'), report.sha256);
  assert.equal(finished.prNumber ?? null, null);
  assert.equal(finished.prPublications?.length ?? 0, 0);
  const calls = await assertUnpublished();

  // One case, two datasets, over the same gateway.
  const cases: string[] = [];
  for (const datasetId of ['wave-1', 'wave-2']) {
    await gw.call('eval.dataset.create', { project: 'hold-proof', label: datasetId, datasetId });
    const stored = await gw.call<EvalDatasetCaseUpsertResult>('eval.dataset.case.upsert', {
      datasetId,
      case: {
        taskProfile: 'dev',
        source: { kind: 'prior-run', runId },
        problemStatement: 'Hold for promotion proof.',
      },
    });
    cases.push(`${stored.outcome} ${stored.case.caseId}`);
  }
  assert.deepEqual(cases, [cases[0], cases[0]!.replace('created', 'reused')]);

  // A bake-off run is not an eval experiment, so a purge that names it must leave it alone.
  await gw.call('run.archive', { runId });
  const purge = await gw.call<EvalArchivePurgeResult>('eval.archive.purge', {
    execute: true,
    runIds: [runId],
  });
  assert.deepEqual(purge.runs, []);
  assert.deepEqual(purge.skipped, [{ runId, reason: 'not an eval run' }]);
  const record = await readFile(path.join(fixture, 'runs/archive', `${runId}.json`), 'utf8');
  assert.equal((JSON.parse(record) as Run).status, 'done');
  assert.equal(git('rev-parse', held.ref), held.headSha, 'archiving keeps the frozen commit');

  result = {
    pass: true,
    evidence,
    runId,
    heldCandidate: held,
    skippedSteps: finished.steps
      .filter((step) => step.outputs?.skipped)
      .map((step) => [step.name, step.outputs?.reason]),
    shimCalls: calls,
    datasetCases: cases,
    purge,
  };
  await json(path.join(evidence, 'result.json'), result);
} catch (error) {
  failure = error;
  // What the worker printed, while its private tmux server is still up.
  const pane = spawnSync('tmux', ['capture-pane', '-p', '-S', '-200', '-t', session], {
    encoding: 'utf8',
    env: baseEnv,
  });
  await writeFile(path.join(evidence, 'worker-pane.txt'), pane.stdout || pane.stderr);
  await json(path.join(evidence, 'failure.json'), { error: String(error), fixture });
} finally {
  await cleanup();
  if (cleanupErrors.length > 0)
    failure = new AggregateError(
      [...(failure ? [failure] : []), ...cleanupErrors],
      'Cleanup failed',
    );
}
if (failure) throw failure;
console.log(JSON.stringify(result));
