// Coverage through the real RPC route, hook processes, Git checkouts and per-host cache directories.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';

import {
  type EvalBlindTrial,
  type EvalCoveragePreflightParams,
  type EvalCoveragePreflightResult,
  type EvalExperimentCreateParams,
  type EvalExperimentCreateResult,
  type EvalTrialStartParams,
  type EvalTrialStartResult,
  Methods,
} from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { COVERAGE_PROJECT, createCoverageFarm } from './native-coverage.test-support.js';

const farm = createCoverageFarm();
const { commits } = farm;
const { routeRunMethod } = await import('../server/run-route.js');
const { loadFleetStatus } = await import('../fleet/state.js');
const { createRun, deleteRun, getAllRuns, updateRun } = await import('../runs/store.js');
const { evalTrialStart } = await import('../methods/eval.js');
const { loadProjectVars } = await import('../core/index.js');
const { dispatchableProjectSlots, nativeCoverageOn } = await import('./native-coverage.js');
const { assertPinnedRunNativeCoverage } = await import('./native-coverage-guard.js');
const { parseCoverageReport } = await import('./native-coverage-report.js');
const { readEvalExperimentManifest, writeEvalExperimentManifest, writeResultPackageManifest } =
  await import('./package-store.js');
const { makeEvalResultPackage } = await import('../run-engine/test-fixtures.js');

after(() => farm.dispose());

async function deleteRuns() {
  for (const run of getAllRuns()) {
    updateRun(run.id, { status: 'cancelled' });
    await deleteRun(run.id);
  }
}

async function call<T>(method: string, params: unknown): Promise<T> {
  const result = await routeRunMethod(method, params, {
    callerConnected: () => true,
    emit: () => {},
    broadcast: () => {},
  });
  assert.equal(result.handled, true);
  return (result as { value: T }).value;
}
const preflight = (params: Partial<EvalCoveragePreflightParams>) =>
  call<EvalCoveragePreflightResult>(Methods.EVAL_COVERAGE_PREFLIGHT, {
    project: COVERAGE_PROJECT,
    ...params,
  });
async function setSlots(rows?: Record<string, Record<string, unknown>>) {
  farm.setSlots(rows);
  await loadFleetStatus(true);
}
const fingerprint = (sha: string) => farm.git(farm.repo('alpha-1'), 'rev-parse', `${sha}:ios`);

beforeEach(async () => {
  await setSlots();
  farm.addBuild('alpha', '101', commits.nativeV1);
  farm.hookCalls();
});
afterEach(() => {
  farm.removeBuild('alpha', '101');
  farm.overrideHook('alpha');
  farm.overrideHook('beta');
});

test('a split reports covered cases and the native fingerprint no host has a build for', async () => {
  const before = readdirSync(farm.root, { recursive: true }).sort();
  const result = await preflight({
    platform: 'ios',
    cases: [
      { id: 'exact', baseSha: commits.nativeV1 },
      { id: 'ancestor', baseSha: commits.jsOnV1 },
      { id: 'uncached-1', baseSha: commits.nativeV2 },
      { id: 'uncached-2', baseSha: commits.jsOnV2 },
    ],
  });
  assert.equal(result.covered, false);
  assert.deepEqual(
    result.cases.map((entry) => [entry.id, entry.status]),
    [
      ['exact', 'covered'],
      ['ancestor', 'covered'],
      ['uncached-1', 'missing-native-build'],
      ['uncached-2', 'missing-native-build'],
    ],
  );
  assert.deepEqual(result.cases[1].hosts[0], {
    machine: 'alpha',
    platform: 'ios',
    slotId: 'alpha-1',
    status: 'covered',
    artifact: { runId: '101', revision: commits.nativeV1, match: 'ancestor', source: 'cache' },
    nativeFingerprint: fingerprint(commits.nativeV1),
  });
  assert.equal(result.cases[1].hosts[1].status, 'missing-native-build');
  // Both uncached cases need the same build, on both hosts.
  assert.deepEqual(result.missingBuilds, [
    {
      platform: 'ios',
      nativeFingerprint: fingerprint(commits.nativeV2),
      machines: ['alpha', 'beta'],
      caseIds: ['uncached-1', 'uncached-2'],
    },
  ]);
  const calls = farm.hookCalls();
  assert.deepEqual(calls.map((entry) => entry.machine).sort(), ['alpha', 'beta']);
  assert.equal(calls[0].bases.length, 4);
  assert.deepEqual(getAllRuns(), []);
  assert.deepEqual(readdirSync(farm.root, { recursive: true }).sort(), before, 'nothing written');
});

test('caching the missing build is what turns the case covered', async () => {
  const check = async () => {
    const { cases } = await preflight({ cases: [{ baseSha: commits.jsOnV2 }] });
    return cases[0].status;
  };
  assert.equal(await check(), 'missing-native-build');
  farm.addBuild('beta', '202', commits.nativeV2);
  assert.equal(await check(), 'covered');
  farm.removeBuild('beta', '202');
  assert.equal(await check(), 'missing-native-build');
});

test('a host that cannot answer is unverified, not missing and not covered', async () => {
  farm.overrideHook('alpha', { exitCode: 3, stderr: 'gh is not authenticated\n' });
  farm.overrideHook('beta', { exitCode: 0, stdout: 'no report here\n' });
  const result = await preflight({
    cases: [
      { baseSha: commits.nativeV1 },
      { id: 'typo', baseSha: commits.jsOnV1, machines: ['alfa'] },
    ],
  });
  assert.equal(result.cases[0].status, 'unverified');
  assert.match(result.cases[0].hosts[0].detail ?? '', /exited 3: gh is not authenticated/u);
  assert.match(result.cases[0].hosts[1].detail ?? '', /no JSON report/u);
  assert.equal(result.cases[1].status, 'unverified');
  assert.match(result.cases[1].hosts[0].detail ?? '', /no enabled slot of this project on alfa/u);
  assert.equal(result.covered, false);
  assert.deepEqual(result.missingBuilds, []);
});

test('a host that outlives its budget is unverified as soon as the budget ends', async () => {
  // The hook ignores the stop signal, so only the overall deadline can end the wait.
  farm.overrideHook('alpha', { delayMs: 3_000 });
  const project = await loadProjectVars(COVERAGE_PROJECT);
  const slots = await dispatchableProjectSlots(COVERAGE_PROJECT);
  const startedAt = Date.now();
  const result = await nativeCoverageOn(
    project,
    slots,
    { project: COVERAGE_PROJECT, machines: ['alpha'], cases: [{ baseSha: commits.nativeV1 }] },
    400,
  );
  assert.ok(Date.now() - startedAt < 1_500);
  assert.equal(result.cases[0].status, 'unverified');
  assert.match(result.cases[0].hosts[0].detail ?? '', /did not answer in time/u);
});

test('a commit one checkout never fetched is looked up in the next slot of the host', async () => {
  const repo = farm.repo('alpha-1');
  renameSync(path.join(repo, '.git'), path.join(repo, 'full.git'));
  farm.git(repo, 'init', '--quiet');
  try {
    const { cases } = await preflight({
      machines: ['alpha'],
      cases: [{ baseSha: commits.nativeV1 }],
    });
    assert.equal(cases[0].hosts[0].slotId, 'alpha-2');
    assert.equal(cases[0].status, 'covered');
  } finally {
    rmSync(path.join(repo, '.git'), { recursive: true });
    renameSync(path.join(repo, 'full.git'), path.join(repo, '.git'));
  }
});

test('a slot inside a blind capsule answers from its original history', async (t) => {
  const repo = farm.repo('beta-1');
  const capsulePath = path.join(farm.root, 'capsule');
  mkdirSync(capsulePath);
  renameSync(path.join(repo, '.git'), path.join(capsulePath, 'original.entry'));
  writeFileSync(path.join(capsulePath, 'state.json'), '{"originalIsDirectory":true}');
  farm.git(repo, 'init', '--quiet');
  farm.addBuild('beta', '303', commits.nativeV1);
  const blind = (verifiedAt?: string): EvalBlindTrial => ({
    version: 1,
    baseSha: commits.jsOnV1,
    problemDigest: 'digest',
    referenceCommits: [],
    referencePatchId: 'patch',
    forbiddenInputs: [],
    isolation: {
      slotId: 'beta-1',
      slotEpoch: 1,
      capsulePath,
      ...(verifiedAt ? { verifiedAt } : {}),
    },
  });
  const run = createRun({
    project: COVERAGE_PROJECT,
    flowType: 'dev',
    mode: 'autonomous',
    ticketOrPr: 'CAPSULE-1',
    engineState: {
      evalExperiment: {
        blind: blind('2026-01-01T00:00:00.000Z'),
        experimentId: 'e',
        experimentKey: 'k',
        experimentManifestPath: '/unused',
        packagePath: '/unused',
        candidateStrategyFingerprint: 'f',
        trialId: 't',
      },
    },
  });
  t.after(async () => {
    await deleteRuns();
    farm.removeBuild('beta', '303');
    rmSync(path.join(repo, '.git'), { recursive: true });
    renameSync(path.join(capsulePath, 'original.entry'), path.join(repo, '.git'));
  });
  await setSlots({ 'beta-1': { lifecycle: 'busy', current_run_id: run.id } });
  const ask = () => preflight({ machines: ['beta'], cases: [{ baseSha: commits.jsOnV1 }] });
  assert.equal((await ask()).cases[0].hosts[0].artifact?.match, 'ancestor');
  // While isolation moves the Git, the slot is not asked: a capsule would report a false miss.
  run.engineState!.evalExperiment!.blind = blind();
  const moving = (await ask()).cases[0];
  assert.equal(moving.status, 'unverified');
  assert.match(moving.hosts[0].detail ?? '', /preparing a blind capsule/u);
});

test('malformed requests and projects without the hook are refused', async () => {
  const cases = [{ baseSha: commits.nativeV1 }];
  await assert.rejects(preflight({ cases: [] }), /cases is empty/u);
  await assert.rejects(preflight({ cases: [{ baseSha: "'; rm -rf x" }] }), /full commit id/u);
  await assert.rejects(preflight({ cases: [...cases, ...cases] }), /duplicate case/u);
  await assert.rejects(preflight({ cases, machines: [] }), /machines must be/u);
  const plain = path.join(farm.root, 'projects/plain-farm');
  mkdirSync(plain);
  writeFileSync(path.join(plain, 'project.json'), '{"name":"plain-farm"}');
  await assert.rejects(preflight({ project: 'plain-farm', cases }), {
    code: 'NATIVE_COVERAGE_UNSUPPORTED',
  });
});

test('a covered claim needs a build identity that fits the commit', () => {
  const baseSha = 'a'.repeat(40);
  const report = (artifact: unknown) => {
    const parsed = parseCoverageReport({
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({ cases: [{ baseSha, status: 'covered', artifact }] }),
    });
    assert.ok('reports' in parsed);
    return parsed.reports.get(baseSha)?.status;
  };
  const good = { runId: '1', revision: baseSha, match: 'exact' };
  assert.equal(report(good), 'covered');
  for (const bad of [
    undefined,
    { ...good, runId: '' },
    { ...good, revision: 'main' },
    { ...good, revision: 'b'.repeat(40) },
    { ...good, match: 'nearest' },
  ])
    assert.equal(report(bad), 'unverified');
});

const createCase = (baseSha: string, extra: Partial<EvalExperimentCreateParams> = {}) =>
  call<EvalExperimentCreateResult>(Methods.EVAL_EXPERIMENT_CREATE, {
    project: COVERAGE_PROJECT,
    taskProfile: 'fix-bug',
    source: { kind: 'git-ref', ref: baseSha, repository: 'owner/repo', baseSha },
    objective: 'Correct the example behavior.',
    datasetId: 'holdout',
    datasetItemId: `item-${baseSha.slice(0, 8)}`,
    ...extra,
  });

test('eval.experiment.create refuses to freeze an uncovered base unless told to skip', async () => {
  const files = () =>
    readdirSync(farm.root, { recursive: true }).filter((f) => /eval/u.test(String(f)));
  const before = files();
  await assert.rejects(createCase(commits.jsOnV2), (error: Error & { code?: string }) => {
    assert.equal(error.code, 'NATIVE_BUILD_MISSING');
    assert.match(error.message, new RegExp(fingerprint(commits.jsOnV2), 'u'));
    return true;
  });
  assert.deepEqual(files(), before, 'no experiment was frozen');
  // One covered host is enough to freeze.
  const covered = await createCase(commits.jsOnV1);
  assert.ok(existsSync(covered.experimentManifestPath));
  farm.hookCalls();
  const skipped = await createCase(commits.jsOnV2, { nativeCoverage: 'skip' });
  assert.ok(existsSync(skipped.experimentManifestPath));
  assert.deepEqual(farm.hookCalls(), []);
  await assert.rejects(
    // @ts-expect-error negative runtime validation: only `skip` is accepted.
    createCase(commits.jsOnV2, { nativeCoverage: false }),
    /nativeCoverage must be skip/u,
  );
});

test('eval.experiment.create refuses when nothing could be asked', async () => {
  const off = { enabled: false };
  await setSlots({ 'alpha-1': off, 'alpha-2': off, 'beta-1': off });
  await assert.rejects(createCase(commits.nativeV1, { datasetItemId: 'no-slots' }), {
    code: 'NATIVE_COVERAGE_UNVERIFIED',
    message: /no enabled slot of this project/u,
  });
  await setSlots();
  await assert.rejects(
    createCase(commits.nativeV1, {
      datasetItemId: 'no-base',
      source: { kind: 'git-ref', ref: 'main', repository: 'owner/repo' },
    }),
    { code: 'NATIVE_COVERAGE_UNVERIFIED', message: /names no full base commit/u },
  );
});

test('a create that waited for hosts keeps the experiment another create froze meanwhile', async () => {
  const item = { datasetItemId: 'raced' };
  farm.overrideHook('alpha', { delayMs: 800 });
  const slow = createCase(commits.nativeV1, item);
  const quick = await createCase(commits.nativeV1, { ...item, nativeCoverage: 'skip' });
  await writeEvalExperimentManifest(quick.experimentManifestPath, {
    ...quick.experimentManifest,
    missingData: ['written-meanwhile'],
  });
  await slow;
  const kept = await readEvalExperimentManifest(quick.experimentManifestPath);
  assert.deepEqual(kept.missingData, ['written-meanwhile']);
});

test('concurrent creates of one case agree on the experiment that was frozen', async () => {
  const both = await Promise.all(
    ['family-a', 'family-b'].map((familyId) =>
      createCase(commits.nativeV1, { datasetItemId: 'together', familyId }),
    ),
  );
  const kept = await readEvalExperimentManifest(both[0].experimentManifestPath);
  for (const { familyId, referencePackage } of both) {
    assert.equal(familyId, kept.familyId);
    assert.equal(referencePackage.packageHash, kept.case.referencePackageHash);
  }
});

test('eval.trial.start refuses hosts without the build before any run exists', async (t) => {
  const packageDir = path.join(farm.root, 'source/artifacts/result-packages');
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    path.join(farm.root, 'source/artifacts/reference.diff'),
    'diff --git a/value.ts b/value.ts\n--- a/value.ts\n+++ b/value.ts\n@@ -1 +1 @@\n-old\n+fixed\n',
  );
  const experiment = async (baseSha: string) => {
    const packagePath = path.join(packageDir, `${baseSha}.json`);
    const headSha = 'c'.repeat(40);
    await writeResultPackageManifest(
      packagePath,
      makeEvalResultPackage({
        project: COVERAGE_PROJECT,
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
    return createCase(baseSha, {
      source: { kind: 'package', packagePath },
      nativeCoverage: 'skip',
    });
  };
  const trial = (created: EvalExperimentCreateResult): EvalTrialStartParams => ({
    project: COVERAGE_PROJECT,
    experimentManifestPath: created.experimentManifestPath,
    axes: { runner: { name: 'claude' }, model: { name: 'opus' } },
    runner: 'claude',
    model: 'opus',
  });
  const start = (created: EvalExperimentCreateResult, extra: Record<string, unknown> = {}) =>
    call<EvalTrialStartResult>(Methods.EVAL_TRIAL_START, { ...trial(created), ...extra });
  t.after(deleteRuns);

  const uncovered = await experiment(commits.jsOnV2);
  // The validation prefix makes a queued cell fail once instead of retrying.
  await assert.rejects(start(uncovered), {
    code: 'NATIVE_BUILD_MISSING',
    message: /^Invalid eval\.trial\.start params: no native build for base/u,
  });
  farm.overrideHook('alpha', { exitCode: 1, stderr: 'offline' });
  farm.overrideHook('beta', { exitCode: 1, stderr: 'offline' });
  await assert.rejects(start(uncovered), {
    code: 'NATIVE_COVERAGE_UNVERIFIED',
    message: /^eval\.trial\.start refused: could not verify/u,
  });
  farm.overrideHook('alpha');
  farm.overrideHook('beta');

  // Only alpha has the build, and an unrestricted trial could land on beta.
  const partly = await experiment(commits.jsOnV1);
  await assert.rejects(start(partly), {
    code: 'NATIVE_BUILD_MISSING',
    userAction: /Limit slotId or allowedSlots to alpha/u,
  });
  // A queued run that loses its claim on alpha moves to beta, whoever named alpha.
  for (const requestedSlotId of [null, 'alpha-1'])
    await assert.rejects(
      evalTrialStart(
        { ...trial(partly), slotId: 'alpha-1', allowedSlots: ['alpha-1', 'beta-1'] },
        () => {},
        { requestedSlotId },
      ),
      { code: 'NATIVE_BUILD_MISSING' },
    );
  assert.deepEqual(getAllRuns(), [], 'no refused start left a run');

  // Automatic selection never picks a reserved phone, so its missing build refuses nothing.
  const phone = { platform: 'android', resources: { 'android-device': { adb_serial: 'P1' } } };
  await setSlots({ 'beta-1': phone });
  assert.ok((await start(partly, { trialId: 'beside-phone' })).run);
  await assert.rejects(start(partly, { trialId: 'on-phone', slotId: 'beta-1' }), {
    code: 'NATIVE_BUILD_MISSING',
  });
  await setSlots();

  assert.ok((await start(partly, { allowedSlots: ['alpha-1'] })).run);
  farm.hookCalls();
  const { run: skipped } = await start(uncovered, { nativeCoverage: 'skip' });
  assert.equal(skipped?.engineState?.evalExperiment?.nativeCoverage, 'skip');
  // A source build needs no prebuilt artifact.
  assert.ok((await start(uncovered, { prepareProfile: 'full' })).run);
  assert.deepEqual(farm.hookCalls(), []);
});

test('a pinned prebuilt project without the hook is refused before any slot work, not let through', async (t) => {
  const file = path.join(farm.root, 'projects', COVERAGE_PROJECT, 'project.json');
  const original = readFileSync(file, 'utf8');
  t.after(() => writeFileSync(file, original));
  const { hooks: _hooks, ...withoutHook } = JSON.parse(original) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify(withoutHook));
  farm.hookCalls();
  await assert.rejects(createCase(commits.jsOnV1, { datasetItemId: 'no-hook' }), {
    code: 'NATIVE_COVERAGE_UNAVAILABLE',
    message: /^eval\.experiment\.create refused: .* declares no hooks\.native_coverage/u,
  });
  // The run a direct create would make is pinned (comparison fix-bug with a start commit).
  const pinned = {
    project: COVERAGE_PROJECT,
    flowType: 'fix-bug' as const,
    lane: 'comparison' as const,
    startRef: commits.jsOnV1,
  };
  await assert.rejects(
    call(Methods.RUN_CREATE, {
      ...pinned,
      ticketOrPr: 'PROJ-4242',
      familyId: 'family-no-hook',
      variant: 'v1',
      completionPolicy: 'artifact-only',
    }),
    { code: 'NATIVE_COVERAGE_UNAVAILABLE', message: /^run\.create refused:/u },
  );
  assert.deepEqual(getAllRuns(), [], 'the refused create left no run');
  // Opt-outs: a skipped check, a source build, an unpinned run.
  assert.ok(
    existsSync(
      (await createCase(commits.jsOnV1, { datasetItemId: 'no-hook-skip', nativeCoverage: 'skip' }))
        .experimentManifestPath,
    ),
  );
  await assertPinnedRunNativeCoverage({ ...pinned, prepareProfile: 'full' });
  await assertPinnedRunNativeCoverage({ ...pinned, lane: 'production' });
  await assertPinnedRunNativeCoverage({ ...pinned, startRef: undefined });
  assert.deepEqual(farm.hookCalls(), []);
});

test('a directly created pinned run is checked like a trial', async () => {
  const pinned = {
    project: COVERAGE_PROJECT,
    flowType: 'dev' as const,
    lane: 'comparison' as const,
  };
  await assert.rejects(assertPinnedRunNativeCoverage({ ...pinned, startRef: commits.jsOnV2 }), {
    code: 'NATIVE_BUILD_MISSING',
    message: /^run\.create refused: no native build for base/u,
  });
  await assertPinnedRunNativeCoverage({
    ...pinned,
    startRef: commits.jsOnV1,
    allowedSlots: ['alpha-1'],
  });
  // A branch, a tag and an abbreviated commit name their base like a full SHA does.
  const origin = path.join(farm.root, 'origin');
  farm.git(origin, 'branch', 'on-v1', commits.jsOnV1);
  farm.git(origin, 'tag', '-a', 'v1-tag', '-m', 'v1', commits.jsOnV1);
  for (const startRef of ['on-v1', 'origin/on-v1', 'v1-tag', commits.jsOnV1.slice(0, 12)])
    await assertPinnedRunNativeCoverage({ ...pinned, startRef, allowedSlots: ['alpha-1'] });
  await assert.rejects(assertPinnedRunNativeCoverage({ ...pinned, startRef: 'main' }), {
    code: 'NATIVE_BUILD_MISSING',
    message: new RegExp(commits.jsOnV2, 'u'),
    userAction: /pinned_kind is "source"\.$/u,
  });
  await assert.rejects(assertPinnedRunNativeCoverage({ ...pinned, startRef: 'no-such-branch' }), {
    code: 'NATIVE_COVERAGE_UNVERIFIED',
  });
  // Hosts that see the branch at different commits could each prepare another base.
  const lagging = path.join(farm.root, 'lagging-origin');
  farm.git(farm.root, 'clone', '--quiet', '--bare', origin, lagging);
  farm.git(lagging, 'branch', '-f', 'on-v1', commits.nativeV1);
  farm.git(farm.repo('beta-1'), 'remote', 'set-url', 'origin', lagging);
  await assert.rejects(
    assertPinnedRunNativeCoverage({
      ...pinned,
      startRef: 'on-v1',
      allowedSlots: ['alpha-1', 'beta-1'],
    }),
    { code: 'NATIVE_COVERAGE_UNVERIFIED', message: /does not name one commit/u },
  );
  // A host the run cannot land on has no say in what the ref names.
  await setSlots({ 'beta-1': { lifecycle: 'custom' } });
  await assertPinnedRunNativeCoverage({
    ...pinned,
    startRef: 'on-v1',
    allowedSlots: ['alpha-1', 'beta-1'],
  });
  await setSlots();
  farm.git(farm.repo('beta-1'), 'remote', 'set-url', 'origin', origin);
});

test('run creation checks every host the run could land on, once', async (t) => {
  t.after(deleteRuns);
  const { runCreate } = await import('../methods/run.js');
  const request = {
    project: COVERAGE_PROJECT,
    flowType: 'fix-bug' as const,
    lane: 'comparison' as const,
    variant: 'v1',
    completionPolicy: 'artifact-only' as const,
    startRef: commits.jsOnV1,
    ticketOrPr: 'PROJ-4343',
    familyId: 'family-hosts',
  };
  // Only alpha has the build. The queue put the row on alpha, and it may move to beta later.
  const both = { ...request, allowedSlots: ['alpha-1', 'beta-1'] };
  for (const [params, sourceCallerRequest] of [
    [both, undefined],
    [{ ...both, slotId: 'alpha-1' }, both],
    [
      { ...both, slotId: 'alpha-1' },
      { ...both, slotId: 'alpha-1' },
    ],
    [{ ...request, slotId: 'alpha-1' }, request],
  ] as const)
    await assert.rejects(
      runCreate(structuredClone(params), () => {}, { sourceCallerRequest }),
      { code: 'NATIVE_BUILD_MISSING', userAction: /Limit slotId or allowedSlots to alpha/u },
    );
  assert.deepEqual(getAllRuns(), [], 'no refused create left a run');

  const pinned = { ...both, slotId: 'alpha-1' };
  // A manual slot takes no automatic placement, so its missing build refuses nothing. A phone the
  // caller named is tried first, whatever else the run may fall back to.
  await setSlots({ 'beta-1': { lifecycle: 'custom' } });
  await assertPinnedRunNativeCoverage(pinned, { callerRequest: {} });
  const phone = { platform: 'android', resources: { 'android-device': { adb_serial: 'P1' } } };
  await setSlots({ 'beta-1': phone });
  await assertPinnedRunNativeCoverage(pinned, { callerRequest: {} });
  const refused = { code: 'NATIVE_BUILD_MISSING' };
  const named = { callerRequest: { slotId: 'beta-1' } };
  await assert.rejects(assertPinnedRunNativeCoverage(pinned, named), refused);
  // Asking for a capability opens reserved phones, but only those that provide it.
  const file = path.join(farm.root, 'projects', COVERAGE_PROJECT, 'project.json');
  const original = readFileSync(file, 'utf8');
  t.after(() => writeFileSync(file, original));
  const action = (action_id: string) => ({ kind: 'slot-action', action_id });
  writeFileSync(
    file,
    JSON.stringify({
      ...(JSON.parse(original) as object),
      slot_actions: { boot: { label: 'boot', command: 'true' } },
      runtime_capabilities: {
        providers: {
          phone: {
            label: 'Phone',
            version: '1',
            share_policy: 'exclusive',
            cost: { class: 'low', resources: [] },
            actions: { acquire: action('boot'), health: action('boot'), release: action('boot') },
            release_effects: [],
          },
        },
      },
    }),
  );
  const { invalidateProjectVarsCache } = await import('../core/config.js');
  invalidateProjectVarsCache(COVERAGE_PROJECT);
  const asking = (id: string) =>
    assertPinnedRunNativeCoverage({ ...pinned, requiredCapabilities: [id] }, { callerRequest: {} });
  for (const id of ['phone', ' phone '])
    await assert.rejects(asking(id), { ...refused, message: /beta \(android\)/u });
  farm.hookCalls();
  await assert.rejects(asking('camera'), {
    code: 'NATIVE_COVERAGE_UNVERIFIED',
    message: /no enabled slot of this project can take it/u,
  });
  assert.deepEqual(farm.hookCalls(), [], 'no host was asked for slots that lack the capability');
  writeFileSync(file, original);
  invalidateProjectVarsCache(COVERAGE_PROJECT);
  await setSlots();

  farm.hookCalls();
  const { run } = await runCreate({ ...request, slotId: 'alpha-1' }, () => {});
  assert.equal(run?.slotId, 'alpha-1');
  assert.deepEqual(
    farm.hookCalls().map(({ machine }) => machine),
    ['alpha'],
  );
});

test('each machine is checked under the project configuration its own sources give it', async (t) => {
  const file = path.join(farm.root, 'projects', COVERAGE_PROJECT, 'project.json');
  const original = readFileSync(file, 'utf8');
  const { invalidateProjectVarsCache } = await import('../core/config.js');
  t.after(() => writeFileSync(file, original));
  const config = JSON.parse(original) as { prepare: { pinned_profiles: object } };
  // One machine's pack builds from source by default; the other's installs a prebuilt artifact.
  const packs = {
    source: { ...config, prepare: { ...config.prepare, pinned_profiles: { ios: ['full'] } } },
    prebuilt: config,
  };
  let turn = Promise.resolve();
  const under = (byMachine: Record<string, keyof typeof packs>) => ({
    execute: <T>(_machine: string, run: () => Promise<T>) => run(),
    read: <T>(machine: string, read: () => Promise<T>): Promise<T> => {
      const next = turn.then(() => {
        writeFileSync(file, JSON.stringify(packs[byMachine[machine]!]));
        invalidateProjectVarsCache(COVERAGE_PROJECT);
        return read();
      });
      turn = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  });
  const pinned = {
    project: COVERAGE_PROJECT,
    flowType: 'dev' as const,
    lane: 'comparison' as const,
    startRef: commits.jsOnV2,
  };
  await assertPinnedRunNativeCoverage(pinned, {
    machines: under({ alpha: 'source', beta: 'source' }),
  });
  await assert.rejects(
    assertPinnedRunNativeCoverage(pinned, {
      machines: under({ alpha: 'source', beta: 'prebuilt' }),
    }),
    { code: 'NATIVE_BUILD_MISSING', message: /beta \(ios\) missing-native-build/u },
  );
  // A machine whose sources do not resolve is no evidence of a build.
  const unresolved = async () => {
    throw new Error('pack lock unavailable');
  };
  await assert.rejects(
    assertPinnedRunNativeCoverage(pinned, {
      machines: { read: unresolved, execute: unresolved },
    }),
    { code: 'NATIVE_COVERAGE_UNVERIFIED', message: /alpha: pack lock unavailable/u },
  );
  // Neither is one that takes longer than a trial start may.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = <T>() => {
    t.mock.timers.tick(41_000);
    return new Promise<T>(() => {});
  };
  await assert.rejects(
    assertPinnedRunNativeCoverage(pinned, { machines: { read: stalled, execute: stalled } }),
    { code: 'NATIVE_COVERAGE_UNVERIFIED', message: /alpha: did not answer in time/u },
  );
});
