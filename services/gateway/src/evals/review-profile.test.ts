import assert from 'node:assert/strict';
import test from 'node:test';

import type { EvalExperimentCreateParams, EvalTrialStartParams } from '@farmslot/protocol';

import type { GitHubService, RestServiceOpts } from '../integrations/github-client.js';
import { resolveReviewTemplate } from '../methods/eval/review-template.js';

import { parseEvalReviewOutput } from './review-output.js';
import {
  assertReviewCaseRange,
  resolveReviewInput,
  reviewCaseSource,
  reviewCommitMarkers,
  reviewDiffProvenance,
  reviewTrialParams,
} from './review-profile.js';

const baseCommit = 'a'.repeat(40);
const headCommit = 'b'.repeat(40);
const [headTree, baseTree] = ['c'.repeat(40), 'e'.repeat(40)];
const patch =
  'diff --git a/src/value.ts b/src/value.ts\nindex 1111111..2222222 100644\n--- a/src/value.ts\n+++ b/src/value.ts\n@@ -1 +1 @@\n-old\n+fixed\n';
const params = (fields: Partial<EvalExperimentCreateParams> = {}): EvalExperimentCreateParams => ({
  project: 'shop',
  taskProfile: 'review',
  source: { kind: 'git-ref', ref: headCommit, repository: 'acme/shop' },
  objective: 'Review the cart change',
  baseCommit,
  headCommit,
  ...fields,
});

const notImpl = (): never => {
  throw new Error('not expected');
};
function github(input: { diff?: string; mergeBase?: string; head?: string } = {}): GitHubService {
  const { diff = patch, mergeBase = baseCommit, head = headCommit } = input;
  return {
    prView: notImpl,
    prList: notImpl,
    prListFields: notImpl,
    prChecks: notImpl,
    prCreate: notImpl,
    prEdit: notImpl,
    prComment: notImpl,
    prReady: notImpl,
    repoView: notImpl,
    graphql: notImpl,
    async rest<T>(_method: string, path: string, opts?: RestServiceOpts): Promise<T> {
      if (path.endsWith(`/git/commits/${baseCommit}`))
        return { sha: baseCommit, tree: { sha: baseTree }, parents: [] } as T;
      if (path.includes('/git/commits/'))
        return { sha: head, tree: { sha: headTree }, parents: [] } as T;
      if (opts?.headers?.Accept?.includes('vnd.github.diff')) return diff as T;
      return { merge_base_commit: { sha: mergeBase } } as T;
    },
  };
}

test('a review case needs both full commits, and no other profile takes them', () => {
  assertReviewCaseRange(params());
  for (const [fields, expected] of [
    [{ baseCommit: undefined }, /needs baseCommit/],
    [{ headCommit: undefined }, /needs headCommit/],
    [{ headCommit: 'main' }, /needs headCommit/],
    [{ headCommit: baseCommit }, /differs from its headCommit/],
    [{ taskProfile: 'dev' as const }, /only valid for review evals/],
  ] as const)
    assert.throws(() => assertReviewCaseRange(params(fields)), expected);
  assertReviewCaseRange(
    params({ taskProfile: 'dev', baseCommit: undefined, headCommit: undefined }),
  );
});

test('a pinned ref takes its commits from the range, and answers are not sources', () => {
  const pinned = { kind: 'git-ref' as const, ref: 'main', repository: 'acme/shop' };
  assert.deepEqual(reviewCaseSource(params({ source: pinned })), {
    ...pinned,
    baseSha: baseCommit,
    headSha: headCommit,
  });
  assert.throws(
    () => reviewCaseSource(params({ source: { ...pinned, headSha: 'd'.repeat(40) } })),
    /differ from its baseCommit and headCommit/,
  );
  assert.throws(
    () => reviewCaseSource(params({ source: { kind: 'prior-run', runId: 'run-1' } })),
    /merged PR or a pinned git ref/,
  );
});

test('admission freezes the verified range as neutral commits', async () => {
  const source = { kind: 'git-ref' as const, ref: headCommit, repository: 'acme/shop' };
  const { reviewInput, diffText, repository } = await resolveReviewInput(
    params(),
    source,
    github(),
  );
  const { scrubbedHeadSha, scrubbedBaseSha, treeSha, baseTreeSha } = reviewInput.source;
  assert.equal(diffText, patch);
  assert.deepEqual([treeSha, baseTreeSha], [headTree, baseTree]);
  assert.match(`${scrubbedBaseSha} ${scrubbedHeadSha}`, /^[a-f0-9]{40} [a-f0-9]{40}$/);
  assert.notEqual(scrubbedHeadSha, headCommit);
  const markers = reviewCommitMarkers(reviewInput);
  for (const sha of [baseCommit, headCommit])
    for (const marker of [sha, sha.slice(0, 7)])
      assert.ok(markers.includes(marker), `${marker} is kept from the reviewer`);
  const { files, additions, deletions } = reviewDiffProvenance(reviewInput, diffText, repository);
  assert.deepEqual([files, additions, deletions], [1, 1, 1]);

  const refusals: Array<[GitHubService, RegExp]> = [
    [github({ mergeBase: 'd'.repeat(40) }), /is not an ancestor/],
    [github({ head: 'd'.repeat(40) }), /could not be verified in acme\/shop/],
    [github({ diff: '' }), /change between the commits is empty/],
  ];
  for (const [request, expected] of refusals)
    await assert.rejects(resolveReviewInput(params(), source, request), expected);
  await assert.rejects(
    resolveReviewInput(params({ objective: ' ' }), source, github()),
    /explicit problem text/,
  );
  await assert.rejects(
    resolveReviewInput(params(), { kind: 'git-ref', ref: 'main' }, github()),
    /repository of its commits/,
  );
});

test('a review trial runs without recipes, fix rounds or another change', () => {
  const start: EvalTrialStartParams = {
    project: 'shop',
    experimentManifestPath: '/m.json',
    axes: {},
  };
  assert.deepEqual(reviewTrialParams(start, 'review').recipeLibraries, []);
  assert.equal(reviewTrialParams(start, 'dev'), start);
  for (const [fields, expected] of [
    [{ recipeLibraries: ['core'] }, /recipeLibraries must be omitted/],
    [{ isolation: 'exposed' as const }, /always run in the blind capsule/],
    [{ reviewMaxRetries: 1 }, /needs a dev or fix-bug trial/],
    [{ source: { kind: 'git-ref' as const, ref: 'x' } }, /cannot override the change/],
  ] as const)
    assert.throws(
      () => reviewTrialParams({ ...start, ...fields } as EvalTrialStartParams, 'review'),
      expected,
    );
});

test('an answer counts only with a report and comments inside the checkout', () => {
  const comment = { path: 'src/value.ts', line: 1, severity: 'major', body: 'Wrong value' };
  const text = (value: object) => JSON.stringify({ comments: [{ ...comment, ...value }] });
  assert.deepEqual(parseEvalReviewOutput('# Review', text({})).comments, [comment]);
  assert.deepEqual(parseEvalReviewOutput('# Review', '{"comments":[]}').comments, []);
  for (const [report, comments, expected] of [
    [' ', text({}), /left no artifacts\/review-report\.md/],
    ['# Review', undefined, /left no artifacts\/line-comments\.json/],
    ['# Review', '{', /line-comments\.json is invalid/],
    ['# Review', '[]', /need a comments array/],
    ['# Review', text({ path: '../secret' }), /source-relative path/],
    ['# Review', text({ path: '/etc/hosts' }), /source-relative path/],
    ['# Review', text({ line: 0 }), /source-relative path/],
  ] as const)
    assert.throws(() => parseEvalReviewOutput(report, comments), expected);
});

test('a prompt that no trial would run is refused; the checklist is what an arm compares', async () => {
  const resolve = (prompt: { name?: string; hash?: string; path?: string }) =>
    resolveReviewTemplate('shop', { prompt }, undefined, {});
  assert.equal((await resolve({ name: 'review' })).entry.flow, 'dev');
  for (const prompt of [{ name: 'strict' }, { name: 'review', hash: 'abc' }, { path: 'a.md' }])
    await assert.rejects(resolve(prompt), /Compare prompts as checklists/);
  for (const template of [{ name: 'strict' }, { path: 'templates/worker/review-pr-strict' }])
    await assert.rejects(
      resolveReviewTemplate('shop', { template }, undefined, {}),
      /ending in \.md/,
    );
});
