import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GATEWAY_OWNED_DIFF_ARTIFACTS,
  INTERNAL_ARTIFACT_COPY_EXCLUDES,
  isGatewayOwnedArtifactMirrorEntry,
  isGatewayOwnedArtifactPath,
  REVIEW_GATE_ARTIFACT_COPY_EXCLUDES,
  WORKER_ARTIFACT_COPY_EXCLUDES,
} from '../core/artifact-copy-policy.js';

test('gateway-owned artifact predicates cover package and review artifacts consistently', () => {
  for (const name of GATEWAY_OWNED_DIFF_ARTIFACTS) {
    assert.equal(isGatewayOwnedArtifactMirrorEntry(name), true);
    assert.equal(isGatewayOwnedArtifactPath(`artifacts/${name}`), true);
    assert.equal(isGatewayOwnedArtifactPath(`artifacts/attempt-3/${name}`), false);
    assert.equal((WORKER_ARTIFACT_COPY_EXCLUDES as readonly string[]).includes(name), true);
    assert.equal((REVIEW_GATE_ARTIFACT_COPY_EXCLUDES as readonly string[]).includes(name), true);
  }
  assert.equal(isGatewayOwnedArtifactMirrorEntry('pr-package.json'), true);
  assert.equal(isGatewayOwnedArtifactMirrorEntry('review-loop-1'), true);
  assert.equal(isGatewayOwnedArtifactMirrorEntry('review-2'), true);
  assert.equal(isGatewayOwnedArtifactMirrorEntry('publication-gate-ready.md'), true);
  assert.equal(isGatewayOwnedArtifactMirrorEntry('session-metrics.json'), true);
  assert.equal(isGatewayOwnedArtifactMirrorEntry('worker-report.md'), false);
  assert.equal(isGatewayOwnedArtifactPath('artifacts/pr-package.json'), true);
  assert.equal(isGatewayOwnedArtifactPath('artifacts/session-metrics.json'), true);
  assert.equal(isGatewayOwnedArtifactPath('artifacts/review-loop-1/review.diff'), true);
  assert.equal(isGatewayOwnedArtifactPath('artifacts/review-2/review-loop-1/review.diff'), true);
  assert.equal(isGatewayOwnedArtifactPath('artifacts/screenshots/after.png'), false);
  // Only the numbered review directories are the gateway's.
  assert.equal(isGatewayOwnedArtifactMirrorEntry('review-fix-20261009'), false);
  assert.equal(isGatewayOwnedArtifactMirrorEntry('review-loop-'), false);
  assert.equal(
    isGatewayOwnedArtifactPath('artifacts/review-fix-20261009/after-flag-off/trace.json'),
    false,
  );
});
test('review artifact copy keeps generated screenshots while publication copy excludes raw spools', () => {
  assert.equal((WORKER_ARTIFACT_COPY_EXCLUDES as readonly string[]).includes('screenshots'), true);
  assert.equal(
    (REVIEW_GATE_ARTIFACT_COPY_EXCLUDES as readonly string[]).includes('screenshots'),
    false,
  );
});

test('artifact copy policies reject internal runtime directories', () => {
  for (const name of INTERNAL_ARTIFACT_COPY_EXCLUDES) {
    assert.equal((WORKER_ARTIFACT_COPY_EXCLUDES as readonly string[]).includes(name), true);
    assert.equal((REVIEW_GATE_ARTIFACT_COPY_EXCLUDES as readonly string[]).includes(name), true);
  }
});

test('artifact copy policies exclude ad-hoc recipe-runner calls directories', () => {
  assert.equal((WORKER_ARTIFACT_COPY_EXCLUDES as readonly string[]).includes('calls'), true);
  assert.equal((REVIEW_GATE_ARTIFACT_COPY_EXCLUDES as readonly string[]).includes('calls'), true);
});
