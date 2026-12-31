import assert from 'node:assert/strict';
import test from 'node:test';

import { litText } from '../../testing/lit-text.js';
import { dedupeWorkspaceEvidenceArtifacts } from '../workspace/workspace-evidence-preview.js';

import { lightboxScreenshotCaption, lightboxShownIndices } from './media-lightbox-filmstrip.js';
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
  const bar = litText(
    renderScreenshotBar(lightboxScreenshotCaption(item('mine.png', { screenshot: recorded }))),
  );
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
