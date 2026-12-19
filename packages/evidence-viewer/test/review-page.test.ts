import assert from 'node:assert/strict';
import test from 'node:test';

import { evidenceBundleBlobs } from '@farmslot/protocol';

import { evidencePageBlobUrl, renderEvidenceReviewPage } from '../src/index.js';

import { reviewBundle } from './fixture.js';

const render = () => renderEvidenceReviewPage(reviewBundle(), { blobUrl: evidencePageBlobUrl });

test('hostile text stays text: the page has no script, form, handler or outside address', () => {
  const page = render();
  assert.doesNotMatch(page, /<(?:script|form|iframe|object|embed|base|a)\b/iu);
  // Every tag the page opens, without its quoted values: no attribute is an event handler.
  for (const tag of page.match(/<[a-z][^>]*>/giu) ?? [])
    assert.doesNotMatch(tag.replace(/"[^"]*"/gu, ''), /\son\w+=/iu);
  const links = [...page.matchAll(/\s(?:src|href|poster)="([^"]*)"/gu)].map((match) => match[1]!);
  assert.ok(links.length > 5);
  for (const link of links)
    assert.match(link, /^(?:data:,|\.\.\/\.\.\/blobs\/sha256\/[0-9a-f]{64})$/u);
  for (const ref of evidenceBundleBlobs(reviewBundle())) assert.ok(page.includes(ref.sha256));
});

test('the page shows the verdict its cases support and refuses one they do not', () => {
  const page = render();
  assert.match(page, /FAILED<\/span><span class="note">1 proven, 1 failed<\/span>/u);
  assert.match(page, /clip 0:04\.50 to 0:08\.25/u);
  const overstated = reviewBundle();
  overstated.criteria[0]!.verdict = 'proven';
  assert.throws(() => renderEvidenceReviewPage(overstated, { blobUrl: evidencePageBlobUrl }), {
    code: 'EVIDENCE_BUNDLE_INVALID',
  });
});
