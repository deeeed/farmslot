// Opt-in: a review trial's change in a real blind capsule. The reviewer sees both neutral commits
// and nothing of the pull request, a changed checkout is refused, and restore returns the slot.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import type { EvalBlindTrial } from '@farmslot/protocol';

import {
  blindGit,
  prepareProofFixture,
  proofFixture,
  succeeds,
} from './blind-proof-source.test-support.js';
import { scrubbedProofSource } from './proof-scrubbed-commits.js';
import { suppliedSource } from './trial-policy.js';

test('a reviewer reads base..head in the capsule and cannot change it', (t) => {
  const { repo, git, spec, baseSha, cleanups } = proofFixture(t);
  git('commit', '--amend', '-qm', 'fix: value (#42)\n\nReviewer said the null check is missing');
  const headSha = git('rev-parse', 'HEAD');
  const refs = git('for-each-ref');
  const diff = git('diff', baseSha, headSha);
  const source = scrubbedProofSource(
    {
      baseSha,
      headSha,
      treeSha: git('rev-parse', 'HEAD^{tree}'),
      diffSha256: createHash('sha256').update(diff).digest('hex'),
    },
    git('rev-parse', `${baseSha}^{tree}`),
  );
  const blind: Pick<EvalBlindTrial, 'proof' | 'reviewInput'> = {
    reviewInput: { version: 1, source },
  };
  const { scrubbedBaseSha = '', scrubbedHeadSha = '' } = source;
  Object.assign(spec, {
    baseSha: scrubbedHeadSha,
    proof: suppliedSource(blind),
    referenceCommits: [headSha],
    noRecipes: true,
  });
  const task = path.join(repo, 'tasks/qa/current');
  mkdirSync(path.join(task, 'inputs'), { recursive: true });
  mkdirSync(path.join(repo, '.runtime'));
  writeFileSync(path.join(task, 'TASK.md'), '# Review the supplied change\n');
  prepareProofFixture(spec, cleanups, task, path.join(repo, '.runtime'));

  assert.equal(git('diff', scrubbedBaseSha, scrubbedHeadSha), diff);
  assert.equal(git('rev-parse', 'HEAD'), scrubbedHeadSha);
  assert.doesNotMatch(git('log', '--all', '--format=%B%an'), /#42|null check|Fixture/);
  assert.throws(() => git('cat-file', '-e', headSha), 'the original commit is not in the store');
  assert.equal(git('remote'), '', 'there is nowhere to push');

  mkdirSync(path.join(task, 'artifacts'));
  writeFileSync(path.join(task, 'artifacts/review-report.md'), '# Review\n');
  succeeds(blindGit('verify', spec));
  writeFileSync(path.join(repo, 'value.txt'), 'edited by the reviewer\n');
  assert.notEqual(blindGit('verify', spec).status, 0, 'an edited checkout is refused');
  git('commit', '-qam', 'reviewer commit');
  assert.notEqual(blindGit('verify', spec).status, 0, 'a reviewer commit is refused');
  git('reset', '-q', '--hard', scrubbedHeadSha);
  succeeds(blindGit('verify', spec));

  succeeds(blindGit('restore', spec));
  cleanups.length = 0;
  assert.equal(git('rev-parse', 'HEAD'), headSha);
  assert.equal(git('for-each-ref'), refs);
});
