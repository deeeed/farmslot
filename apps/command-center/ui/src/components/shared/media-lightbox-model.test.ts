import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { createEvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import type { ArtifactRef } from '@farmslot/protocol';

import {
  isImageLightboxItem,
  isVideoLightboxItem,
  lightboxReportArtifactResolver,
  mediaLightboxFileType,
  mediaLightboxFileTypeBadge,
  toggleBlinkCompareLayout,
  toggleBlinkCompareSide,
  verifyExpectedDiffBytes,
} from './media-lightbox-model.js';
import type { LightboxItem } from './media-lightbox-types.js';

test('a report-only gallery resolves videos from its retained inventory into the authenticated player', () => {
  const files: ArtifactRef[] = [
    { path: 'artifacts/report.html', purpose: 'report' },
    { path: 'artifacts/case-4-run/videos/recipe-run.mp4', purpose: 'video' },
  ];
  const model = createEvidenceReviewModel({
    context: 'run-detail',
    artifacts: files,
    report: { reportPath: files[0].path, manifestDigest: 'a'.repeat(64), artifactManifest: files },
  });
  const document: LightboxItem = {
    ...files[0],
    url: '/api/run-artifact?runId=run-1&path=artifacts%2Freport.html',
    evidenceModel: model,
    resolveArtifactUrl: (path) => {
      assert.equal(path, files[1].path);
      return '/api/run-artifact?runId=run-1&recipeRunId=recording-1&token=test-secret';
    },
  };
  const resolve = lightboxReportArtifactResolver(document, [document], 'https://cc.example/');
  const target = resolve('case-4-run/videos/recipe-run.mp4');
  assert.ok(target);
  assert.equal(
    target.viewUrl,
    'https://cc.example/#run/run-1?recipeRun=recording-1&artifactRun=run-1&artifact=artifacts%2Fcase-4-run%2Fvideos%2Frecipe-run.mp4',
  );
  assert.doesNotMatch(target.viewUrl, /test-secret|token=/);
  const shared = lightboxReportArtifactResolver(
    document,
    [document],
    'https://cc.example/#runs?panels=sidebar&sidebarWidth=320',
  )('case-4-run/videos/recipe-run.mp4');
  assert.ok(shared);
  const selection = new URLSearchParams(new URL(shared.viewUrl).hash.split('?')[1]);
  assert.equal(selection.get('panels'), 'sidebar');
  assert.equal(selection.get('sidebarWidth'), '320');
  assert.doesNotMatch(shared.viewUrl, /test-secret|token=/);
  assert.equal(resolve('../private.mp4'), null);
  assert.equal(resolve('unknown/video.mp4'), null);

  // A family gallery can hold the same path from another run; the report keeps its own source.
  const other: LightboxItem = {
    ...files[1],
    url: '/api/run-artifact?runId=other-run',
    viewUrl: '#run/other-run',
  };
  assert.deepEqual(
    lightboxReportArtifactResolver(
      document,
      [document, other],
      'https://cc.example/',
    )('case-4-run/videos/recipe-run.mp4'),
    target,
  );
});

test('lightboxReportArtifactResolver preserves snapshotDecision and snapshotBundle pins', () => {
  const files: ArtifactRef[] = [
    { path: 'artifacts/report.html', purpose: 'report' },
    { path: 'artifacts/case-4-run/videos/recipe-run.mp4', purpose: 'video' },
  ];
  const digest = 'b'.repeat(64);
  const model = createEvidenceReviewModel({
    context: 'run-detail',
    artifacts: files,
    report: { reportPath: files[0].path, manifestDigest: 'a'.repeat(64), artifactManifest: files },
  });
  const document: LightboxItem = {
    ...files[0],
    url: `/api/run-artifact?runId=run-1&path=artifacts%2Freport.html&decisionId=dec-1&bundleDigest=${digest}`,
    evidenceModel: model,
    resolveArtifactUrl: () =>
      `/api/run-artifact?runId=run-1&recipeRunId=current-artifacts&decisionId=dec-1&bundleDigest=${digest}`,
  };
  const target = lightboxReportArtifactResolver(
    document,
    [document],
    'https://cc.example/',
  )('case-4-run/videos/recipe-run.mp4');
  assert.ok(target);
  const selection = new URLSearchParams(new URL(target.viewUrl).hash.split('?')[1]);
  assert.equal(selection.get('recipeRun'), 'current-artifacts');
  assert.equal(selection.get('snapshotDecision'), 'dec-1');
  assert.equal(selection.get('snapshotBundle'), digest);
  assert.equal(selection.get('artifactRun'), 'run-1');
  assert.equal(selection.get('artifact'), 'artifacts/case-4-run/videos/recipe-run.mp4');
});

test('media lightbox file type detection keeps purpose and extension behavior', () => {
  assert.equal(mediaLightboxFileType({ path: 'shots/home.png', purpose: 'artifact' }), 'image');
  assert.equal(mediaLightboxFileType({ path: 'trace.bin', purpose: 'screenshot' }), 'image');
  assert.equal(mediaLightboxFileType({ path: 'clips/demo.webm', purpose: 'artifact' }), 'video');
  assert.equal(mediaLightboxFileType({ path: 'trace.bin', purpose: 'video-before' }), 'video');
  assert.equal(mediaLightboxFileType({ path: 'notes.md', purpose: 'artifact' }), 'markdown');
  assert.equal(mediaLightboxFileType({ path: 'report.html', purpose: 'report' }), 'html');
  assert.equal(mediaLightboxFileType({ path: 'standalone.HTM', purpose: 'artifact' }), 'html');
  assert.equal(mediaLightboxFileType({ path: 'payload.json', purpose: 'artifact' }), 'json');
  assert.equal(mediaLightboxFileType({ path: 'diff.txt', purpose: 'artifact' }), 'diff');
  assert.equal(mediaLightboxFileType({ path: 'log.txt', purpose: 'stdout-diff' }), 'diff');
  assert.equal(mediaLightboxFileType({ path: 'archive.zip', purpose: 'artifact' }), 'file');
});

test('media lightbox type badges match existing UI labels', () => {
  assert.equal(mediaLightboxFileTypeBadge('image'), 'IMAGE');
  assert.equal(mediaLightboxFileTypeBadge('video'), 'VIDEO');
  assert.equal(mediaLightboxFileTypeBadge('markdown'), 'MD');
  assert.equal(mediaLightboxFileTypeBadge('html'), 'HTML');
  assert.equal(mediaLightboxFileTypeBadge('json'), 'JSON');
  assert.equal(mediaLightboxFileTypeBadge('diff'), 'DIFF');
  assert.equal(mediaLightboxFileTypeBadge('file'), 'FILE');
});

test('media lightbox media predicates mirror file type shortcuts', () => {
  assert.equal(isImageLightboxItem({ path: 'image.gif', purpose: 'artifact' }), true);
  assert.equal(isImageLightboxItem({ path: 'stills/recorded-3.webp', purpose: 'artifact' }), true);
  assert.equal(isVideoLightboxItem({ path: 'movie.mov', purpose: 'artifact' }), true);
  assert.equal(isImageLightboxItem({ path: 'notes.md', purpose: 'artifact' }), false);
  assert.equal(isVideoLightboxItem({ path: 'notes.md', purpose: 'artifact' }), false);
});

test('verifyExpectedDiffBytes verifies saved gate diffs and fails closed on mismatch', () => {
  const diffText = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n';
  const bytes = new TextEncoder().encode(diffText);
  const sha = createHash('sha256').update(bytes).digest('hex');

  assert.equal(verifyExpectedDiffBytes(bytes, sha), diffText);
  assert.throws(
    () => verifyExpectedDiffBytes(new TextEncoder().encode('tampered diff'), sha),
    /doesn't match its saved package/i,
  );
});

test('blink compare helpers switch between slider/blink layouts and flip before/after sides', () => {
  assert.equal(toggleBlinkCompareLayout('slider'), 'blink');
  assert.equal(toggleBlinkCompareLayout('side-by-side'), 'blink');
  assert.equal(toggleBlinkCompareLayout('blink'), 'slider');
  assert.equal(toggleBlinkCompareSide('before'), 'after');
  assert.equal(toggleBlinkCompareSide('after'), 'before');
});
