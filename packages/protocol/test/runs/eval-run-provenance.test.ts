import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  EvalComparisonEligibility,
  EvalPackageSource,
  RunEngineState,
  RunSkillsSourceOverride,
} from '../../src/index.js';
import {
  type EvalProvenanceTrialResult,
  evalRunProvenanceView,
  shortFamilyId,
} from '../../src/runs/eval-run-provenance.js';

const BASE = 'a1b2c3d4'.repeat(5);
const HEAD = 'e5f6a7b8'.repeat(5);
const SKILLS = '1234567a'.repeat(5);

const evalExperiment: NonNullable<RunEngineState['evalExperiment']> = {
  experimentId: 'experiment-0123456789abcdef0123',
  experimentKey: '0123456789abcdef0123',
  experimentManifestPath: '/evals/experiment-manifest.json',
  packagePath: '/evals/candidate.json',
  candidateStrategyFingerprint: 'fingerprint',
  trialId: 'trial-1',
};

const run = {
  id: 'run-1',
  lane: 'comparison' as const,
  ticketOrPr: 'EVAL-012345678901',
  engineState: { evalExperiment },
};

const mergedPr: EvalPackageSource = {
  kind: 'merged-pr',
  repo: 'acme/app',
  prNumber: 42,
  url: 'https://github.com/acme/app/pull/42',
  title: 'fix(cart): TEAM-9 keep totals',
  baseSha: BASE,
  headSha: HEAD,
};

function result(
  source: EvalPackageSource,
  comparisonEligibility: EvalComparisonEligibility = { status: 'eligible' },
  runId = run.id,
): EvalProvenanceTrialResult {
  return {
    run: { id: runId },
    candidatePackage: { source },
    comparisonEligibility,
    experimentManifest: {
      datasetId: 'cart-bugs',
      case: { caseId: 'case-7', label: 'Cart totals', source },
      trials: [],
    },
  };
}

function facts(view: ReturnType<typeof evalRunProvenanceView>): Record<string, string> {
  return Object.fromEntries((view?.facts ?? []).map(({ id, value }) => [id, value]));
}

test('a merged PR reference links the PR and names base, reference head, dataset and case', () => {
  const view = evalRunProvenanceView(run, result(mergedPr));
  assert.deepEqual(view?.reference, {
    kind: 'merged-pr',
    kindLabel: 'Merged PR',
    label: 'acme/app#42',
    title: 'fix(cart): TEAM-9 keep totals',
    link: { kind: 'url', url: 'https://github.com/acme/app/pull/42' },
  });
  assert.deepEqual(facts(view), {
    base: 'a1b2c3d',
    'reference-head': 'e5f6a7b',
    dataset: 'cart-bugs',
    case: 'case-7',
  });
  assert.equal(view?.facts.find(({ id }) => id === 'reference-head')?.detail, HEAD);
  assert.deepEqual(view?.tickets, [], 'a key in the PR title or the EVAL- ref is not a ticket');
});

test('a PR with no usable URL links GitHub, and never a non-http scheme', () => {
  for (const url of [undefined, 'javascript:alert(1)'])
    assert.deepEqual(evalRunProvenanceView(run, result({ ...mergedPr, url }))?.reference?.link, {
      kind: 'url',
      url: 'https://github.com/acme/app/pull/42',
    });
});

test('git-ref, prior-run and package references each keep their own identity', () => {
  const gitRef = evalRunProvenanceView(
    run,
    result({ kind: 'git-ref', ref: 'release/2.1', repository: 'acme/app', headSha: HEAD }),
  );
  assert.equal(gitRef?.reference?.label, 'release/2.1');
  assert.equal(gitRef?.reference?.title, 'acme/app');
  assert.equal(gitRef?.reference?.link, null);
  assert.equal(facts(gitRef)['reference-head'], 'e5f6a7b');

  const prior = evalRunProvenanceView(run, result({ kind: 'prior-run', runId: '89abcdef-0000' }));
  assert.equal(prior?.reference?.label, '#run/89abcdef');
  assert.deepEqual(prior?.reference?.link, { kind: 'run', runId: '89abcdef-0000' });

  const pkg = evalRunProvenanceView(run, result({ kind: 'package', packageId: 'pkg-12' }));
  assert.equal(pkg?.reference?.label, 'pkg-12');
  assert.equal(pkg?.reference?.link, null);
});

test('a source with no base falls back to the commit the trial started from', () => {
  const started = {
    ...run,
    startRef: { requestedRef: 'main', resolvedSha: BASE, source: { kind: 'manual' as const } },
  };
  const source: EvalPackageSource = { kind: 'package', packageId: 'pkg-12' };
  assert.equal(facts(evalRunProvenanceView(started, result(source))).base, 'a1b2c3d');
  assert.equal(facts(evalRunProvenanceView(run, result(source))).base, undefined);
});

test('skills provenance names ref, short sha and dirty state', () => {
  const skills: RunSkillsSourceOverride = {
    mode: 'ref',
    requestedRef: 'feat/loop',
    resolvedSha: SKILLS,
    dirty: false,
    digest: 'd',
    resolvedPath: '/private/skills',
  };
  const value = (override: Partial<RunSkillsSourceOverride>) =>
    facts(evalRunProvenanceView({ ...run, skillsSourceOverride: { ...skills, ...override } }))
      .skills;
  assert.equal(value({}), 'feat/loop @ 1234567');
  assert.equal(value({ requestedRef: SKILLS }), '1234567');
  assert.equal(
    value({ mode: 'path', requestedRef: undefined, dirty: true }),
    'local checkout @ 1234567 · dirty',
  );
});

test('every eligibility status has its own tone and keeps its reason', () => {
  for (const [status, tone] of [
    ['pending', 'pending'],
    ['eligible', 'ok'],
    ['contaminated', 'warn'],
    ['invalid', 'fail'],
  ] as const)
    assert.deepEqual(
      evalRunProvenanceView(run, result(mergedPr, { status, reason: 'why' }))?.eligibility,
      { status, tone, reason: 'why' },
    );
});

test('the harness profile comes from the run, then the package, then this trial', () => {
  const profile = (id: string) => ({
    id,
    runner: 'pi',
    label: id.toUpperCase(),
    capabilities: {
      subagents: false,
      planMode: false,
      compactionGuard: false,
      structuredTools: false,
      mcp: false,
      nativeChat: false,
    },
  });
  const reply = result(mergedPr);
  const withTrials: EvalProvenanceTrialResult = {
    ...reply,
    experimentManifest: {
      case: { caseId: 'case-7', source: mergedPr },
      trials: [
        { trialId: 'trial-0', harnessProfile: profile('other') },
        { trialId: 'trial-1', harnessProfile: profile('mine') },
      ],
    },
  };
  assert.equal(facts(evalRunProvenanceView(run, withTrials)).harness, 'MINE');
  const packaged: EvalProvenanceTrialResult = {
    ...withTrials,
    candidatePackage: { source: mergedPr, harnessProfile: profile('package') },
  };
  assert.equal(facts(evalRunProvenanceView(run, packaged)).harness, 'PACKAGE');
  assert.equal(
    facts(evalRunProvenanceView({ ...run, harnessProfile: profile('run') }, packaged)).harness,
    'RUN',
  );
});

test('before the read, or with a reply for another run, no reference or eligibility shows', () => {
  for (const reply of [undefined, result(mergedPr, { status: 'eligible' }, 'run-2')]) {
    const view = evalRunProvenanceView(run, reply);
    assert.equal(view?.hasTrial, true);
    assert.equal(view?.reference, null);
    assert.equal(view?.eligibility, null);
  }
});

test('ordinary runs have no eval provenance; linked tickets show when the run names them', () => {
  assert.equal(evalRunProvenanceView({ id: 'r', lane: 'production', ticketOrPr: 'TEAM-1' }), null);
  const view = evalRunProvenanceView({
    ...run,
    linkedTicketRefs: ['TEAM-9'],
    links: [{ label: 'Jira', url: 'https://jira.example/browse/TEAM-1' }],
  });
  assert.deepEqual(view?.tickets, [{ ref: 'TEAM-9', url: 'https://jira.example/browse/TEAM-9' }]);
});

test('eval family ids keep their distinguishing hash', () => {
  assert.equal(shortFamilyId('experiment-0123456789abcdef0123'), 'experiment-01234567');
  assert.equal(shortFamilyId('experiment-01234567'), 'experiment-01234567');
  assert.equal(shortFamilyId('experiment-first'), 'experiment-first');
  assert.equal(shortFamilyId('experiment-blind-dispatch'), 'experiment-blind-di');
  assert.equal(shortFamilyId('0f3c9a52-1111-4222-8333-444455556666'), '0f3c9a52');
  assert.equal(shortFamilyId('fam-1'), 'fam-1');
  assert.equal(shortFamilyId(null), '-');
});
