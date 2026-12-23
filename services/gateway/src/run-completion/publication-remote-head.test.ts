import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { Run, RunnerSessionUsage } from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { fakeGitHubService } from '../integrations/github-test-fixtures.js';
import type { FinalizeStepContext } from '../run-engine/finalize-step.js';
import { makeReadyGatePackage } from '../run-engine/test-fixtures.js';
import { makeVars } from '../runners/test-fixtures.js';

import { makeRun } from './test-fixtures.js';

const head = 'a'.repeat(40);
const old = 'b'.repeat(40);
const branch = 'fix/publication';
const vars = makeVars({ remoteRepo: '/fixture', repo: '/fixture' });
let run: Run;
let remote: string;
let pushExit: number;
let pushAdvances: boolean;
let driftDuringBody: boolean;
let mergeExit: number | undefined;
let fetchOk: boolean;
let probeHead: string;
let conflictsDuringPush: boolean;
/** How long the fixture push takes on the gateway clock. */
let pushMs: number;
// The push timer reads only this fixture clock, which moves only when the fixture push runs.
let clockShift = 0;
mock.method(performance, 'now', () => clockShift);
let workerUsage: RunnerSessionUsage | null;
let legacyCostOutput: string;
const commands: string[] = [];
const mutations: string[] = [];
const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 });
const config = await import('../core/config.js');
mock.module('../core/config.js', {
  namedExports: {
    ...config,
    loadSlotVars: async () => vars,
    loadProjectVars: async () => ({
      projectJson: { default_branch: 'main', ci: { repo: 'fixture/repo', enabled: false } },
    }),
  },
});
const execution = await import('../core/exec.js');
mock.module('../core/exec.js', {
  namedExports: {
    ...execution,
    execLocal: async (command: string) =>
      ok(command.includes('scripts/session-usage.sh') ? legacyCostOutput : ''),
    execOnSlot: async (_vars: unknown, command: string) => {
      commands.push(command);
      if (command.includes('CONFLICT_EXIT:'))
        return ok(
          `HEAD:${probeHead}\nFETCH_OK:${fetchOk ? 1 : 0}\nREF_OK:1\nBEHIND:1\nAHEAD:1\nCONFLICT_EXIT:${mergeExit ?? 'unknown'}\nTREE_BEGIN\nconflict.txt\nTREE_END\n`,
        );
      if (command.includes('rev-parse HEAD')) return ok(head);
      if (command.includes('push -u origin')) {
        clockShift += pushMs;
        if (pushExit)
          return { stdout: 'hook refused', stderr: 'push rejected', exitCode: pushExit };
        if (pushAdvances) remote = head;
        if (conflictsDuringPush) mergeExit = 1;
        return ok();
      }
      if (command.includes('ls-remote')) return ok(`${remote}\trefs/heads/${branch}\n`);
      throw new Error(`Unexpected fixture command: ${command}`);
    },
  },
});
const store = await import('../runs/store.js');
mock.module('../runs/store.js', {
  namedExports: {
    ...store,
    getRun: () => run,
    updateRun: (_id: string, patch: Partial<Run>) => (run = { ...run, ...patch }),
    updateRunStep: () => {},
  },
});
const linkage = await import('../integrations/pr-linkage.js');
mock.module('../integrations/pr-linkage.js', {
  namedExports: {
    ...linkage,
    findPRNumber: async () => 255,
    persistRunPrNumber: async () => {},
    recordRunPRPublication: async () => {
      mutations.push('record');
    },
  },
});
const output = await import('./output.js');
mock.module('./output.js', { namedExports: { ...output, captureRunOutput: async () => {} } });
const terminal = await import('../tasks/worker-terminal-contract.js');
mock.module('../tasks/worker-terminal-contract.js', {
  namedExports: { ...terminal, validateDeterministicChecksForRun: async () => [] },
});
const session = await import('../runners/session-process.js');
mock.module('../runners/session-process.js', {
  namedExports: { ...session, resolveRunnerSessionForRun: async () => null },
});
const usage = await import('../runtime/session-usage.js');
mock.module('../runtime/session-usage.js', {
  namedExports: {
    ...usage,
    extractRunnerSessionUsage: async () => ({}),
    extractRunWorkerSessionUsage: async () => workerUsage,
  },
});
const core = await import('../core/index.js');
const ciWatchHolds: string[] = [];
mock.module('../core/index.js', {
  namedExports: {
    ...core,
    markSlotHeld: async () => {},
    markRunSlotHeld: async (slotId: string, _runId: string, phase: string) => {
      ciWatchHolds.push(`${slotId}:${phase}`);
      return true;
    },
  },
});
const fleet = await import('../fleet/state.js');
mock.module('../fleet/state.js', { namedExports: { ...fleet, loadFleetStatus: async () => ({}) } });
const publication = await import('./pr-publication.js');
mock.module('./pr-publication.js', {
  namedExports: {
    ...publication,
    updatePRTitle: async () => {
      mutations.push('title');
    },
    markPRReady: async () => {
      mutations.push('ready');
    },
  },
});
const artifacts = await import('./publication-artifacts.js');
mock.module('./publication-artifacts.js', {
  namedExports: {
    ...artifacts,
    postProcessPRBody: async () => {
      assert.equal(remote, head, 'Evidence must not be published ahead of origin');
      mutations.push('body');
      if (driftDuringBody) remote = old;
      return 'Published body';
    },
  },
});
const template = await import('./pr-template.js');
mock.module('./pr-template.js', {
  namedExports: { ...template, readGitHubPrTemplate: async () => null },
});
const github = await import('../integrations/github-client.js');
const remoteFakeGithub = fakeGitHubService(github.github, {
  prView: async () => {
    mutations.push('github');
    return {};
  },
  prList: async () => {
    mutations.push('github');
    return [];
  },
  prListFields: async () => {
    mutations.push('github');
    return [];
  },
  prChecks: async () => {
    mutations.push('github');
    return [];
  },
  prCreate: async () => {
    mutations.push('github');
    return '';
  },
  prEdit: async () => {
    mutations.push('github');
    return '';
  },
  prComment: async () => {
    mutations.push('github');
    return '';
  },
  prReady: async () => {
    mutations.push('github');
  },
  graphql: async () => {
    mutations.push('github');
    return {};
  },
  rest: async () => {
    mutations.push('github');
    return {};
  },
});
mock.module('../integrations/github-client.js', {
  namedExports: { ...github, github: remoteFakeGithub },
});
const rerequest = await import('./review-rerequest.js');
mock.module('./review-rerequest.js', {
  namedExports: { ...rerequest, rerequestChangesRequestedReviewers: async () => [] },
});
const lifecycle = await import('../methods/run/lifecycle-control.js');
mock.module('../methods/run/lifecycle-control.js', {
  namedExports: { ...lifecycle, releaseCompletedRunSlot: async () => ({ released: true }) },
});
const pushModule = './publication-push.js?remote-head-fixture';
const push = await import(pushModule);
mock.module('./publication-push.js', { namedExports: push });
const completionModule = './orchestrator.js?remote-head-fixture';
const { publishCompletionPackage, runCompletionPipeline } = await import(completionModule);
const { assertPublicationRemoteHead, pushPublicationBranch, PUBLICATION_SLOW_PUSH_MS } =
  await import('./publication-push.js');
const finalizeModule = '../run-engine/finalize-step.js?remote-head-fixture';
const { executeFinalizeStep } = await import(finalizeModule);
const context: FinalizeStepContext = {
  assertGatePrerequisites: async () => {},
  broadcastFn: () => {},
  latestResolvedHumanGateDecision: () => undefined,
  loadProjectVarsOrNull: async () => ({ projectJson: { ci: { repo: 'fixture/repo' } } }),
  readPreparedPackage: async () => undefined,
  refreshRunLinks: async () => {},
  stepPartialIO: new Map(),
};

beforeEach(() => {
  run = makeRun({
    id: 'publication-run',
    flowType: 'pr-complete',
    slotId: vars.slotId,
    branch,
    prNumber: 255,
    status: 'completing',
  });
  remote = old;
  pushExit = 0;
  pushAdvances = true;
  driftDuringBody = false;
  mergeExit = 0;
  fetchOk = true;
  probeHead = head;
  conflictsDuringPush = false;
  pushMs = 0;
  workerUsage = null;
  legacyCostOutput = '';
  commands.length = 0;
  mutations.length = 0;
});

test('legacy completion pushes an existing PR before publishing its proof and records its HEAD', async () => {
  const result = await runCompletionPipeline(run.id, { skipRetrospective: true });
  assert.equal(result.publishedHeadSha, head);
  assert.equal(remote, head);
  assert.ok(commands.some((command) => command.includes('push -u origin')));
  assert.deepEqual(mutations, ['title', 'body', 'ready', 'record']);
});

for (const flow of ['pr-complete', 'dev', 'fix-bug', 'update-branch'] as const) {
  test(`${flow} push refusal stops publication before PR mutation`, async () => {
    run.flowType = flow;
    pushExit = 1;
    await assert.rejects(
      runCompletionPipeline(run.id, { skipRetrospective: true }),
      /git push.*failed/,
    );
    assert.deepEqual(mutations, []);
  });
}

test('local-first publication pushes an existing PR rather than only pushing during PR creation', async () => {
  run.flowType = 'dev';
  const result = await publishCompletionPackage(
    run.id,
    makeReadyGatePackage({ headSha: head, branch, publicationTarget: 'draft' }),
  );
  assert.equal(result.publishedHeadSha, head);
  assert.equal(result.publicationStatus, 'published_draft');
  assert.equal(remote, head);
  assert.ok(commands.some((command) => command.includes('push -u origin')));
});

for (const flow of ['pr-complete', 'dev', 'fix-bug', 'update-branch'] as const) {
  test(`${flow} publication refuses merge conflicts with CI disabled before pushing or posting`, async () => {
    run.flowType = flow;
    mergeExit = 1;
    await assert.rejects(
      publishCompletionPackage(run.id, makeReadyGatePackage({ headSha: head, branch })),
      /PUBLICATION_MERGE_CONFLICT/,
    );
    assert.deepEqual(mutations, []);
    assert.ok(!commands.some((command) => command.includes('push -u origin')));
    assert.equal(run.engineState?.publishGate?.publicationStatus, 'publish_failed');
  });
}

test('an unavailable merge probe cannot use the stale base as clean publication proof', async () => {
  fetchOk = false;
  await assert.rejects(
    publishCompletionPackage(run.id, makeReadyGatePackage({ headSha: head, branch })),
    /PUBLICATION_MERGEABILITY_UNAVAILABLE/,
  );
  assert.deepEqual(mutations, []);
});

test('publication binds the conflict probe to the approved HEAD', async () => {
  probeHead = old;
  await assert.rejects(
    publishCompletionPackage(run.id, makeReadyGatePackage({ headSha: head, branch })),
    /Publication HEAD drift/,
  );
  assert.deepEqual(mutations, []);
});

test('an unknown merge-tree result refuses publication before pushing or posting', async () => {
  mergeExit = undefined;
  await assert.rejects(
    publishCompletionPackage(run.id, makeReadyGatePackage({ headSha: head, branch })),
    /PUBLICATION_MERGEABILITY_UNAVAILABLE/,
  );
  assert.ok(!commands.some((command) => command.includes('push -u origin')));
  assert.deepEqual(mutations, []);
});

test('base conflicts introduced during a slow push refuse PR mutation', async () => {
  conflictsDuringPush = true;
  pushMs = PUBLICATION_SLOW_PUSH_MS;
  await assert.rejects(
    publishCompletionPackage(run.id, makeReadyGatePackage({ headSha: head, branch })),
    /PUBLICATION_MERGE_CONFLICT/,
  );
  assert.equal(remote, head);
  assert.deepEqual(mutations, []);
});

test('legacy completion refuses conflicts before publishing', async () => {
  mergeExit = 1;
  await assert.rejects(
    runCompletionPipeline(run.id, { skipRetrospective: true }),
    /PUBLICATION_MERGE_CONFLICT/,
  );
  assert.deepEqual(mutations, []);
});

test('publication probes the given base and permits a clean branch behind it', async () => {
  pushMs = PUBLICATION_SLOW_PUSH_MS;
  await pushPublicationBranch(run, head, 'feature/upstream');
  const probes = commands.filter((command) => command.includes('CONFLICT_EXIT:'));
  assert.equal(probes.length, 2);
  assert.ok(probes.every((command) => command.includes('origin/feature/upstream')));
});

test('a fast push checks origin once and does not fetch the base again', async () => {
  pushMs = PUBLICATION_SLOW_PUSH_MS - 1;
  const phases: string[] = [];
  await pushPublicationBranch(run, head, 'main', branch, (_event, { name }) => phases.push(name));
  assert.deepEqual(phases, ['fetch-base', 'push-branch', 'verify-pushed-head']);
  assert.equal(commands.filter((command) => command.includes('CONFLICT_EXIT:')).length, 1);
  assert.equal(
    commands.filter((command) => command.includes('ls-remote --exit-code origin')).length,
    1,
  );
});

test('a slow push records its base refetch as its own phase', async () => {
  pushMs = PUBLICATION_SLOW_PUSH_MS;
  const phases: string[] = [];
  await pushPublicationBranch(run, head, 'main', branch, (_event, { name }) => phases.push(name));
  assert.deepEqual(phases, [
    'fetch-base',
    'push-branch',
    'verify-pushed-head',
    'fetch-base-after-push',
  ]);
});

test('local-first publication of an existing PR checks origin after the push, before ready promotion, and after PR mutation', async () => {
  run.flowType = 'dev';
  const phases: string[] = [];
  await publishCompletionPackage(
    run.id,
    makeReadyGatePackage({ headSha: head, branch, publicationTarget: 'ready' }),
    { emit: (_event: string, payload: { name?: string }) => phases.push(payload.name ?? '') },
  );
  assert.equal(
    commands.filter((command) => command.includes('ls-remote --exit-code origin')).length,
    3,
  );
  assert.equal(commands.filter((command) => command.includes('CONFLICT_EXIT:')).length, 1);
  for (const phase of [
    'fetch-base',
    'push-branch',
    'verify-pushed-head',
    'record-pr',
    'verify-head-before-ready',
    'verify-published-head',
    'record-publication',
  ])
    assert.ok(phases.includes(phase), `${phase} is a recorded phase`);
});

test('successful push exit with a stale actual remote refuses publication', async () => {
  pushAdvances = false;
  await assert.rejects(
    publishCompletionPackage(run.id, makeReadyGatePackage({ headSha: head, branch })),
    /remote HEAD mismatch/,
  );
  assert.equal(run.engineState?.publishGate?.publicationStatus, 'publish_failed');
  assert.deepEqual(mutations, []);
});

test('remote drift during PR mutation cannot record a successful publication', async () => {
  driftDuringBody = true;
  await assert.rejects(
    runCompletionPipeline(run.id, { skipRetrospective: true }),
    /remote HEAD mismatch/,
  );
  assert.ok(!mutations.includes('record'));
});

test('an optimistic local tracking ref cannot satisfy the actual remote check', async () => {
  await assert.rejects(assertPublicationRemoteHead(run, head), /remote HEAD mismatch/);
  assert.ok(commands.every((command) => command.includes('ls-remote')));
});

test('local HEAD drift refuses a push', async () => {
  await assert.rejects(pushPublicationBranch(run, old, 'main'), /Publication HEAD drift/);
  assert.ok(!commands.some((command) => command.includes('push -u origin')));
});

function recordComplete() {
  run.steps = [{ name: 'complete', status: 'done', outputs: { publishedHeadSha: head } }];
}

test('legacy finalize refuses a remote behind its completion publication HEAD', async () => {
  recordComplete();
  await assert.rejects(executeFinalizeStep(run.id, context), /remote HEAD mismatch/);
});

test('legacy finalize succeeds only when origin matches the recorded completion HEAD', async () => {
  recordComplete();
  remote = head;
  const result = await executeFinalizeStep(run.id, context);
  assert.equal(result.outputs?.publishedHeadSha, head);
});

test('retained legacy completion without a publication HEAD requires replay instead of guessing HEAD', async () => {
  remote = head;
  await assert.rejects(executeFinalizeStep(run.id, context), /replay complete before finalize/);
});

for (const disposition of ['already_fixed', 'not_reproducible'] as const) {
  test(`${disposition} finalize does not push or require a publication HEAD`, async () => {
    run.metrics.disposition = disposition;
    await executeFinalizeStep(run.id, context);
    assert.equal(commands.length, 0);
  });
}

for (const policy of ['artifact-only', 'hold-for-promotion'] as const) {
  test(`${policy} finalize does not require branch publication`, async () => {
    run.completionPolicy = policy;
    await executeFinalizeStep(run.id, context);
    assert.equal(commands.length, 0);
  });

  test(`${policy} finalize leaves the slot to its release instead of holding it for ci-watch`, async () => {
    ciWatchHolds.length = 0;
    run.completionPolicy = policy;
    const result = await executeFinalizeStep(run.id, context);
    assert.deepEqual(ciWatchHolds, [], `ci-watch never watches a ${policy} run`);
    const subSteps = result.outputs.subSteps as { name: string; detail: string }[];
    assert.equal(
      subSteps.find((step) => step.name === 'slot-lifecycle')?.detail,
      `Leaving slot to its release (${policy})`,
    );
  });
}

test('a run that is not artifact-only, with no PR yet, still holds its slot for ci-watch', async () => {
  ciWatchHolds.length = 0;
  // ci-watch can still find this run's PR, so finalize keeps the slot for it.
  run.prNumber = undefined;
  await executeFinalizeStep(run.id, context);
  assert.deepEqual(ciWatchHolds, [`${run.slotId}:ci-watch`]);
});

test('Pi completion followed by finalize retains all worker-session tokens and cost', async () => {
  run.flowType = 'dev';
  run.completionPolicy = 'artifact-only';
  run.metrics.runner = 'pi';
  workerUsage = {
    runner: 'pi',
    measuredAt: '2026-10-28T14:57:36.409Z',
    source: 'runner-transcript',
    scope: 'session-total',
    turns: 297,
    inputTokens: 600,
    outputTokens: 213914,
    cacheRead: 49218112,
    cacheCreation: 1566415,
    totalTokens: 50999041,
    costUsd: 31.8,
  };
  legacyCostOutput = 'cost_usd=22.6049\n';
  await runCompletionPipeline(run.id, { skipRetrospective: true });
  assert.equal(run.metrics.sessionTotalTokens, 50999041);
  assert.equal(run.metrics.costEstimate, 31.8);
  await executeFinalizeStep(run.id, context);
  assert.equal(run.metrics.sessionTotalTokens, 50999041);
  assert.equal(run.metrics.costEstimate, 31.8);
});
