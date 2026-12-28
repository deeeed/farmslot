// The gate's own refusal of state proof from another or uncommitted commit, on packages the real
// recipe runner recorded in a real Git checkout, including a repair that keeps an original's proof.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { readRecordedEvidencePackage } from '@farmslot/adapter-sdk';
import { selectedRecipeClaims } from '@farmslot/adapter-sdk/evidence';
import {
  evidenceAttestationAvailable,
  RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  RECIPE_PROTOCOL_SCHEMA_URL,
  type RecipeClaimDeclaration,
  recipeRepairId,
  type RecipeRepairScope,
  recordedEvidenceClosureIdentity,
  type RecordedEvidencePackageInput,
  type Run,
} from '@farmslot/protocol';
import { createRecipeRunner, createStandardCoreAdapters } from '@farmslot/recipe-runner';

import { assessRecordedAcceptance } from './acceptance-proof.js';
import { makeReadyGatePackage, makeRun } from './test-fixtures.js';

const CLAIMS: RecipeClaimDeclaration[] = [
  { id: 'AC-1', claim: 'The header is stored.', proofMode: 'state' },
  { id: 'AC-2', claim: 'The chart is stored.', proofMode: 'state' },
];

function checkout(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gate-proof-source-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        ...['core.hooksPath=/dev/null', 'commit.gpgsign=false', 'user.name=Fixture'],
        'user.email=fixture@example.test',
      ]
        .flatMap((entry) => ['-c', entry])
        .concat(args),
      { cwd: root, encoding: 'utf8' },
    ).trim();
  git('init', '-q');
  writeFileSync(path.join(root, '.gitignore'), 'artifacts/\n');
  mkdirSync(path.join(root, 'artifacts'));
  const edit = (content: string) => writeFileSync(path.join(root, 'app.txt'), content);
  const commit = (content: string) => {
    edit(content);
    git('add', '.');
    git('commit', '-qm', content);
    return git('rev-parse', 'HEAD');
  };

  const field = { type: 'string' };
  const action = (description: string, example: Record<string, unknown>, names: string[]) => ({
    description,
    schema: {
      type: 'object',
      properties: Object.fromEntries(names.map((name) => [name, field])),
      additionalProperties: false,
    },
    examples: [{ intent: description, next: 'done', ...example }],
  });
  const runner = createRecipeRunner({
    actionManifest: {
      $schema: RECIPE_ACTION_MANIFEST_SCHEMA_URL,
      actions: {
        command: action('Read it.', { action: 'command', cmd: 'true' }, ['cmd']),
        assert_output: action(
          'Check it.',
          { action: 'assert_output', source: 'read', contains: 'stored' },
          ['source', 'contains'],
        ),
        end: { description: 'Finish.', examples: [{ action: 'end', status: 'pass' }] },
      },
    },
    adapters: createStandardCoreAdapters({ actions: ['command', 'assert_output', 'end'] }),
    defaultSource: { kind: 'operator', trust: 'trusted', name: 'gate proof source test' },
  });
  /** Record one execution proving `ids`; the rest stay missing or come from the repair's source. */
  const record = async (
    name: string,
    ids: string[],
    repairScope?: { scope: RecipeRepairScope; sourceRoots: Record<string, string> },
  ) => {
    const directory = path.join(root, 'artifacts', name);
    const nodes: Record<string, unknown> = {
      read: { action: 'command', cmd: 'printf stored', intent: 'Read.', next: `check-${ids[0]}` },
      done: { action: 'end', status: 'pass' },
    };
    ids.forEach((id, index) => {
      const next = ids[index + 1];
      nodes[`check-${id}`] = {
        action: 'assert_output',
        source: 'read',
        contains: 'stored',
        proves: [id],
        intent: `Confirm ${id}.`,
        next: next ? `check-${next}` : 'done',
      };
    });
    const result = await runner.run({
      recipeDocument: {
        $schema: RECIPE_PROTOCOL_SCHEMA_URL,
        proofTargets: CLAIMS.filter(({ id }) => ids.includes(id)),
        workflow: { entry: 'read', nodes },
      },
      projectRoot: root,
      artifactsDir: directory,
      claims: CLAIMS,
      recordVideo: false,
      recordingReason: 'The fixture captures no media.',
      ...(repairScope ? { repairScope } : {}),
    });
    assert.equal(result.status, 'pass');
    return { directory, input: (await readRecordedEvidencePackage(directory)).input };
  };
  return { commit, edit, record };
}

/** Every evidence reason the gate gives this package at `headSha`. */
function gate(input: RecordedEvidencePackageInput, headSha: string, run: Partial<Run> = {}) {
  assert.ok(input.claims);
  return assessRecordedAcceptance({
    run: makeRun(run),
    evidencePackage: makeReadyGatePackage({ headSha }),
    acceptance: {
      criteria: CLAIMS.map(({ id, claim }) => ({ id, text: claim })),
      ledger: { ...input.claims, criteria: selectedRecipeClaims(input) },
      issues: [],
    },
    inputs: [input],
  }).reasons;
}

test('the gate accepts clean proof of its head and refuses dirty or other-commit proof', async (t) => {
  const { commit, edit, record } = checkout(t);
  const baseline = commit('baseline');
  const { input: clean } = await record('clean', ['AC-1', 'AC-2']);
  assert.deepEqual(gate(clean, baseline), []);

  const head = commit('fix');
  const [other, ...rest] = gate(clean, head);
  assert.deepEqual(rest, []);
  assert.equal(other?.code, 'evidence-source-mismatch');
  assert.ok(other.message.includes(baseline.slice(0, 12)), other.message);
  assert.match(other.message, /\(AC-1, AC-2\)/);
  // An attestation covers evidence policy, never which source was tested.
  const readiness = { state: 'not-ready' as const, identity: { runId: 'r', generation: 0 } };
  assert.equal(evidenceAttestationAvailable({ ...readiness, reasons: [other] }), false);

  edit('uncommitted');
  const { input: dirty } = await record('dirty', ['AC-1', 'AC-2']);
  assert.match(gate(dirty, head)[0]?.message ?? '', /uncommitted changes/);
  // A blind trial's output is its uncommitted tree; it must still sit on the package commit.
  const blind: Partial<Run> = {
    engineState: {
      evalExperiment: {
        experimentId: 'e',
        experimentKey: 'k',
        experimentManifestPath: '/eval/experiment.json',
        packagePath: '/eval/candidate.json',
        candidateStrategyFingerprint: 'f',
        trialId: 't',
        blind: {
          version: 1,
          baseSha: head,
          problemDigest: 'problem',
          forbiddenInputs: [],
          referenceCommits: [],
          referencePatchId: 'patch',
        },
      },
    },
  };
  assert.deepEqual(gate(dirty, head, blind), []);
  assert.equal(gate(dirty, baseline, blind)[0]?.code, 'evidence-source-mismatch');
});

test('a repair keeps proof only from the commit its original package selected', async (t) => {
  const { commit, record } = checkout(t);
  const packageHead = commit('first head');
  const original = await record('original', ['AC-1', 'AC-2']);
  const recipeRunId = original.input.claims!.recipeRunId;
  const closureIdentity = recordedEvidenceClosureIdentity(original.input);
  const head = commit('repair');
  const packageHash = 'b'.repeat(64);
  const repair = (name: string, headSha: string) =>
    record(name, ['AC-2'], {
      sourceRoots: { [recipeRunId]: original.directory },
      scope: {
        schemaVersion: 1,
        repairId: recipeRepairId({ runId: 'run-1', packageHash, receiptIds: ['receipt-2'] }),
        runId: 'run-1',
        generation: 0,
        decisionId: 'decision-1',
        packageHash,
        packageHeadSha: headSha,
        reviewBaseSha: 'd'.repeat(40),
        reviewId: 'review-1',
        workerContextId: 'run-1:dev',
        repairRecipe: 'recipes/visual-repair.json',
        claims: CLAIMS,
        sources: [{ recipeRunId, closureIdentity, artifactRoot: 'artifacts/original', headSha }],
        retained: [{ claimId: 'AC-1', recipeRunId }],
        rejected: [
          {
            claimId: 'AC-2',
            proofMode: 'state',
            receiptId: 'receipt-2',
            reason: 'The chart value is wrong.',
            recipeRunId,
            closureIdentity,
            reviewedFiles: [],
            moments: [],
          },
        ],
      },
    });
  const kept = await repair('kept', packageHead);
  assert.deepEqual(gate(kept.input, head), []);
  // The original ran on a commit other than the one its package selected.
  const [reason, ...rest] = gate((await repair('wrong', 'c'.repeat(40))).input, head);
  assert.deepEqual(rest, []);
  assert.equal(reason?.code, 'evidence-source-mismatch');
  assert.match(reason.message, /\(AC-1\)/);
  assert.ok(reason.message.includes(packageHead.slice(0, 12)), reason.message);
});
