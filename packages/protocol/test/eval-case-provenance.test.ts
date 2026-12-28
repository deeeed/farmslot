import assert from 'node:assert/strict';
import test from 'node:test';

import {
  evalCaseProvenanceProblem,
  type EvalCaseProvenanceView,
  evalCaseProvenanceView,
  type EvalDatasetCase,
  evalDatasetLaunchCase,
  evalExperimentCreateParams,
  evalSourceProvenance,
  externalHttpUrl,
  withEvalCaseProvenance,
} from '../src/index.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const metadata = {
  prUrl: 'https://github.com/acme/shop/pull/7',
  jiraKey: 'SHOP-42',
  jiraUrl: 'https://jira.example.com/browse/SHOP-42',
  baseSha: A,
  mergeCommitSha: B,
  mergedAt: '2026-03-04T05:06:07Z',
  domain: 'checkout',
  split: 'holdout',
  cohort: 'wave-3',
};
const stored: EvalDatasetCase = {
  version: 1,
  kind: 'eval-case',
  caseId: 'cart-totals',
  project: 'shop',
  taskProfile: 'fix-bug',
  objectiveHash: 'digest',
  problemStatement: 'Totals are wrong',
  source: { kind: 'merged-pr', repo: 'acme/shop', prNumber: 7 },
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
  candidateStrategies: [],
};
const links = (view: EvalCaseProvenanceView) =>
  view.links.map(({ id, value, url }) => [id, value, url]);

test('only plain http and https addresses are links', () => {
  for (const url of ['https://github.com/a/b/pull/1', 'HTTP://jira.local:8080/browse/A-1?x=1#c'])
    assert.equal(externalHttpUrl(` ${url} `), url);
  for (const url of [
    'javascript:alert(1)',
    ' JaVaScRiPt:alert(1)//https://github.com',
    'java\nscript:alert(1)',
    'data:text/html,<script>1</script>',
    'vbscript:x',
    'file:///etc/passwd',
    'ftp://example.com/a',
    '//example.com/a',
    'https://',
    'https://github.com@evil.example/a',
    'https:\\\\evil.example',
    'https://example.com/a b',
    '',
    null,
    7,
  ])
    assert.equal(externalHttpUrl(url), null, String(url));
});

test('every provenance key is checked, and other metadata is left alone', () => {
  assert.equal(evalCaseProvenanceProblem(undefined), null);
  assert.equal(evalCaseProvenanceProblem(metadata), null);
  assert.equal(evalCaseProvenanceProblem({ jiraUrl: null, note: 'javascript:' }), null);
  for (const [key, value] of [
    ['prUrl', 'javascript:alert(1)'],
    ['jiraUrl', 'data:text/html,x'],
    ['jiraKey', 'not a key'],
    ['baseSha', 'abc1234'],
    ['mergeCommitSha', 12],
    ['mergedAt', 'yesterday'],
  ] as const)
    assert.match(evalCaseProvenanceProblem({ [key]: value }) ?? '', new RegExp(`metadata.${key}`));
});

test('metadata wins over the source, and the source over the reference package', () => {
  const view = evalCaseProvenanceView({ ...stored, metadata });
  assert.deepEqual(links(view), [
    ['pr', 'acme/shop#7', metadata.prUrl],
    ['jira', 'SHOP-42', metadata.jiraUrl],
    ['base', 'aaaaaaaa', `https://github.com/acme/shop/commit/${A}`],
    ['merge', 'bbbbbbbb', `https://github.com/acme/shop/commit/${B}`],
  ]);
  assert.deepEqual(
    view.badges.map(({ id, value }) => [id, value]),
    [
      ['domain', 'checkout'],
      ['split', 'holdout'],
      ['cohort', 'wave-3'],
      ['merged', '2026-03-04'],
    ],
  );
  const reference = {
    baseSha: C,
    mergeCommitSha: C,
    headRef: 'fix/cart',
    diff: { files: 2, additions: 5, deletions: 1 },
  };
  const source = { ...stored.source, baseSha: A } as EvalDatasetCase['source'];
  const packaged = evalCaseProvenanceView({ source }, reference);
  assert.deepEqual(links(packaged), [
    ['pr', 'acme/shop#7', 'https://github.com/acme/shop/pull/7'],
    ['base', 'aaaaaaaa', `https://github.com/acme/shop/commit/${A}`],
    ['merge', 'cccccccc', `https://github.com/acme/shop/commit/${C}`],
  ]);
  assert.deepEqual(
    packaged.badges.map(({ value }) => value),
    ['fix/cart', '+5 −1 in 2 files'],
  );
});

test('a stored value that is not safe is never a link', () => {
  const view = evalCaseProvenanceView(
    {
      source: { kind: 'git-ref', ref: 'main', repository: 'https://evil.example/x' },
      metadata: {
        prUrl: 'javascript:alert(1)',
        jiraKey: 'SHOP-1',
        jiraUrl: 'javascript:alert(2)',
        baseSha: A,
        mergeCommitSha: '"><img>',
      },
    },
    { url: 'javascript:alert(3)' },
  );
  assert.deepEqual(links(view), [
    ['jira', 'SHOP-1', null],
    ['base', 'aaaaaaaa', null],
  ]);
});

test('an import records what its source and ticket name, and drops what is malformed', () => {
  assert.deepEqual(
    evalSourceProvenance(
      {
        kind: 'merged-pr',
        repo: 'acme/shop',
        prNumber: 7,
        url: 'javascript:alert(1)',
        baseSha: A,
        mergeCommitSha: 'short',
        mergedAt: '2026-03-04T05:06:07Z',
      },
      { jiraKey: 'SHOP-42', jiraUrl: null },
    ),
    { prUrl: metadata.prUrl, jiraKey: 'SHOP-42', baseSha: A, mergedAt: '2026-03-04T05:06:07Z' },
  );
  assert.deepEqual(evalSourceProvenance({ kind: 'prior-run', runId: 'r' }), {});
});

test('an edit replaces or removes its own keys and keeps the others', () => {
  assert.deepEqual(
    withEvalCaseProvenance({ split: 'dev', jiraKey: 'SHOP-1' }, { jiraKey: ' ', prUrl: ' x ' }),
    { split: 'dev', prUrl: 'x' },
  );
});

test('a launch request is the same with and without provenance', () => {
  const plain = evalDatasetLaunchCase(stored);
  const marked = evalDatasetLaunchCase({ ...stored, metadata });
  assert.ok(plain && marked);
  assert.deepEqual(marked, plain);
  assert.deepEqual(
    evalExperimentCreateParams(marked, 'suite'),
    evalExperimentCreateParams(plain, 'suite'),
  );
});
