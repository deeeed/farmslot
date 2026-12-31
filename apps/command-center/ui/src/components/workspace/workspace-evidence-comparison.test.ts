import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  createEvidenceReviewModel,
  type EvidenceReviewComparisonMedia,
  type EvidenceReviewModel,
} from '@farmslot/adapter-sdk/evidence';
import type { RecordedEvidencePackageInput } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import { renderComparisonPreview } from './workspace-evidence-comparison.js';
import { renderComparisonRow } from './workspace-evidence-comparison-row.js';

const SOURCE = 'https://tracker.example.test/ITEM-1';

function visualPackage(): RecordedEvidencePackageInput {
  const fixture: { input: RecordedEvidencePackageInput } = JSON.parse(
    readFileSync(
      new URL(
        '../../../../../../packages/recipe-runner/test/fixtures/visual-review-package.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  return fixture.input;
}

function comparison(model: EvidenceReviewModel) {
  return {
    model,
    artifactUrl: (path: string) => path,
    openMedia() {},
    openMoment() {},
    changed() {},
  };
}

function image(name: string): EvidenceReviewComparisonMedia {
  return {
    path: name,
    artifactPath: name,
    originalPath: name,
    identity: name,
    name,
    mediaType: 'image',
    clips: [],
    timing: 'untimed',
    eligible: true,
  };
}

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

test('criteria without media are one line each, with their controls and no empty boxes', () => {
  const criteria = Array.from({ length: 5 }, (_, index) => ({
    id: `AC-${index + 1}`,
    text: `Rule ${index + 1} holds.`,
  }));
  const model = createEvidenceReviewModel({ criteria, criterionSourceUrl: SOURCE });
  const text = litText(renderComparisonPreview(comparison(model)));
  assert.equal(count(text, /data-ac-layout="?compact/g), 5);
  assert.equal(count(text, /Original Jira AC/g), 5);
  assert.equal(count(text, /<summary/g), 5, 'a clipped heading opens in place');
  assert.doesNotMatch(text, /dashed|No qualified|No AC-bound|<strong>Before|<strong>After/);
  assert.doesNotMatch(text, /comparison-fallback-media/);

  const pending = createEvidenceReviewModel({ ledger: visualPackage().claims });
  const waiting = litText(renderComparisonPreview(comparison(pending)));
  assert.match(waiting, /data-ac-layout="?compact/);
  assert.match(waiting, /Looks right/);
});

test('a proof card holds the clip and the still, and never a Before slot', () => {
  const model = createEvidenceReviewModel({ package: visualPackage() });
  const text = litText(renderComparisonPreview(comparison(model)));
  assert.equal(count(text, /data-ac-layout="?proof/g), model.claims.length);
  assert.equal(count(text, /<img/g), model.claims.length);
  assert.equal(count(text, /data-testid="evidence-inline-clip"/g), model.claims.length);
  assert.doesNotMatch(text, /dashed|No qualified|data-comparison-side|data-selected-proof-file/);
});

test('one side renders alone, two render as a pair', () => {
  const model = createEvidenceReviewModel({ criteria: [{ id: 'AC-1', text: 'It fits.' }] });
  const empty = model.comparisonView.rows[0]!;
  const [before, after] = [image('before.png'), image('after.png')];
  const row = (sides: Partial<typeof empty>) =>
    litText(renderComparisonRow(comparison(model), { ...empty, ...sides }, undefined));

  const single = row({ after: [after], selectedAfter: after });
  assert.match(single, /data-comparison-side="?after/);
  assert.doesNotMatch(single, /data-comparison-side="?before|dashed|No qualified/);

  const pair = row({
    before: [before],
    after: [after],
    selectedBefore: before,
    selectedAfter: after,
  });
  assert.match(pair, /data-ac-layout="?pair/);
  assert.ok(pair.indexOf('before.png') < pair.indexOf('after.png'));
  assert.equal(count(pair, /<img/g), 2);

  assert.match(row({ before: [before], selectedBefore: before }), /No qualified After capture/);
});

test('unlinked media shows as thumbnails, with the rest behind the Unassigned filter', () => {
  const artifacts = Array.from({ length: 11 }, (_, index) => ({
    path: `artifacts/shot-${index}.png`,
    purpose: 'screenshot',
  }));
  const model = createEvidenceReviewModel({
    criteria: [{ id: 'AC-1', text: 'It fits.' }],
    artifacts,
  });
  const text = litText(renderComparisonPreview(comparison(model)));
  assert.match(text, /data-testid="comparison-fallback-media"/);
  assert.equal(count(text, /data-fallback-media=/g), 8);
  assert.match(text, /\+3\s+more/);

  const bound = createEvidenceReviewModel({ package: visualPackage() });
  assert.ok(bound.unassigned.length > 0);
  assert.doesNotMatch(litText(renderComparisonPreview(comparison(bound))), /fallback-media/);
});

test('stills say which step they show, and an agent copy of a listed still is left out', () => {
  const shot = 'artifacts/005-fail-see-the-total.png';
  const model = createEvidenceReviewModel({
    criteria: [{ id: 'AC-1', text: 'It fits.' }],
    artifacts: [shot, 'artifacts/agent-previews/005-fail-see-the-total.webp'].map((path) => ({
      path,
      purpose: 'screenshot',
    })),
  });
  const loose = litText(renderComparisonPreview(comparison(model)));
  assert.equal(count(loose, /data-fallback-media=/g), 1);
  assert.match(loose, /See the total<.*✗ Step 5/s);

  const after = image(shot);
  const row = { ...model.comparisonView.rows[0]!, after: [after], selectedAfter: after };
  const bound = litText(renderComparisonRow(comparison(model), row, undefined));
  assert.match(bound, /See the total<.*✗ Step 5/s);
});
