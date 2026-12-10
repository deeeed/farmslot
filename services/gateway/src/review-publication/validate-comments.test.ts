import assert from 'node:assert/strict';
import test from 'node:test';

import type { ReviewDiffSnapshot, ReviewIssue, ReviewLineComment } from '@farmslot/protocol';

import { makeRun } from '../run-completion/test-fixtures.js';

import {
  appendReviewFindingBodies,
  deriveReviewLineComments,
  OFF_DIFF_NOTES_HEADING,
  readReviewCommentDiff,
  relocateOffDiffReviewComments,
  relocateReviewArtifactComments,
} from './validate-comments.js';

const snapshot: ReviewDiffSnapshot = {
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  capturedAt: '2026-10-22T00:00:00.000Z',
  source: 'github-pr',
};
const comment = {
  path: 'src/translate-error.ts',
  line: 381,
  severity: 'minor',
  body: 'Handle the missing value.',
};

test('a renamed destination keeps its source in the diff limiter', async () => {
  const run = makeRun();
  run.reviewWorkspace = {
    workspaceId: 'rename',
    machine: 'local',
    executionNodeId: 'local',
    checkoutPath: '/fixture/source',
    taskPath: '/fixture/task',
    artifactPath: '/fixture/task/artifacts',
  };
  const read = (_run: typeof run, scope: ReviewDiffSnapshot, file: string) =>
    readReviewCommentDiff(run, scope, file, {
      runCommand: async (args) => {
        let stdout = snapshot.baseSha ?? '';
        if (args[0] === 'rev-parse' && args.includes(`${snapshot.headSha}^{commit}`))
          stdout = snapshot.headSha ?? '';
        if (args[0] === 'diff') {
          stdout = args.includes('--name-status')
            ? 'R095\told.ts\tnew.ts\n'
            : args.includes('--numstat')
              ? '1\t1\told.ts => new.ts\n'
              : args.includes(':(literal)old.ts')
                ? '@@ -15 +15 @@\n-old\n+new\n'
                : '@@ -0,0 +1,2 @@\n+first\n+second\n';
        }
        return { stdout, stderr: '' };
      },
    });
  const outside = await relocateOffDiffReviewComments(
    run,
    [{ ...comment, path: 'new.ts', line: 1 }],
    'Review summary.',
    snapshot,
    read,
  );
  assert.deepEqual(outside.inlineComments, []);
  assert.deepEqual(outside.demotedComments, [
    {
      path: 'new.ts',
      line: 1,
      severity: 'minor',
      reason: 'outside-right-diff',
      appendedToBody: true,
    },
  ]);
  assert(outside.reviewMd.includes(OFF_DIFF_NOTES_HEADING));
  assert(outside.reviewMd.includes('- **[minor] `new.ts:1`**: Handle the missing value.'));

  const inside = await relocateOffDiffReviewComments(
    run,
    [{ ...comment, path: 'new.ts', line: 15 }],
    'Review summary.',
    snapshot,
    read,
  );
  assert.deepEqual(inside.inlineComments, [{ ...comment, path: 'new.ts', line: 15 }]);
  assert.deepEqual(inside.demotedComments, []);
  assert.equal(inside.reviewMd, 'Review summary.');
});

test('inline review comments stay inline on RIGHT-side diff lines and demote off-diff or deleted lines into the review body', async () => {
  const run = makeRun();
  const requested: unknown[] = [];
  const read = async (_run: typeof run, scope: ReviewDiffSnapshot, file: string) => {
    requested.push([scope.baseSha, scope.headSha, file]);
    return '@@ -380,3 +380,3 @@\n context\n-old\n+added\n context\n';
  };
  const allInline = await relocateOffDiffReviewComments(
    run,
    [comment, { ...comment, line: 382 }],
    'Review summary.',
    snapshot,
    read,
  );
  assert.deepEqual(requested, [[snapshot.baseSha, snapshot.headSha, comment.path]]);
  assert.deepEqual(allInline.inlineComments, [comment, { ...comment, line: 382 }]);
  assert.deepEqual(allInline.demotedComments, []);
  assert.equal(allInline.reviewMd, 'Review summary.');
  assert.equal(allInline.warning, undefined);

  const mixed = await relocateOffDiffReviewComments(
    run,
    [
      comment,
      { path: comment.path, line: 383, severity: 'nit', body: 'Simplify the fallback check.' },
    ],
    'Review summary.',
    snapshot,
    read,
  );
  assert.deepEqual(mixed.inlineComments, [comment]);
  assert.deepEqual(mixed.demotedComments, [
    {
      path: comment.path,
      line: 383,
      severity: 'nit',
      reason: 'outside-right-diff',
      appendedToBody: true,
    },
  ]);
  assert(mixed.reviewMd.startsWith('Review summary.\n\n'));
  assert(mixed.reviewMd.includes(OFF_DIFF_NOTES_HEADING));
  assert(
    mixed.reviewMd.includes(`- **[nit] \`${comment.path}:383\`**: Simplify the fallback check.`),
  );
  assert.match(mixed.warning ?? '', /relocated 1 off-diff inline comment/);

  const deletedLine = await relocateOffDiffReviewComments(
    run,
    [comment],
    'Review summary.',
    snapshot,
    async () => '@@ -381,1 +380,0 @@\n-deleted\n',
  );
  assert.deepEqual(deletedLine.inlineComments, []);
  assert.equal(deletedLine.demotedComments.length, 1);
  assert(deletedLine.reviewMd.includes(`\`${comment.path}:381\``));

  const untouchedFile = await relocateOffDiffReviewComments(
    run,
    [comment],
    'Review summary.',
    snapshot,
    async () => '',
  );
  assert.deepEqual(untouchedFile.inlineComments, []);
  assert.equal(untouchedFile.demotedComments.length, 1);

  await assert.rejects(
    relocateOffDiffReviewComments(run, [comment], 'Review summary.', snapshot, async () => {
      throw new Error('Frozen head is unavailable');
    }),
    /head is unavailable/,
  );
});

test('demoted off-diff comments already present in the review body are not duplicated', async () => {
  const run = makeRun();
  const emptyDiff = async () => '';
  const existingBody =
    '## Summary\n\nHandle the missing value.\n\nVERDICT: COMMENT\nCOMMIT: ' + snapshot.headSha;
  const alreadyPresent = await relocateOffDiffReviewComments(
    run,
    [comment],
    existingBody,
    snapshot,
    emptyDiff,
  );
  assert.deepEqual(alreadyPresent.inlineComments, []);
  assert.deepEqual(alreadyPresent.demotedComments, [
    {
      path: comment.path,
      line: comment.line,
      severity: comment.severity,
      reason: 'outside-right-diff',
      appendedToBody: false,
    },
  ]);
  assert.equal(alreadyPresent.reviewMd, existingBody);
  assert(!alreadyPresent.reviewMd.includes(OFF_DIFF_NOTES_HEADING));

  // Re-running relocation on the updated body is idempotent, including multi-line notes.
  const multiLine: ReviewLineComment = {
    path: 'src/helper.ts',
    line: 42,
    severity: 'minor',
    body: 'First detail.\nSecond detail.',
  };
  const firstPass = await relocateOffDiffReviewComments(
    run,
    [multiLine],
    'Review summary.',
    snapshot,
    emptyDiff,
  );
  assert(
    firstPass.reviewMd.includes(
      '- **[minor] `src/helper.ts:42`**: First detail.\n  Second detail.',
    ),
  );
  const secondPass = await relocateOffDiffReviewComments(
    run,
    [multiLine],
    firstPass.reviewMd,
    snapshot,
    emptyDiff,
  );
  assert.equal(secondPass.reviewMd, firstPass.reviewMd);
  assert.equal(secondPass.demotedComments[0]?.appendedToBody, false);
});

test('malformed inline review comments still fail validation instead of being demoted', async () => {
  const run = makeRun();
  const neverRead = async () => {
    throw new Error('Diff reader should not run for malformed comments');
  };
  const invalidCases: Array<[ReviewLineComment, RegExp]> = [
    [{ ...comment, path: '' }, /invalid source-relative path/],
    [{ ...comment, path: '/etc/passwd' }, /invalid source-relative path/],
    [{ ...comment, path: '../escape.ts' }, /invalid source-relative path/],
    [{ ...comment, path: '.' }, /invalid source-relative path/],
    [{ ...comment, line: 0 }, /invalid line number/],
    [{ ...comment, line: -3 }, /invalid line number/],
    [{ ...comment, line: 1.5 }, /invalid line number/],
    [{ ...comment, body: '   ' }, /missing a body/],
    [{ ...comment, severity: '' }, /missing a severity/],
  ];
  for (const [badComment, expected] of invalidCases) {
    await assert.rejects(
      relocateOffDiffReviewComments(run, [badComment], 'Summary.', snapshot, neverRead),
      expected,
    );
  }
});

test('relocateReviewArtifactComments updates lineComments, reviewMd, and summary in place', async () => {
  const run = makeRun();
  const review = {
    reviewMd: 'Summary.',
    lineCommentSummary: '2 comments: 1 minor, 1 nit',
    lineComments: [
      comment,
      { path: comment.path, line: 999, severity: 'nit', body: 'Outside hunk note.' },
    ],
  };
  const demoted = await relocateReviewArtifactComments(
    run,
    review,
    snapshot,
    async () => '@@ -380,3 +380,3 @@\n context\n-old\n+added\n context\n',
  );
  assert.equal(demoted.length, 1);
  assert.deepEqual(review.lineComments, [comment]);
  assert(review.reviewMd.includes(OFF_DIFF_NOTES_HEADING));
  assert(review.reviewMd.includes('Outside hunk note.'));
  assert.equal(review.lineCommentSummary, '1 comments: 1 minor (1 relocated to review body)');

  await assert.rejects(
    relocateReviewArtifactComments(run, review, undefined),
    /Review diff identity is unavailable/,
  );
});

test('publication appends a paraphrased body-only finding without inventing an inline line', () => {
  const issue: ReviewIssue = {
    file: 'PR description',
    description: 'Remove the unsupported coverage claim',
    severity: 'nit',
  };
  const report = 'Tighten the PR summary.\n';
  const body = appendReviewFindingBodies([issue], [], report);
  assert(body.startsWith(report.trimEnd()));
  assert(body.includes(`[nit] ${issue.file}`));
  assert(body.includes(issue.description));
  assert.equal(appendReviewFindingBodies([issue], [], body), body);
  assert.equal(appendReviewFindingBodies([issue], [], issue.description), issue.description);
  assert.equal(appendReviewFindingBodies([], [], report), report);
});

test('only a matching inline finding replaces the authoritative description in the body', () => {
  const issue: ReviewIssue = {
    file: comment.path,
    line: comment.line,
    description: comment.body,
    severity: 'minor',
  };
  const report = 'Review summary.\n';
  assert.equal(appendReviewFindingBodies([issue], [comment], report), report);
  const mismatches: Partial<ReviewLineComment>[] = [
    { path: 'src/other.ts' },
    { line: comment.line + 1 },
    { body: 'A paraphrased inline comment.' },
    { severity: 'major' },
  ];
  for (const mismatch of mismatches) {
    const body = appendReviewFindingBodies([issue], [{ ...comment, ...mismatch }], report);
    assert(body.includes(`${issue.file}:${issue.line}`));
    assert(body.includes(issue.description));
  }
});

test('inline comments derive canonical findings once, retaining all severities and omitting body-only locations', async () => {
  const run = makeRun();
  const severities = ['blocker', 'major', 'minor', 'nit'] as const;
  const issues: ReviewIssue[] = severities.map((severity, index) => ({
    file: 'src/file.ts',
    line: index + 1,
    description: `Finding ${index}`,
    severity,
  }));
  issues.push({
    file: 'src/file.ts',
    line: 42,
    description: 'Outside the diff',
    severity: 'minor',
  });
  issues.push({ file: 'PR description', description: 'Body only', severity: 'nit' });
  const original = structuredClone(issues);
  let reads = 0;
  const comments = await deriveReviewLineComments(
    run,
    issues,
    snapshot,
    async (_run, scope, file) => {
      assert.deepEqual(scope, snapshot);
      assert.equal(file, 'src/file.ts');
      reads++;
      return '@@ -0,0 +1,4 @@\n+a\n+b\n+c\n+d\n';
    },
  );
  assert.equal(reads, 1);
  assert.deepEqual(
    comments,
    issues.slice(0, 4).map((issue) => ({
      path: issue.file,
      line: issue.line,
      body: issue.description,
      severity: issue.severity,
    })),
  );
  assert.deepEqual(issues, original);
  const body = appendReviewFindingBodies(issues, comments, 'Summary.');
  assert(body.includes('Outside the diff'));
  assert(body.includes('Body only'));
});
