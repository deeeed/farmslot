import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { EvalBlindTrial, EvalProofInput } from '@farmslot/protocol';

import { blindTrialWorkerBoundary, withBlindTrialBoundary } from './blind-git.js';
import { usesBlindSeatbelt, usesEvalTrialCapsule } from './trial-policy.js';

const capsule: EvalBlindTrial = {
  version: 1,
  baseSha: 'a'.repeat(40),
  problemDigest: 'b'.repeat(64),
  referenceCommits: ['c'.repeat(40)],
  referencePatchId: 'd'.repeat(40),
  forbiddenInputs: [],
  isolation: { slotId: 'slot', slotEpoch: 1, capsulePath: '/caps' },
};
const proof: EvalProofInput = {
  version: 1,
  source: {
    baseSha: 'e'.repeat(40),
    headSha: 'a'.repeat(40),
    treeSha: 'f'.repeat(40),
    diffSha256: '0'.repeat(64),
  },
  acceptanceCriteria: ['Observe supplied behavior'],
  qa: { profile: { id: 'pr', title: 'QA', template_id: 'qa/default' }, inputs: {} },
  executionTemplate: {
    id: 'qa/default',
    sourceId: 'project:fixture',
    flow: 'qa',
    platforms: ['cli'],
    labels: [],
    relativePath: 'qa.md',
    sha256: '1'.repeat(64),
  },
};

function launch(blind: EvalBlindTrial, flowType: 'qa' | 'fix-bug'): string {
  const boundary = blindTrialWorkerBoundary({
    flowType,
    engineState: {
      evalExperiment: {
        blind,
        experimentId: 'experiment',
        experimentKey: 'experiment',
        experimentManifestPath: '/experiment.json',
        packagePath: '/package.json',
        candidateStrategyFingerprint: 'fixture',
        trialId: 'trial',
      },
    },
  });
  assert.ok(boundary);
  return withBlindTrialBoundary('true', boundary);
}

test('proof trials keep the capsule but launch without Seatbelt; legacy capsule trials keep it', () => {
  const proofTrial = { ...capsule, proof };
  assert.equal(usesEvalTrialCapsule(proofTrial), true);
  assert.equal(usesBlindSeatbelt(proofTrial), false);
  assert.equal(usesBlindSeatbelt(capsule), true);
  assert.equal(usesBlindSeatbelt({ ...capsule, executionPolicy: 'normal-slot' }), false);
  assert.equal(usesBlindSeatbelt(undefined), false);

  const unsandboxed = launch(proofTrial, 'qa');
  assert.doesNotMatch(unsandboxed, /sandbox-exec|export FARMSLOT_BLIND_SEATBELT/);
  // An ambient value would make the web adapter demand a Seatbelt that is absent.
  assert.match(unsandboxed, /^unset [^&]*\bFARMSLOT_BLIND_SEATBELT\b/);
  // Recipes and Pi key their capsule behavior on the trial marker, set for every capsule worker.
  assert.match(unsandboxed, /^unset [^&]*\bFARMSLOT_BLIND_TRIAL\b/);
  assert.match(unsandboxed, /export FARMSLOT_BLIND_TRIAL=1/);
  // The credential boundary stays: recording gh first on PATH, an empty gh config, env -i.
  assert.match(unsandboxed, /export PATH='\/caps\/boundary\/bin':"\$PATH"/);
  assert.match(unsandboxed, /export GH_CONFIG_DIR='\/caps\/boundary\/gh-config'/);
  assert.match(unsandboxed, /\/usr\/bin\/env -i .* \/bin\/sh -c 'true'$/);

  const sandboxed = launch(capsule, 'fix-bug');
  assert.match(sandboxed, /export FARMSLOT_BLIND_SEATBELT=1/);
  assert.match(sandboxed, /export FARMSLOT_BLIND_TRIAL=1/);
  assert.match(
    sandboxed,
    /\/usr\/bin\/sandbox-exec -f '\/caps\/boundary\/sandbox\.sb' \/bin\/sh -c/,
  );
});

test('blind workers get background runner traffic off, whatever the ambient value', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'blind-nonessential-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'boundary'));
  symlinkSync(os.tmpdir(), path.join(root, 'boundary', 'tmp'));
  const command = withBlindTrialBoundary('printf %s "$CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"', {
    capsule: root,
    baseSha: 'a'.repeat(40),
    seatbelt: false,
  });
  const result = spawnSync('/bin/sh', ['-c', command], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '1');
});
