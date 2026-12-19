import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { EvalExperimentManifest, EvalProofInput } from '@farmslot/protocol';

import type { GitHubService, RestServiceOpts } from '../integrations/github-client.js';
import {
  prepareBaseShaEnvExports,
  resolvePinnedPrepareBaseSha,
  resolvePrepareBaseSha,
} from '../prepare/pinned-prepare.js';
import { parseQaResult } from '../qa/completion.js';
import { makeEvalResultPackage, makeRun } from '../run-engine/test-fixtures.js';
import { buildQaTaskSection, writeQaInput } from '../tasks/qa-input.js';

import { proofInputFixture } from './first-output.test-support.js';
import { computeExperimentKey, sha256Text } from './package-store.js';
import {
  assertProofExecutionProvenance,
  blindPrepareBaseOptions,
  buildScrubbedCommitSha,
  effectiveProofCommits,
  ensureProofScrubbedCommits,
  resolveTrialProof,
  SCRUBBED_PROOF_BASE_MESSAGE,
  SCRUBBED_PROOF_HEAD_MESSAGE,
  scrubbedProofSource,
  validateStoredProofCase,
  workerProofInput,
  workerQaSelection,
} from './proof-scrubbed-commits.js';

function notImpl(): never {
  throw new Error('not implemented');
}

function fakeGitHub(commits: Record<string, string>): GitHubService {
  return {
    prView: notImpl,
    prList: notImpl,
    prListFields: notImpl,
    prChecks: notImpl,
    prCreate: notImpl,
    prEdit: notImpl,
    prComment: notImpl,
    prReady: notImpl,
    repoView: notImpl,
    graphql: notImpl,
    async rest<T>(_method: string, restPath: string, _opts?: RestServiceOpts): Promise<T> {
      const sha = restPath.split('/').pop() ?? '';
      const treeSha = commits[sha];
      if (!treeSha) throw new Error(`unexpected commit lookup: ${restPath}`);
      return { sha, tree: { sha: treeSha } } as T;
    },
  };
}

test('buildScrubbedCommitSha matches git commit-tree bit-for-bit for sha1 and sha256', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'scrubbed-commit-sha-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Farmslot Blind Eval',
    GIT_AUTHOR_EMAIL: 'blind@farmslot.invalid',
    GIT_AUTHOR_DATE: '946684800 +0000',
    GIT_COMMITTER_NAME: 'Farmslot Blind Eval',
    GIT_COMMITTER_EMAIL: 'blind@farmslot.invalid',
    GIT_COMMITTER_DATE: '946684800 +0000',
  };
  for (const format of ['sha1', 'sha256'] as const) {
    const repo = path.join(root, format);
    await mkdir(repo);
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
    git('init', '-q', `--object-format=${format}`);
    await writeFile(path.join(repo, 'file.txt'), 'before\n');
    git('add', 'file.txt');
    const baseTree = git('write-tree');
    await writeFile(path.join(repo, 'file.txt'), 'after\n');
    git('add', 'file.txt');
    const headTree = git('write-tree');

    const gitBase = git(
      '-c',
      'commit.gpgsign=false',
      'commit-tree',
      baseTree,
      '-m',
      SCRUBBED_PROOF_BASE_MESSAGE,
    );
    const computedBase = buildScrubbedCommitSha(baseTree, SCRUBBED_PROOF_BASE_MESSAGE);
    assert.equal(computedBase, gitBase);

    const gitHead = git(
      '-c',
      'commit.gpgsign=false',
      'commit-tree',
      headTree,
      '-p',
      gitBase,
      '-m',
      SCRUBBED_PROOF_HEAD_MESSAGE,
    );
    const computedHead = buildScrubbedCommitSha(
      headTree,
      SCRUBBED_PROOF_HEAD_MESSAGE,
      computedBase,
    );
    assert.equal(computedHead, gitHead);
  }
});

test('ensureProofScrubbedCommits upgrades pre-scrub experiments without invalidating stored experimentKey', async () => {
  const baseSha = '1'.repeat(40);
  const headSha = '2'.repeat(40);
  const treeSha = '3'.repeat(40);
  const baseTreeSha = '4'.repeat(40);
  const fixture = proofInputFixture();
  const legacyProof: EvalProofInput = {
    ...fixture,
    source: {
      baseSha,
      headSha,
      treeSha,
      diffSha256: '5'.repeat(64),
    },
  };
  const source = { kind: 'merged-pr' as const, repo: 'owner/repo', prNumber: 42344 };
  const refPkg = makeEvalResultPackage({
    project: 'mobile',
    taskProfile: 'proof',
    role: 'reference',
    proof: legacyProof,
    source,
  });
  const objectiveHash = sha256Text('Verify behavior');
  const experimentKey = computeExperimentKey({
    project: 'mobile',
    source,
    taskProfile: 'proof',
    proof: legacyProof,
    objectiveHash,
    rubricId: 'eval-default',
    rubricVersion: '1',
  });
  const manifest: EvalExperimentManifest = {
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'exp-legacy',
    experimentKey,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    project: 'mobile',
    familyId: 'fam-legacy',
    case: {
      caseId: 'case-1',
      taskProfile: 'proof',
      source,
      proof: legacyProof,
      objectiveHash,
      problemStatement: 'Verify behavior',
      referencePackageId: refPkg.packageId,
      referencePackageHash: refPkg.packageHash,
      referencePackagePath: '/tmp/ref.json',
    },
    rubric: {
      taskProfile: 'proof',
      rubricId: 'eval-default',
      rubricVersion: '1',
      requiredEvidence: [],
    },
    candidateStrategies: [],
    trials: [],
    missingData: [],
  };

  assert.equal(validateStoredProofCase(manifest, refPkg, {}), legacyProof);
  const resolved = await resolveTrialProof(
    manifest,
    refPkg,
    {},
    fakeGitHub({ [baseSha]: baseTreeSha }),
  );
  assert.ok(resolved);
  const expectedSource = scrubbedProofSource(legacyProof.source, baseTreeSha);
  assert.deepEqual(resolved.source, expectedSource);
  assert.equal(legacyProof.source.scrubbedHeadSha, undefined, 'stored proof is not mutated');

  // Re-running on an already-scrubbed proof makes zero network calls and rejects tampering.
  const reused = await ensureProofScrubbedCommits(resolved, source, refPkg, fakeGitHub({}));
  assert.equal(reused, resolved);
  await assert.rejects(
    ensureProofScrubbedCommits(
      { ...resolved, source: { ...resolved.source, scrubbedHeadSha: 'f'.repeat(40) } },
      source,
      refPkg,
      fakeGitHub({}),
    ),
    /does not match its admitted trees/,
  );
});

test('qa-input writes effective scrubbed commits into TASK.md and inputs/qa.json without exposing raw commits', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'qa-input-scrubbed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'inputs'), { recursive: true });
  const baseFixture = proofInputFixture();
  const proof: EvalProofInput = {
    ...baseFixture,
    qa: {
      profile: {
        ...baseFixture.qa.profile,
        inputs: {
          scope: {
            kind: 'range',
            base: baseFixture.source.baseSha,
            head: baseFixture.source.headSha,
          },
        },
        input_fields: [
          {
            path: 'scope.head',
            title: 'Head',
            type: 'select',
            options: [
              { value: baseFixture.source.headSha, title: 'Implementation' },
              { value: baseFixture.source.headSha.slice(0, 7), title: 'Implementation short' },
            ],
          },
        ],
      },
      inputs: {
        scope: {
          kind: 'range',
          base: baseFixture.source.baseSha.slice(0, 7),
          head: baseFixture.source.headSha.slice(0, 7),
          expectedBaseSha: baseFixture.source.baseSha,
          expectedHeadSha: baseFixture.source.headSha,
        },
      },
    },
  };
  const effective = effectiveProofCommits(proof);
  const run = {
    ...makeRun({ flowType: 'qa' }),
    qa: proof.qa,
    qaSource: effective,
    executionTemplate: proof.executionTemplate,
    engineState: {
      evalExperiment: {
        experimentId: 'exp',
        experimentKey: 'key',
        experimentManifestPath: '/m.json',
        packagePath: '/p.json',
        candidateStrategyFingerprint: 'fp',
        trialId: 't1',
        blind: {
          version: 1 as const,
          baseSha: effective.headSha,
          problemDigest: 'p',
          referenceCommits: [proof.source.headSha],
          referencePatchId: 'r',
          forbiddenInputs: [],
          proof,
        },
      },
    },
  };

  await writeQaInput(root, run);
  const qaJsonText = await readFile(path.join(root, 'inputs/qa.json'), 'utf8');
  assert.ok(!qaJsonText.includes(proof.source.headSha), 'real headSha must not appear in qa.json');
  assert.ok(
    !qaJsonText.includes(proof.source.headSha.slice(0, 7)),
    'abbreviated real headSha must not appear in qa.json',
  );
  assert.ok(!qaJsonText.includes(proof.source.baseSha), 'real baseSha must not appear in qa.json');
  assert.ok(
    !qaJsonText.includes(proof.source.baseSha.slice(0, 7)),
    'abbreviated real baseSha must not appear in qa.json',
  );
  const qaJson = JSON.parse(qaJsonText);
  const expectedQa = workerQaSelection(proof.qa, proof);
  assert.deepEqual(qaJson.source, effective);
  assert.deepEqual(qaJson.profile, expectedQa.profile);
  assert.equal(qaJson.profile.input_fields[0].options.length, 1);
  assert.equal(qaJson.profile.input_fields[0].options[0].value, effective.headSha);
  assert.deepEqual(qaJson.inputs, expectedQa.inputs);
  assert.deepEqual(qaJson.proof, workerProofInput(proof));
  assert.equal(qaJson.proof.source.baseSha, effective.baseSha);
  assert.equal(qaJson.proof.source.headSha, effective.headSha);
  assert.equal(qaJson.proof.source.scrubbedHeadSha, undefined);

  const section = buildQaTaskSection(root, run);
  assert.ok(section.includes(`git diff ${effective.baseSha}..${effective.headSha}`));
  assert.ok(!section.includes('and local `git log`'));
  assert.ok(!section.includes(proof.source.headSha));
  assert.ok(!section.includes(proof.source.baseSha));
});

test('qa completion validates qa-result.json and execution-provenance against effective scrubbed commits', () => {
  const baseFixture = proofInputFixture();
  const proof: EvalProofInput = {
    ...baseFixture,
    qa: {
      profile: {
        ...baseFixture.qa.profile,
        inputs: { scope: { kind: 'ref', expectedHeadSha: baseFixture.source.headSha } },
      },
      inputs: { scope: { kind: 'ref', head: baseFixture.source.headSha } },
    },
  };
  const effective = effectiveProofCommits(proof);
  const expectedQa = workerQaSelection(proof.qa, proof);
  const run = {
    ...makeRun({ flowType: 'qa' }),
    qa: proof.qa,
    qaSource: effective,
    engineState: {
      evalExperiment: {
        experimentId: 'exp',
        experimentKey: 'key',
        experimentManifestPath: '/m.json',
        packagePath: '/p.json',
        candidateStrategyFingerprint: 'fp',
        trialId: 't1',
        blind: {
          version: 1 as const,
          baseSha: effective.headSha,
          problemDigest: 'p',
          referenceCommits: [proof.source.headSha],
          referencePatchId: 'r',
          forbiddenInputs: [],
          proof,
        },
      },
    },
  };
  const validEnvelope = {
    version: 1,
    runId: run.id,
    qa: expectedQa,
    source: effective,
    scope: {
      path: 'qa-scope.json',
      digest: `sha256:${'1'.repeat(64)}`,
      suiteDigest: `sha256:${'2'.repeat(64)}`,
    },
    suitePath: 'suite',
    packages: { smoke: 'packages/smoke' },
    smoke: { caseId: 'smoke', proofTarget: 'target-1' },
  };
  const parsed = parseQaResult(validEnvelope, run, effective.headSha);
  assert.deepEqual(parsed.source, effective);
  assert.deepEqual(parsed.qa, expectedQa);

  assert.throws(
    () => parseQaResult({ ...validEnvelope, qa: proof.qa }, run, effective.headSha),
    /preset or input snapshot/,
  );

  assert.throws(
    () =>
      parseQaResult(
        { ...validEnvelope, source: { baseSha: proof.source.baseSha, headSha: effective.headSha } },
        run,
        effective.headSha,
      ),
    /frozen proof base/,
  );

  const req = (cond: unknown, msg: string): asserts cond => {
    if (!cond) throw new Error(msg);
  };
  assert.doesNotThrow(() =>
    assertProofExecutionProvenance(
      {
        schemaVersion: 1,
        valid: true,
        drift: [],
        snapshots: [{ product: { head: effective.headSha, status: '' } }],
      },
      proof,
      req,
    ),
  );
  assert.throws(
    () =>
      assertProofExecutionProvenance(
        {
          schemaVersion: 1,
          valid: true,
          drift: [],
          snapshots: [{ product: { head: proof.source.headSha, status: '' } }],
        },
        proof,
        req,
      ),
    /different or temporarily modified product source/,
  );
});

test('pinned prepare keeps FARMSLOT_PREPARE_BASE_SHA on real proof.source.headSha while blindBaseSha uses scrubbed head', () => {
  const proof = proofInputFixture();
  const effective = effectiveProofCommits(proof);
  const opts = blindPrepareBaseOptions({
    version: 1,
    baseSha: effective.headSha,
    problemDigest: 'p',
    referenceCommits: [proof.source.headSha],
    referencePatchId: 'r',
    forbiddenInputs: [],
    proof,
  });
  assert.equal(opts.blindBaseSha, effective.headSha);
  assert.equal(opts.pinnedPrepareBaseSha, proof.source.headSha);
  assert.notEqual(opts.pinnedPrepareBaseSha, opts.blindBaseSha);
  assert.equal(resolvePrepareBaseSha(opts), proof.source.headSha);
  assert.equal(
    resolvePinnedPrepareBaseSha(opts.pinnedPrepareBaseSha, effective.headSha),
    proof.source.headSha,
  );
  // Unpinned QA proof prepare still exports FARMSLOT_PREPARE_BASE_SHA when pinnedPrepareBaseSha is set.
  assert.deepEqual(
    prepareBaseShaEnvExports(false, opts.pinnedPrepareBaseSha, { resolvedSha: effective.headSha }),
    [`export FARMSLOT_PREPARE_BASE_SHA='${proof.source.headSha}'`],
  );
  assert.deepEqual(
    prepareBaseShaEnvExports(false, undefined, { resolvedSha: effective.headSha }),
    [],
  );
  // Non-proof trials fall back to the resolved start ref.
  assert.equal(resolvePinnedPrepareBaseSha(undefined, effective.headSha), effective.headSha);
});

test('proof QA scope resolves the scrubbed local range, keeping only range options', () => {
  const fixture = proofInputFixture();
  const { scrubbedBaseSha, scrubbedHeadSha } = fixture.source;
  const range = { kind: 'range', base: scrubbedBaseSha, head: scrubbedHeadSha };
  const proof: EvalProofInput = {
    ...fixture,
    qa: {
      profile: {
        ...fixture.qa.profile,
        inputs: {
          scope: { kind: 'pr', url: 'https://github.com/o/r/pull/1', proofLane: 'source-dev' },
        },
      },
      inputs: {
        proof_lane: 'source-dev',
        scope: {
          kind: 'pr',
          url: 'EVAL-1',
          expectedHeadSha: fixture.source.headSha,
          remoteFeatureFlags: { flag: 'treatment' },
          mainnetOptIn: true,
          allowSameHead: false,
          window: 24,
        },
      },
    },
  };

  // Same-kind preset options apply under the admitted ones; both places carry one range.
  const bound = {
    ...range,
    proofLane: 'source-dev',
    remoteFeatureFlags: { flag: 'treatment' },
    mainnetOptIn: true,
    allowSameHead: false,
  };
  const worker = workerQaSelection(proof.qa, proof);
  assert.deepEqual(worker.inputs, { proof_lane: 'source-dev', scope: bound });
  assert.deepEqual(worker.profile.inputs, { scope: bound });

  // A preset of another kind never applies, as the resolver ignores it.
  const crossKind = workerQaSelection(
    {
      ...proof.qa,
      profile: {
        ...proof.qa.profile,
        inputs: { scope: { kind: 'pr', proofLane: 'official-unmodified' } },
      },
      inputs: { scope: { kind: 'range', base: 'x', head: 'y', remoteFeatureFlags: { f: true } } },
    },
    proof,
  );
  assert.deepEqual(crossKind.inputs.scope, { ...range, remoteFeatureFlags: { f: true } });
  assert.deepEqual(crossKind.profile.inputs?.scope, crossKind.inputs.scope);

  // A selection without any scope still gets the proof range in both places.
  const scopeless = workerQaSelection(fixture.qa, fixture);
  assert.deepEqual(scopeless.inputs, { scope: range });
  assert.deepEqual(scopeless.profile.inputs, { scope: range });
  assert.equal(workerQaSelection(proof.qa, undefined), proof.qa);
});
