import assert from 'node:assert/strict';
import test from 'node:test';

import type { RepeatReviewContext } from '@farmslot/protocol';

import { REVIEW_EVIDENCE_MANIFEST_SCOPE_RULE } from '../review/static-review-execution.js';

import {
  applySkillRoundConvergenceGuard,
  buildSkillReviewTaskMarkdown,
  effectiveSkillReviewRound,
  skillReviewInputArtifactPaths,
  skillReviewRoundLine,
} from './skill-convergence.js';

function repeatContext(generation: number): RepeatReviewContext {
  return {
    version: 1,
    chainId: 'chain-1',
    generation,
    priorRunId: 'prior-run',
    priorFamilyId: 'family-1',
    repository: 'example/repo',
    prNumber: 7,
    currentHeadSha: 'a'.repeat(40),
    verdict: 'issues',
    unresolvedFindings: [{ file: 'src/app.ts', line: 4, description: 'Check bounds.' }],
    artifactRefs: [],
    farmslotEvidenceRefs: [],
    mode: 'warm',
    validationDepth: 'static-code',
  };
}

test('effectiveSkillReviewRound and skillReviewRoundLine combine local round and repeat generation', () => {
  assert.equal(effectiveSkillReviewRound({ round: 1 }, undefined), 1);
  assert.equal(effectiveSkillReviewRound({ round: 1 }, repeatContext(2)), 2);
  assert.equal(effectiveSkillReviewRound({ round: 3 }, repeatContext(2)), 3);

  assert.equal(skillReviewRoundLine({ round: 1, mode: 'cold' }, undefined), 'Round: r1 (cold)');
  assert.equal(
    skillReviewRoundLine({ round: 1, mode: 'cold' }, repeatContext(2)),
    'Round: r1 (cold) (PR review round 2)',
  );
  assert.equal(
    skillReviewRoundLine({ round: 2, mode: 'warm' }, repeatContext(2)),
    'Round: r2 (warm)',
  );
});

test('buildSkillReviewTaskMarkdown includes prior review input and round-scoped convergence guidance', () => {
  const baseParams = {
    subject: {
      title: 'Harden parser',
      body: 'Body text',
      baseSha: 'b'.repeat(40),
      headSha: 'a'.repeat(40),
    },
    round: { round: 1, mode: 'cold' as const },
    step: 'Run review step.',
    subjectPath: 'inputs/review-subject.json',
    reviewReferences: undefined,
  };

  const round1 = buildSkillReviewTaskMarkdown({
    ...baseParams,
    run: {
      id: 'run-1',
      ticketOrPr: 'https://github.com/example/repo/pull/7',
      reviewWorkspace: { checkoutPath: '/tmp/checkout' },
    },
  });
  assert.match(round1, /Round: r1 \(cold\)\n```/);
  assert.doesNotMatch(round1, /inputs\/prior-review\.json/);
  assert.ok(round1.includes(REVIEW_EVIDENCE_MANIFEST_SCOPE_RULE));
  assert.match(round1, /Concrete trigger bar/);
  assert.doesNotMatch(round1, /Round 2 scope lock|convergence policy/);

  const round2 = buildSkillReviewTaskMarkdown({
    ...baseParams,
    run: {
      id: 'run-2',
      ticketOrPr: 'https://github.com/example/repo/pull/7',
      repeatReviewContext: repeatContext(2),
      reviewWorkspace: { checkoutPath: '/tmp/checkout' },
    },
  });
  assert.match(round2, /Round: r1 \(cold\) \(PR review round 2\)/);
  assert.match(
    round2,
    /Previous review: inputs\/prior-review\.json\. Recheck its unresolved findings against the current diff\./,
  );
  assert.match(round2, /Round 2 scope lock/);
});

test('applySkillRoundConvergenceGuard downgrades REQUEST_CHANGES only on round 3+ with non-empty advisory-only comments', () => {
  const advisoryComments = [
    { path: 'src/a.ts', line: 1, body: 'Nit', severity: 'nit' },
    { path: 'src/a.ts', line: 2, body: 'Minor', severity: 'MINOR' },
    { path: 'src/a.ts', line: 3, body: 'Nitpick', severity: 'Nitpick' },
    { path: 'src/a.ts', line: 4, body: 'Suggestion', severity: 'suggestion' },
  ];

  // Round 3 via repeatReviewContext.generation downgrades.
  assert.equal(
    applySkillRoundConvergenceGuard({
      runId: 'run-r3',
      round: { round: 1 },
      repeatReviewContext: repeatContext(3),
      recommendation: 'REQUEST_CHANGES',
      lineComments: advisoryComments,
    }),
    'COMMENT',
  );

  // Round 3 via local skill round downgrades even without repeatReviewContext.
  assert.equal(
    applySkillRoundConvergenceGuard({
      runId: 'run-local-r3',
      round: { round: 3 },
      recommendation: 'REQUEST_CHANGES',
      lineComments: advisoryComments,
    }),
    'COMMENT',
  );

  // Round 2 keeps REQUEST_CHANGES.
  assert.equal(
    applySkillRoundConvergenceGuard({
      runId: 'run-r2',
      round: { round: 1 },
      repeatReviewContext: repeatContext(2),
      recommendation: 'REQUEST_CHANGES',
      lineComments: advisoryComments,
    }),
    'REQUEST_CHANGES',
  );

  // Empty line comments keep REQUEST_CHANGES on round 3+.
  assert.equal(
    applySkillRoundConvergenceGuard({
      runId: 'run-empty',
      round: { round: 3 },
      recommendation: 'REQUEST_CHANGES',
      lineComments: [],
    }),
    'REQUEST_CHANGES',
  );

  // Any blocking severity preserves REQUEST_CHANGES on round 3+.
  for (const severity of ['blocker', 'major', 'must_fix', 'Major']) {
    assert.equal(
      applySkillRoundConvergenceGuard({
        runId: `run-${severity}`,
        round: { round: 3 },
        recommendation: 'REQUEST_CHANGES',
        lineComments: [
          ...advisoryComments,
          { path: 'src/a.ts', line: 5, body: 'Real bug', severity },
        ],
      }),
      'REQUEST_CHANGES',
    );
  }

  // Non-REQUEST_CHANGES recommendations are untouched.
  assert.equal(
    applySkillRoundConvergenceGuard({
      runId: 'run-approve',
      round: { round: 3 },
      recommendation: 'APPROVE',
      lineComments: advisoryComments,
    }),
    'APPROVE',
  );
});

test('skillReviewInputArtifactPaths includes prior-review.json and ticket-context.md only when staged in bundle', () => {
  assert.deepEqual(
    skillReviewInputArtifactPaths('inputs/review-subject.json', true, [
      { path: 'inputs/review-subject.json' },
    ]),
    ['inputs/review-subject.json', 'inputs/review-support.json'],
  );
  assert.deepEqual(
    skillReviewInputArtifactPaths('inputs/review-subject.json', false, [
      { path: 'inputs/review-subject.json' },
      { path: 'artifacts/ticket-context.md' },
      { path: 'inputs/prior-review.json' },
    ]),
    ['inputs/review-subject.json', 'artifacts/ticket-context.md', 'inputs/prior-review.json'],
  );
});

test('buildSkillReviewTaskMarkdown preserves frozen ticket context alongside convergence guidance', () => {
  const markdown = buildSkillReviewTaskMarkdown({
    run: {
      id: 'run-ticket',
      ticketOrPr: 'https://github.com/example/repo/pull/7',
      repeatReviewContext: repeatContext(2),
      reviewWorkspace: { checkoutPath: '/tmp/checkout' },
    },
    subject: {
      title: 'Fix ABC-123',
      body: 'Body text',
      baseSha: 'b'.repeat(40),
      headSha: 'a'.repeat(40),
    },
    round: { round: 1, mode: 'cold' },
    step: 'Run review step.',
    subjectPath: 'inputs/review-subject.json',
    taskDir: '/tmp/task',
    reviewReferences: undefined,
    ticketContext: {
      artifactPath: 'artifacts/ticket-context.md',
      keys: ['ABC-123'],
      tickets: [],
      markdown: '# Frozen Ticket Context\n',
      inlineSummary: '## Frozen ticket context\n\n- **ABC-123** — Guard order',
    },
  });

  assert.match(markdown, /## Frozen ticket context/);
  assert.match(
    markdown,
    /Frozen ticket context \(fetched by gateway\): \/tmp\/task\/artifacts\/ticket-context\.md \(artifacts\/ticket-context\.md\)\./,
  );
  assert.match(markdown, /inputs\/prior-review\.json/);
  assert.match(markdown, /Round 2 scope lock/);
});
