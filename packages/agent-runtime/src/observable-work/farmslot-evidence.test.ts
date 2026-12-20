import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import {
  canonicalEvidenceBundleJson,
  evidenceBundleId,
  type EvidenceReviewBundle,
} from '@farmslot/protocol';

import { FARMSLOT_EVIDENCE_FORMAT, farmslotEvidenceResolver } from './farmslot-evidence.js';
import { verifyWorkProof } from './proof.js';
import { temporaryDirectory } from './work.test-support.js';

const HEAD = '2'.repeat(40);
const target = { repo: 'pebble-labs/pebblenote', revision: HEAD };

function evidence(t: TestContext, change: (bundle: EvidenceReviewBundle) => void = () => {}) {
  const store = temporaryDirectory(t);
  const image = Buffer.from('not really a picture');
  const sha256 = createHash('sha256').update(image).digest('hex');
  const still = { sha256, mediaType: 'image/webp' as const, bytes: image.length };
  const bundle: EvidenceReviewBundle = {
    schema: 'farmslot-evidence-review-bundle-v1',
    task: { initialAsk: 'Show a banner.' },
    repo: { name: target.repo, baseSha: '1'.repeat(40), headSha: HEAD },
    run: {
      id: 'run-1',
      recipe: 'Banner',
      endedAt: '2026-12-18T16:42:00.000Z',
      producer: 'test 1.0.0',
    },
    criteria: [
      {
        id: 'AC-1',
        text: 'A banner appears.',
        registration: 'registered',
        verdict: 'proven',
        cases: [
          {
            id: 'web',
            label: 'web',
            verdict: 'proven',
            expectations: [{ text: 'See it.', ok: true, traceIndex: 0 }],
            stills: [still],
          },
        ],
        counts: { proven: 1, failed: 0, missing: 0, scopeReview: 0 },
      },
    ],
    story: [],
    policy: { mode: 'stills', tier: 'org' },
    redaction: { scrubber: 'test', version: 1 },
  };
  change(bundle);
  const digest = evidenceBundleId(bundle);
  const manifest = path.join(store, 'bundles', digest.slice(7), 'bundle.json');
  const blob = path.join(store, 'blobs', 'sha256', sha256);
  mkdirSync(path.dirname(manifest), { recursive: true });
  mkdirSync(path.dirname(blob), { recursive: true });
  writeFileSync(manifest, canonicalEvidenceBundleJson(bundle));
  writeFileSync(blob, image);
  const passed = { digest, runId: 'run-1', repo: target.repo, headSha: HEAD, runPassed: true };
  const verify = (runResult: unknown = passed, against: typeof target | undefined = target) =>
    verifyWorkProof(
      { format: FARMSLOT_EVIDENCE_FORMAT, digest },
      new Map([[FARMSLOT_EVIDENCE_FORMAT, farmslotEvidenceResolver({ store, runResult })]]),
      against,
    );
  return { manifest, blob, passed, verify, digest };
}

const checks = ({
  byteIntegrity,
  targetMatch,
  executionOutcome,
  verifiedPass,
}: ReturnType<ReturnType<typeof evidence>['verify']>) => [
  byteIntegrity,
  targetMatch,
  executionOutcome,
  verifiedPass,
];

describe('observable work proof', () => {
  it('needs matching bytes, the chosen target and a trusted pass together', (t) => {
    const { verify, passed } = evidence(t);
    assert.deepEqual(checks(verify()), ['verified', 'match', 'passed', true]);
    // Matching bytes alone never establish a pass.
    assert.deepEqual(checks(verify(null)), ['verified', 'match', 'unverified', false]);
    for (const other of [
      { ...passed, runId: 'run-2' },
      { ...passed, headSha: '3'.repeat(40) },
      { ...passed, digest: `sha256:${'0'.repeat(64)}` },
      { ...passed, runPassed: 'true' },
    ])
      assert.deepEqual(checks(verify(other)), ['verified', 'match', 'unverified', false]);
  });

  it('fails a run that failed after every criterion passed', (t) => {
    const { verify, passed } = evidence(t);
    const report = verify({ ...passed, runPassed: false });
    assert.deepEqual(checks(report), ['verified', 'match', 'failed', false]);
    assert.equal(report.summary, 'run failed');
  });

  it('lets a failed criterion win over a passing run', (t) => {
    const { verify } = evidence(t, (bundle) => {
      const [criterion] = bundle.criteria;
      criterion!.verdict = 'failed';
      criterion!.cases[0]!.verdict = 'failed';
      criterion!.counts = { proven: 0, failed: 1, missing: 0, scopeReview: 0 };
    });
    assert.deepEqual(checks(verify()), ['verified', 'match', 'failed', false]);
  });

  it('follows the target the reader names, not the one in the evidence', (t) => {
    const { verify, passed } = evidence(t);
    const moved = verify(passed, { ...target, revision: '3'.repeat(40) });
    assert.deepEqual(checks(moved), ['verified', 'mismatch', 'passed', false]);
    assert.equal(moved.summary, 'target moved');
    const short = verify(passed, { ...target, revision: HEAD.slice(0, 7) });
    assert.deepEqual(checks(short), ['verified', 'unknown', 'passed', false]);
    const other = verify(passed, { ...target, repo: 'pebble-labs/fork' });
    assert.equal(other.targetMatch, 'mismatch');
  });

  it('never verifies missing, altered or oversized evidence', (t) => {
    const missing = evidence(t);
    rmSync(missing.blob);
    assert.deepEqual(checks(missing.verify()), ['unresolved', 'match', 'passed', false]);
    const altered = evidence(t);
    writeFileSync(altered.blob, 'not really a pictur3');
    assert.deepEqual(checks(altered.verify()), ['mismatch', 'match', 'passed', false]);
    const grown = evidence(t);
    writeFileSync(grown.blob, 'a much longer file than the manifest declares');
    assert.equal(grown.verify().byteIntegrity, 'unresolved');
    const rewritten = evidence(t);
    writeFileSync(rewritten.manifest, '{}');
    assert.deepEqual(checks(rewritten.verify()), ['mismatch', 'unknown', 'unverified', false]);
    const gone = evidence(t);
    rmSync(gone.manifest);
    assert.deepEqual(checks(gone.verify()), ['unresolved', 'unknown', 'unverified', false]);
  });

  it('names unusable evidence without its local path', (t) => {
    const { blob, manifest, passed, verify } = evidence(t);
    const name = `blob ${path.basename(blob)}`;
    const reason = () => verify(passed).reasons[0];
    writeFileSync(blob, 'a much longer file than the manifest declares');
    assert.equal(reason(), `${name} is larger than 20 bytes`);
    chmodSync(blob, 0);
    if (process.getuid?.() !== 0) assert.equal(reason(), `Cannot read ${name}: EACCES`);
    rmSync(blob);
    assert.equal(reason(), `${name} is missing`);
    symlinkSync(manifest, blob);
    assert.equal(reason(), `${name} is reached through a symbolic link or a non-directory`);
    rmSync(manifest);
    mkdirSync(manifest);
    assert.equal(reason(), 'bundle.json is not a regular file');
    const text = '/home/someone/proof.png';
    const digest = `sha256:${createHash('sha256').update(text).digest('hex')}`;
    const store = temporaryDirectory(t);
    const folder = path.join(store, 'bundles', digest.slice(7));
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'bundle.json'), text);
    const { reasons } = farmslotEvidenceResolver({ store })(digest, target);
    assert.equal(reasons[0], 'bundle.json is not JSON');
  });

  it('reports an unknown format and an absent proof as unverified', () => {
    const proof = { format: 'org.example.report.v1', digest: `sha256:${'a'.repeat(64)}` };
    for (const report of [verifyWorkProof(proof, new Map()), verifyWorkProof(undefined, new Map())])
      assert.deepEqual(checks(report), ['unresolved', 'unknown', 'unverified', false]);
  });
});
