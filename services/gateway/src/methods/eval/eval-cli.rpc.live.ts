// Opt-in: the real `farmslot eval` CLI against a real gateway WebSocket server. Everything lives in
// a disposable root and the run engine is off, so trials are admitted and recorded but never run.
// TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx --experimental-test-module-mocks \
//   --test --test-force-exit services/gateway/src/methods/eval/eval-cli.rpc.live.ts
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type {
  EvalDatasetCaseUpsertResult,
  EvalDatasetCreateResult,
  EvalDatasetGetResult,
  EvalDatasetListResult,
} from '@farmslot/protocol';

const source = fileURLToPath(new URL('../../../../../', import.meta.url));

interface Envelope<T> {
  status: 'ok' | 'error';
  exitCode: number;
  data?: T;
  error?: { code: string; message: string };
}

/** The part of `farmslot eval run --json` this proof reads. */
interface Wave {
  trials: Array<{ status: string; runId?: string; trialId?: string }>;
}

test('eval dataset and eval run manage and launch a saved suite over RPC', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'eval-cli-rpc-'));
  Object.assign(process.env, {
    FARMSLOT_ROOT: root,
    FARMSLOT_HOME: path.join(root, 'home'),
    FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
    FARMSLOT_POOL_DIR: path.join(root, 'pool'),
    FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
    FARMSLOT_NATIVE_STATE_DIR: path.join(root, 'native'),
    FARMSLOT_EVAL_DATASET_STORE_DIR: path.join(root, 'datasets'),
    FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
    FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
    FARMSLOT_DISABLE_ORCHESTRATION: '1',
    NODE_TEST_CONTEXT: '1',
  });
  delete process.env.TMUX;
  const put = (file: string, content: unknown) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
    return target;
  };
  put('CLAUDE.md', '# Disposable eval CLI proof\n');
  put('scripts/dev.sh', '#!/bin/sh\n');
  put('services/gateway/package.json', '{}');
  // A real checkout: a fleet refresh probes it while the CLI validates the slot.
  const slot = path.join(root, 'slot');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
  const origin = path.join(root, 'origin');
  git('init', '-q', '-b', 'main', origin);
  git('-C', origin, 'commit', '-q', '--no-gpg-sign', '--allow-empty', '-m', 'base');
  git('clone', '-q', origin, slot);
  put('projects/demo/project.json', { name: 'demo', execution_templates: { sources: [] } });
  const template = '---\nplatforms: [cli]\n---\n# Fix it\n\n- [ ] Check the example behavior.\n';
  put('projects/demo/templates/worker/fix-bug.md', template);
  put('pool/local.json', {
    machine: 'local',
    host: 'localhost',
    project: 'demo',
    platform: 'cli',
    slots: ['demo-1', 'demo-2'].map((id) => ({ id, repo: slot, session: id })),
  });

  put('status.json', {
    updated_at: new Date().toISOString(),
    slots: ['demo-1', 'demo-2'].map((slot) => ({
      slot,
      machine: 'local',
      project: 'demo',
      platform: 'cli',
      enabled: true,
      lifecycle: 'ready',
      phase: 'idle',
    })),
  });

  await import('../../runtime/mock-pty.test-support.js');
  const { createGatewayAuthRuntime } = await import('../../security/auth.js');
  const { createWebSocketServer, disposeServerResourceObservations } =
    await import('../../server.js');
  const { makeEvalResultPackage } = await import('../../run-engine/test-fixtures.js');
  const { writeResultPackageManifest } = await import('../../evals/package-store.js');
  const { proofInputFixture } = await import('../../evals/first-output.test-support.js');
  const { getAllRuns } = await import('../../runs/store.js');
  const { testGatewayProfile } =
    await import('../../../../../scripts/lib/test-gateway-identity-source.mjs');
  const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: path.join(root, 'home') });
  const principal = auth.writer.createPrincipal({ type: 'service', displayName: 'eval-cli' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  // Every arm runner defaults to native transport, which only the profile's owner may start.
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = principal.id;
  const { secret } = auth.writer.issueCredential(principal.id, 'Disposable eval CLI proof');
  const server = createServer();
  const wss = createWebSocketServer(server, auth);
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    disposeServerResourceObservations();
    // Last: a background fleet refresh may still read the root.
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  testGatewayProfile(path.join(root, 'client'), `ws://127.0.0.1:${address.port}`, secret);
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(root, 'client'),
    FARMSLOT_HOME: path.join(root, 'client'),
    TSX_TSCONFIG_PATH: path.join(source, 'packages/cli/tsconfig.json'),
  };
  /** One CLI process; its stdout must be exactly one envelope. */
  const cli = <T = unknown>(...args: string[]) =>
    new Promise<Envelope<T>>((resolve, reject) => {
      const entry = path.join(source, 'packages/cli/src/entry.ts');
      execFile(
        process.execPath,
        ['--import', 'tsx', entry, 'eval', ...args, '--json'],
        { cwd: source, env },
        (error, stdout, stderr) => {
          try {
            const envelope: Envelope<T> = JSON.parse(stdout);
            assert.equal(error?.code ?? 0, envelope.exitCode);
            resolve(envelope);
          } catch (cause) {
            reject(new Error(`eval ${args.join(' ')} failed: ${stdout}${stderr}`, { cause }));
          }
        },
      );
    });

  const ok = async <T>(...args: string[]): Promise<T> => {
    const envelope = await cli<T>(...args);
    assert.equal(envelope.status, 'ok', JSON.stringify(envelope.error));
    assert.ok(envelope.data);
    return envelope.data;
  };

  // A retained reference package launches without GitHub.
  const [baseSha, headSha] = ['a'.repeat(40), 'b'.repeat(40)];
  put(
    'reference/artifacts/reference.diff',
    'diff --git a/value.ts b/value.ts\n--- a/value.ts\n+++ b/value.ts\n@@ -1 +1 @@\n-old\n+fixed\n',
  );
  const packagePath = path.join(root, 'reference/artifacts/packages/reference.json');
  mkdirSync(path.dirname(packagePath), { recursive: true });
  const reference = await writeResultPackageManifest(
    packagePath,
    makeEvalResultPackage({
      project: 'demo',
      role: 'reference',
      source: { kind: 'git-ref', ref: 'main', baseSha, headSha },
      diff: {
        source: 'artifact',
        available: true,
        files: 1,
        additions: 1,
        deletions: 1,
        kind: 'contribution',
        baseSha,
        headSha,
        artifactPath: 'artifacts/reference.diff',
      },
    }),
  );
  const packageCase = put('case.json', {
    taskProfile: 'fix-bug',
    label: 'Example value',
    source: { kind: 'package', packageId: reference.packageId, packagePath },
    problemStatement: 'Correct the example behavior.',
  });
  const problem = put('problem.md', 'The badge count is stale.\n');

  const created = await ok<EvalDatasetCreateResult>(
    'dataset',
    'create',
    '--project',
    'demo',
    '--label',
    'Suite',
    '--dataset',
    'suite',
  );
  assert.equal(created.dataset.datasetId, 'suite');
  const added = await ok<EvalDatasetCaseUpsertResult>(
    'dataset',
    'add-case',
    '--dataset',
    'suite',
    '--file',
    packageCase,
    '--case-id',
    'value',
  );
  assert.equal(added.outcome, 'created');
  await ok(
    'dataset',
    'add-case',
    '--dataset',
    'suite',
    '--pr',
    'example/shop#77',
    '--problem-file',
    problem,
    '--case-id',
    'badge',
  );
  const [listed, shown, missing] = await Promise.all([
    ok<EvalDatasetListResult>('dataset', 'list', '--project', 'demo'),
    ok<EvalDatasetGetResult>('dataset', 'show', 'suite'),
    cli('dataset', 'show', 'nope'),
  ]);
  assert.deepEqual(
    listed.datasets.map((entry) => [entry.datasetId, entry.caseCount]),
    [['suite', 2]],
  );
  assert.deepEqual(
    shown.cases.map((entry) => entry.caseId),
    ['value', 'badge'],
  );
  assert.equal(missing.error?.code, 'EVAL_DATASET_NOT_FOUND');

  const wave = [
    'run',
    '--dataset',
    'suite',
    '--case',
    'value',
    '--arm',
    'antigravity/m1',
    'antigravity/m1,recipes=none',
  ];
  const budget = ['--review-max-retries', '1', '--budget-usd'];
  const experiments = () => {
    const tasks = path.join(root, 'projects/demo');
    return readdirSync(tasks, { recursive: true }).filter((file) =>
      String(file).endsWith('experiment-manifest.json'),
    ).length;
  };
  const [dry, ghost, unpriced, retries] = await Promise.all([
    ok<Wave>(...wave, '--slot', 'demo-1', '--dry-run'),
    cli(...wave, '--slot', 'ghost'),
    cli(...wave, '--slot', 'demo-1', ...budget, '5'),
    cli(...wave, '--slot', 'demo-1', '--review-max-retries', '9'),
  ]);
  assert.deepEqual(
    dry.trials.map((trial) => trial.status),
    ['planned', 'planned'],
  );
  assert.match(ghost.error?.message ?? '', /ghost is not in the fleet/);
  assert.match(unpriced.error?.message ?? '', /no cost is recorded/);
  assert.match(retries.error?.message ?? '', /0 to 5/);
  assert.equal(experiments(), 0, 'nothing was written by a dry run or a refusal');
  assert.equal(getAllRuns().length, 0);

  const started = await ok<Wave>(...wave, '--slot', 'demo-1', 'demo-2');
  assert.deepEqual(
    started.trials.map((trial) => trial.status),
    ['started', 'started'],
    JSON.stringify(started),
  );
  const links = getAllRuns().map((run) => ({
    ...run.engineState?.evalExperiment,
    allowedSlots: run.allowedSlots,
  }));
  const baseline = links.find((link) => link.recipeLibraries);
  assert.equal(links.length, 2);
  assert.deepEqual(baseline?.recipeLibraries?.requested, []);
  assert.equal(baseline?.display?.noRecipes, true);
  assert.equal(baseline?.blind?.executionPolicy, undefined, 'the baseline is in the capsule');
  for (const link of links)
    assert.deepEqual([link.suiteId, link.allowedSlots], ['suite', ['demo-1', 'demo-2']]);
  assert.deepEqual(
    started.trials.map((trial) => trial.runId).sort(),
    getAllRuns()
      .map((run) => run.id)
      .sort(),
  );
  assert.deepEqual(
    started.trials.map((trial) => trial.trialId).sort(),
    links.map((link) => link.trialId).sort(),
    'the CLI names each trial as the gateway recorded it',
  );
  const again = await ok<Wave>(...wave, '--slot', 'demo-1', 'demo-2');
  assert.deepEqual(
    again.trials.map((trial) => trial.status),
    ['reused', 'reused'],
  );
  assert.equal(getAllRuns().length, 2);

  // A proof case cannot take the baseline: the CLI says so before it asks for a trial.
  const proof = put('proof.json', {
    taskProfile: 'proof',
    source: { kind: 'git-ref', ref: 'main', repository: 'example/shop', baseSha, headSha },
    problemStatement: 'Observe the badge.',
    proof: proofInputFixture(),
  });
  await ok('dataset', 'add-case', '--dataset', 'suite', '--file', proof, '--case-id', 'proof');
  const proofWave = [
    'run',
    '--dataset',
    'suite',
    '--case',
    'proof',
    '--slot',
    'demo-1',
    '--dry-run',
    '--arm',
  ];
  const [refused, allowed] = await Promise.all([
    cli(...proofWave, 'antigravity/m1,recipes=none'),
    cli(...proofWave, 'antigravity/m1,recipes=core'),
  ]);
  assert.match(refused.error?.message ?? '', /only output of a proof trial/);
  assert.equal(allowed.status, 'ok');
});
