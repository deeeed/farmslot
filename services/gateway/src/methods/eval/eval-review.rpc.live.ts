// Opt-in: a pinned-commit `review` case through the real `farmslot eval` CLI, a real gateway
// WebSocket server and a real Git range that a local GitHub fixture serves. The run engine is off,
// so a trial is admitted and recorded but never run.
// TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx --experimental-test-module-mocks \
//   --test --test-force-exit services/gateway/src/methods/eval/eval-review.rpc.live.ts
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  type EvalDatasetGetResult,
  type EvalExperimentCreateParams,
  type EvalExperimentCreateResult,
  type EvalTrialStartParams,
  type EvalTrialStartResult,
  Methods,
} from '@farmslot/protocol';

import { startGitHubFixture } from '../../integrations/github-test-fixtures.js';

const source = fileURLToPath(new URL('../../../../../', import.meta.url));

interface Envelope<T> {
  status: 'ok' | 'error';
  exitCode: number;
  data?: T;
  error?: { code: string; message: string };
}
interface Wave {
  trials: Array<{ status: string; runId?: string }>;
}

test('a pinned-commit review case is stored, validated and queued over RPC', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'eval-review-rpc-'));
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
  put('CLAUDE.md', '# Disposable eval review proof\n');
  put('scripts/dev.sh', '#!/bin/sh\n');
  put('services/gateway/package.json', '{}');

  const origin = path.join(root, 'origin');
  const slot = path.join(root, 'slot');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      encoding: 'utf8',
    });
  const commit = (value: string, message: string) => {
    put('origin/cart.ts', `export const total = ${value};\n`);
    git('-C', origin, 'add', '.');
    git('-C', origin, 'commit', '-q', '--no-gpg-sign', '-m', message);
    return git('-C', origin, 'rev-parse', 'HEAD').trim();
  };
  git('init', '-q', '-b', 'main', origin);
  const baseCommit = commit('1', 'base');
  const headCommit = commit('2', 'fix: cart total (#77)');
  git('clone', '-q', origin, slot);
  const refs = () => git('-C', origin, 'for-each-ref') + git('-C', slot, 'for-each-ref');
  const untouched = refs();

  // GitHub, answered from the real commits. Every other endpoint fails the test.
  const unexpected: string[] = [];
  const github = await startGitHubFixture(({ path: url, headers, method }) => {
    const shown = /^\/repos\/example\/shop\/git\/commits\/([a-f0-9]{40})$/.exec(url)?.[1];
    if (shown && [baseCommit, headCommit].includes(shown))
      return {
        body: {
          sha: shown,
          tree: { sha: git('-C', origin, 'rev-parse', `${shown}^{tree}`).trim() },
          parents: shown === headCommit ? [{ sha: baseCommit }] : [],
        },
      };
    const range = /^\/repos\/example\/shop\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/.exec(url);
    if (range) {
      const [, base, head] = range;
      return String(headers.accept).includes('diff')
        ? { body: git('-C', origin, 'diff', base, head) }
        : {
            body: {
              merge_base_commit: { sha: git('-C', origin, 'merge-base', base, head).trim() },
            },
          };
    }
    if (url === '/repos/example/shop/pulls/77')
      return {
        body: {
          number: 77,
          title: 'fix: cart total',
          body: 'Reviewed: SECRET-VERDICT, the total is still wrong.',
          html_url: 'https://github.com/example/shop/pull/77',
          merged: true,
          merged_at: '2026-01-01T00:00:00Z',
          merge_commit_sha: headCommit,
          base: { ref: 'main', sha: baseCommit },
          head: { ref: 'fix/cart', sha: headCommit },
        },
      };
    if (url === '/repos/example/shop/pulls/77/files')
      return { body: [{ filename: 'cart.ts', status: 'modified', additions: 1, deletions: 1 }] };
    // The merge state of the PR; the PR reads the same without it.
    if (url === '/graphql') return { status: 404, body: { message: 'Not Found' } };
    unexpected.push(`${method} ${url}`);
    return { status: 404, body: { message: 'Not Found' } };
  });
  process.env.FARMSLOT_GITHUB_API_URL = github.origin;

  put('projects/demo/project.json', { name: 'demo', execution_templates: { sources: [] } });
  const template = '---\nplatforms: [cli]\n---\n# Dev\n\n- [ ] Finish.\n';
  put('projects/demo/templates/worker/dev.md', template);
  put('pool/local.json', {
    machine: 'local',
    host: 'localhost',
    project: 'demo',
    platform: 'cli',
    slots: [{ id: 'demo-1', repo: slot, session: 'demo-1' }],
  });
  put('status.json', {
    updated_at: new Date().toISOString(),
    slots: [
      {
        slot: 'demo-1',
        machine: 'local',
        project: 'demo',
        platform: 'cli',
        enabled: true,
        lifecycle: 'ready',
        phase: 'idle',
      },
    ],
  });

  await import('../../runtime/mock-pty.test-support.js');
  const { createGatewayAuthRuntime } = await import('../../security/auth.js');
  const { createWebSocketServer, disposeServerResourceObservations } =
    await import('../../server.js');
  const { getAllRuns } = await import('../../runs/store.js');
  const { signIn } = await import('../../server/personal-rpc.test-support.js');
  const { testGatewayProfile } =
    await import('../../../../../scripts/lib/test-gateway-identity-source.mjs');
  const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: path.join(root, 'home') });
  const principal = auth.writer.createPrincipal({ type: 'service', displayName: 'eval-review' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = principal.id;
  const { secret } = auth.writer.issueCredential(principal.id, 'Disposable eval review proof');
  const server = createServer();
  const wss = createWebSocketServer(server, auth);
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    disposeServerResourceObservations();
    delete process.env.FARMSLOT_GITHUB_API_URL;
    await github.close();
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = `ws://127.0.0.1:${address.port}`;
  testGatewayProfile(path.join(root, 'client'), url, secret);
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
        ['--import', 'tsx', entry, ...args, '--json'],
        { cwd: source, env },
        (error, stdout, stderr) => {
          try {
            const envelope: Envelope<T> = JSON.parse(stdout);
            assert.equal(error?.code ?? 0, envelope.exitCode);
            resolve(envelope);
          } catch (cause) {
            reject(new Error(`${args.join(' ')} failed: ${stdout}${stderr}`, { cause }));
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
  const refused = async (expected: RegExp, ...args: string[]) => {
    const envelope = await cli(...args);
    assert.equal(envelope.status, 'error', args.join(' '));
    assert.match(envelope.error?.message ?? '', expected);
  };
  const socket = await signIn({ runtime: auth, home: path.join(root, 'home'), url }, secret);
  const refusedRpc = async (expected: RegExp, method: string, params: object) => {
    const frame = await socket.call(method, params);
    assert.equal(frame.ok, false, `${method} ${JSON.stringify(params)}`);
    assert.match(JSON.stringify(frame.error), expected);
  };

  const problem = put('problem.md', 'Check the cart total change.\n');
  const dataset = ['eval', 'dataset'];
  await ok(...dataset, 'create', '--project', 'demo', '--label', 'Reviews', '--dataset', 'reviews');
  const add = [...dataset, 'add-case', '--dataset', 'reviews', '--problem-file', problem];
  const review = [...add, '--profile', 'review', '--repo', 'example/shop'];
  const range = ['--base-commit', baseCommit, '--head-commit', headCommit];

  // The CLI and the gateway each refuse a range that is not whole.
  const stored = { source: { kind: 'git-ref', ref: headCommit, repository: 'example/shop' } };
  const refusedUpsert = (expected: RegExp, fields: object) =>
    refusedRpc(expected, Methods.EVAL_DATASET_CASE_UPSERT, {
      datasetId: 'reviews',
      case: { ...stored, taskProfile: 'review', problemStatement: 'Check it.', ...fields },
    });
  const create: EvalExperimentCreateParams = {
    project: 'demo',
    taskProfile: 'review',
    source: { kind: 'git-ref', ref: headCommit, repository: 'example/shop' },
    objective: 'Check the cart total change.',
    baseCommit,
    headCommit,
  };
  const refusedCase = (expected: RegExp, fields: Partial<EvalExperimentCreateParams>) =>
    refusedRpc(expected, Methods.EVAL_EXPERIMENT_CREATE, { ...create, ...fields });
  await Promise.all([
    refused(/needs baseCommit/, ...review, '--head-commit', headCommit),
    refused(/needs headCommit/, ...review, '--base-commit', baseCommit),
    refusedUpsert(/baseCommit/, { headCommit }),
    refusedUpsert(/headCommit/, { baseCommit }),
  ]);
  await Promise.all([
    refusedCase(/needs baseCommit/, { baseCommit: undefined }),
    refusedCase(/needs headCommit/, { headCommit: undefined }),
    refusedCase(/not an ancestor/, { baseCommit: headCommit, headCommit: baseCommit }),
    refusedCase(/only valid for review/, { taskProfile: 'dev' }),
  ]);

  await ok(...review, ...range, '--case-id', 'cart');
  const shown = await ok<EvalDatasetGetResult>(...dataset, 'show', 'reviews');
  assert.deepEqual(
    shown.cases.map((entry) => [
      entry.caseId,
      entry.taskProfile,
      entry.baseCommit,
      entry.headCommit,
    ]),
    [['cart', 'review', baseCommit, headCommit]],
  );

  // Two models as arms, without recipe libraries.
  const wave = ['eval', 'run', '--dataset', 'reviews', '--slot', 'demo-1', '--arm'];
  const arms = ['antigravity/m1', 'antigravity/m2'];
  const [dry] = await Promise.all([
    ok<Wave>(...wave, ...arms, '--dry-run'),
    refused(/not available with review cases/, ...wave, 'antigravity/m1,recipes=core', '--dry-run'),
  ]);
  assert.deepEqual(
    dry.trials.map(({ status }) => status),
    ['planned', 'planned'],
  );
  assert.equal(getAllRuns().length, 0, 'a dry run and the refusals start nothing');
  const started = await ok<Wave>(...wave, ...arms);
  assert.deepEqual(
    started.trials.map(({ status }) => status),
    ['started', 'started'],
    JSON.stringify(started),
  );
  const runs = getAllRuns();
  assert.equal(runs.length, 2);
  for (const run of runs) {
    const link = run.engineState?.evalExperiment;
    const frozen = link?.blind?.reviewInput?.source;
    for (const sha of [baseCommit, headCommit])
      assert.ok(link?.blind?.forbiddenInputs.includes(sha), 'both original commits stay hidden');
    assert.deepEqual([frozen?.baseSha, frozen?.headSha], [baseCommit, headCommit]);
    assert.equal(
      link?.blind?.baseSha,
      frozen?.scrubbedHeadSha,
      'the worker starts on the snapshot',
    );
    assert.notEqual(link?.blind?.executionPolicy, 'normal-slot');
    assert.deepEqual(link?.recipeLibraries?.requested, []);
    assert.doesNotMatch(
      JSON.stringify([run.ticketOrPr, run.ticketData]),
      new RegExp(`${headCommit}|#77|cart total \\(`),
      'the worker is not told which commit or pull request it reads',
    );
  }

  // The change under review is the package's diff, and a trial cannot take recipes or fix rounds.
  const made = (await socket.ok(
    Methods.EVAL_EXPERIMENT_CREATE,
    create,
  )) as EvalExperimentCreateResult;
  const reference = JSON.stringify(made.referencePackage);
  assert.match(reference, /inputs\/reference-diff\.txt/);
  const evalRoot = path.dirname(path.dirname(made.experimentManifestPath));
  const frozenDiff = readFileSync(path.join(evalRoot, 'inputs/reference-diff.txt'), 'utf8');
  assert.equal(frozenDiff, git('-C', origin, 'diff', baseCommit, headCommit));
  const start = (fields: Partial<EvalTrialStartParams>) => ({
    project: 'demo',
    experimentManifestPath: made.experimentManifestPath,
    axes: { runner: { name: 'antigravity' }, model: { name: 'm1' } },
    ...fields,
  });
  const refusedTrial = (expected: RegExp, fields: Partial<EvalTrialStartParams>) =>
    refusedRpc(expected, Methods.EVAL_TRIAL_START, start(fields));
  await refusedTrial(/recipeLibraries must be omitted/, { recipeLibraries: ['core'] });
  await refusedTrial(/needs a dev or fix-bug trial/, { reviewMaxRetries: 1 });

  // An arm's own checklist is frozen for its trial.
  const checklist = put(
    'strict.md',
    '# Strict review\n\n- [ ] 1. Check only security\n- [ ] 2. Finish\n',
  );
  const own = (await socket.ok(
    Methods.EVAL_TRIAL_START,
    start({ candidateTemplatePath: checklist, trialId: 'strict' }),
  )) as EvalTrialStartResult;
  assert.equal(own.candidatePackage.axes.template?.name, 'dev/strict');
  // The run its worker is made from gets a neutral name: a file name can hold the PR number.
  const ownRun = getAllRuns().find((run) => run.id === own.run?.id);
  assert.equal(ownRun?.executionTemplate?.relativePath, 'dev/candidate-template.md');
  assert.doesNotMatch(JSON.stringify(ownRun), /strict\.md/);

  // A merged PR supplies the same change; what its reviewers wrote never reaches the trial.
  const pr = (await socket.ok(Methods.EVAL_EXPERIMENT_CREATE, {
    ...create,
    source: { kind: 'merged-pr', ref: 'example/shop#77' },
  })) as EvalExperimentCreateResult;
  const fromPr = (await socket.ok(Methods.EVAL_TRIAL_START, {
    ...start({ trialId: 'pr' }),
    experimentManifestPath: pr.experimentManifestPath,
  })) as EvalTrialStartResult;
  const prRun = getAllRuns().find((run) => run.id === fromPr.run?.id);
  assert.equal(prRun?.engineState?.evalExperiment?.blind?.reviewInput?.source.headSha, headCommit);
  assert.doesNotMatch(JSON.stringify(prRun), /SECRET-VERDICT/);

  assert.equal(refs(), untouched, 'no trial start moved or pushed a ref');
  assert.deepEqual(unexpected, [], 'no comment or review of the PR was read');
});
