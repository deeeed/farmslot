import assert from 'node:assert/strict';
import test from 'node:test';

import {
  countEvidenceCases,
  type EvidenceCase,
  type EvidencePublication,
  type EvidenceReviewBundle,
  type EvidenceVerdict,
  reduceEvidenceVerdict,
  renderEvidencePrSummary,
} from '../src/index.js';

const evidenceCase = (id: string, verdict: EvidenceVerdict): EvidenceCase => ({
  id,
  label: id,
  verdict,
  expectations: [],
  stills: [],
});
const criterion = (id: string, text: string, ...verdicts: EvidenceVerdict[]) => {
  const cases = verdicts.map((verdict, index) => evidenceCase(`${id}-${index}`, verdict));
  return {
    id,
    text,
    registration: 'registered' as const,
    verdict: reduceEvidenceVerdict(cases),
    cases,
    counts: countEvidenceCases(cases),
  };
};
const bundle = (...criteria: EvidenceReviewBundle['criteria']): EvidenceReviewBundle => ({
  schema: 'farmslot-evidence-review-bundle-v1',
  task: { initialAsk: 'Add notes.' },
  repo: { name: 'pebble-labs/pebblenote', baseSha: '1'.repeat(40), headSha: '2'.repeat(40) },
  run: { id: 'run-1', recipe: 'Notes', endedAt: '2026-12-18T16:42:00.000Z', producer: 'test' },
  criteria,
  story: [],
  policy: { mode: 'stills', tier: 'org' },
  redaction: { scrubber: 'test', version: 1 },
});
const publication: EvidencePublication = {
  sink: 's3',
  bundleId: `sha256:${'a'.repeat(64)}`,
  reviewUrl: 'https://evidence.example/pr/bundles/aaaa/index.html',
  bundleUrl: 'https://evidence.example/pr/bundles/aaaa/bundle.json',
};

test('one row per criterion with its case counts, then one link', () => {
  assert.equal(
    renderEvidencePrSummary(
      bundle(
        criterion('AC-1', 'New note adds a note.', 'proven', 'proven'),
        criterion('AC-2', 'Clear turns on.', 'proven', 'failed', 'missing'),
        criterion('AC-3', 'Share is read-only.', 'scope-review'),
      ),
      publication,
    ),
    [
      '## Evidence review',
      '',
      '**1 proven, 1 failed, 1 scope review** at `222222222222`',
      '',
      '| AC | Criterion | Verdict | Cases |',
      '| --- | --- | --- | --- |',
      '| AC-1 | New note adds a note. | ✅ proven | 2 proven |',
      '| AC-2 | Clear turns on. | ❌ failed | 1 proven, 1 failed, 1 missing |',
      '| AC-3 | Share is read-only. | ⚠️ scope review | 1 scope review |',
      '',
      '[Open Evidence Review](https://evidence.example/pr/bundles/aaaa/index.html)',
    ].join('\n'),
  );
});

test('a bundle without criteria has no empty table', () => {
  assert.equal(
    renderEvidencePrSummary(bundle()),
    '## Evidence review\n\n**no criteria** at `222222222222`',
  );
});

test('a failed run is named even when every criterion is proven', () => {
  const proven = bundle(criterion('AC-1', 'x', 'proven'));
  assert.match(
    renderEvidencePrSummary(proven, publication, false),
    /^\*\*1 proven\*\* at `2{12}`\n\n❌ The recipe run failed\.\n\n\| AC \|/mu,
  );
  assert.doesNotMatch(renderEvidencePrSummary(proven, publication), /run failed/u);
});

test('criterion text stays one cell of plain words', () => {
  const [row] = renderEvidencePrSummary(
    bundle(
      criterion(
        'AC-1',
        'a | b\n| x | <img src=x> [l](https://evil.example) `c` @octocat fixes #12 & www.evil.example _www.evil.example',
        'proven',
      ),
    ),
  )
    .split('\n')
    .slice(-1);
  assert.equal(
    row,
    '| AC-1 | a \\| b \\| x \\| &lt;img src=x&gt; \\[l\\](https\u200b://evil.example) \\`c\\` @\u200boctocat fixes #\u200b12 &amp; www\u200b.evil.example \\_www\u200b.evil.example | ✅ proven | 1 proven |',
  );
  const long = renderEvidencePrSummary(bundle(criterion('AC-1', '😀'.repeat(400), 'proven')));
  assert.match(long, /\| (?:😀){159}… \|/u);
  const id = `AC-${'9'.repeat(190)}`;
  assert.ok(
    renderEvidencePrSummary(bundle(criterion(id, 'x', 'proven'))).includes(`| ${id} |`),
    'An id is never cut, or two could look the same',
  );
});

test('only a link a reviewer outside the farm can open is posted', () => {
  const { bundleUrl: _none, ...drop } = publication;
  for (const unusable of [
    undefined,
    drop,
    { ...publication, reviewUrl: 'file:///srv/evidence/bundles/aaaa/index.html' },
    { ...publication, reviewUrl: 'http://127.0.0.1:9000/evidence/index.html' },
    { ...publication, reviewUrl: 'http://evidence.example/review/index.html' },
    { ...publication, reviewUrl: 'https://studio.tail1234.ts.net/index.html' },
  ])
    assert.doesNotMatch(
      renderEvidencePrSummary(bundle(criterion('AC-1', 'x', 'proven')), unusable),
      /Open Evidence Review|:\/\//u,
    );
  assert.match(
    renderEvidencePrSummary(bundle(), { ...publication, reviewUrl: 'https://e.example/a(b)' }),
    /\(https:\/\/e\.example\/a%28b%29\)$/u,
  );
});
