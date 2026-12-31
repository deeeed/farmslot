import assert from 'node:assert/strict';
import test from 'node:test';

import { litText } from '../../testing/lit-text.js';
import { dedupeWorkspaceEvidenceArtifacts } from '../workspace/workspace-evidence-preview.js';

import { artifactLightboxItem } from './artifact-lightbox-model.js';
import { renderReviewerStill } from './evidence-reviewer-stills.js';
import {
  lightboxScreenshotCaption,
  lightboxShownIndices,
  renderLightboxFilmstrip,
} from './media-lightbox-filmstrip.js';
import type { LightboxItem } from './media-lightbox-types.js';
import { captionStatusText, renderScreenshotBar } from './screenshot-caption.js';

const item = (path: string, more: Partial<LightboxItem> = {}): LightboxItem => ({
  url: `/${path}`,
  path,
  purpose: 'screenshot',
  ...more,
});

test('recorded facts title a screenshot; a generated name is the fallback; other names have none', () => {
  const recorded = { title: 'See the total', ok: false, stepIndex: 5, stepTotal: 12, nodeId: 'ac' };
  const captions = { screenshotCaption: () => recorded };
  const bar = litText(renderScreenshotBar(lightboxScreenshotCaption(item('mine.png'), captions)));
  assert.match(bar, /Fail.*See the total.*Step 5\/12 · ac/s);
  const named = lightboxScreenshotCaption(item('005-pass-see-the-total.png'));
  assert.ok(named);
  assert.equal(named.title, 'See the total');
  assert.equal(captionStatusText(named), '✓ Step 5');
  assert.equal(lightboxScreenshotCaption(item('mine.png')), null);
  assert.equal(litText(renderScreenshotBar(null)), '');
  assert.equal(
    lightboxScreenshotCaption(item('005-pass-run.mp4', { purpose: 'video' })),
    null,
    'a video has its own step player',
  );
});

test('the strip hides an agent copy of a listed screenshot unless it is the open file', () => {
  const items = ['s/a.png', 's/agent-previews/a.webp', 's/agent-previews/alone.webp'].map((path) =>
    item(path),
  );
  assert.deepEqual(lightboxShownIndices(items, 0), [0, 2]);
  assert.deepEqual(lightboxShownIndices(items, 1), [0, 1, 2]);
  assert.deepEqual(
    dedupeWorkspaceEvidenceArtifacts(items).map(({ path }) => path),
    ['s/a.png', 's/agent-previews/alone.webp'],
  );
});

test('the viewer keeps an agent copy whose screenshot is lost or belongs to another run', () => {
  const copy = item('s/agent-previews/a.webp', { runId: 'b' });
  const strip = (original: LightboxItem) =>
    lightboxShownIndices([original, copy, item('s/z.png')], 2);
  assert.deepEqual(strip(item('s/a.png', { runId: 'b' })), [0, 2]);
  assert.deepEqual(strip(item('s/a.png', { runId: 'b', missing: true })), [0, 1, 2]);
  assert.deepEqual(strip(item('s/a.png', { runId: 'a' })), [0, 1, 2]);
  const pruned = { path: 's/a.png', purpose: 'screenshot', availability: 'pruned' as const };
  assert.equal(artifactLightboxItem(pruned, ({ path }) => path).missing, true);
});

test('an agent copy stays listed when the run no longer has its screenshot', () => {
  const lost = { path: 's/a.png', purpose: 'screenshot', availability: 'pruned' as const };
  const copy = { path: 's/agent-previews/a.webp', purpose: 'screenshot' };
  assert.deepEqual(dedupeWorkspaceEvidenceArtifacts([lost, copy]), [lost, copy]);
});

test('thumbnails are numbered by their place in the strip, and a criterion still shows its step', () => {
  const recorded = { title: 'See the total', ok: true, stepIndex: 5, stepTotal: 12, nodeId: 'ac' };
  const captions = { screenshotCaption: () => recorded };
  const items = ['s/a.png', 's/agent-previews/a.webp', 's/b.png'].map((path) => item(path));
  const strip = litText(
    renderLightboxFilmstrip(items, lightboxShownIndices(items, 0), 0, captions, () => {}),
  );
  assert.match(strip, /film-idx">1<.*film-idx">2</s);
  assert.doesNotMatch(strip, /film-idx">3</);
  const still = litText(renderReviewerStill(item('mine.png'), captions, false, () => {}));
  assert.match(still, /still-title">See the total<.*Step 5\/12 · ac/s);
});
