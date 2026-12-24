import assert from 'node:assert/strict';
import { test } from 'node:test';

import { applyArtifactOnlyTaskPolicy } from './artifact-only.js';
import { BLIND_EVAL_NO_COMMIT_RULE, removeCommitInstructions } from './uncommitted-output.js';

// Commit wording taken from the shared Recipe Cook and farm templates.
const REWRITTEN: Array<[string, string]> = [
  [
    '- [ ] **19. Commit** — atomic commit(s) following Conventional Commits.',
    '- [ ] **19. Leave the change uncommitted**',
  ],
  [
    '- [ ] 9. Add and commit the reproduction marker',
    '- [ ] 9. Add and leave the change uncommitted',
  ],
  [
    '  Commit it alone as `debug(<ticket>): add marker`. Retain the log excerpt.',
    '  Leave the change uncommitted. Retain the log excerpt.',
  ],
  [
    '  Commit the fix and regression tests locally. Do not push.',
    '  Leave the change uncommitted. Do not push.',
  ],
  [
    '  First commit only the marker removal as `chore(<ticket>): remove marker`.',
    '  First leave the change uncommitted.',
  ],
  [
    '  If a correction is needed, commit it, and repeat this mark.',
    '  If a correction is needed, leave the change uncommitted, and repeat this mark.',
  ],
  [
    '- [ ] 4. Commit cleanly (dirty=0), write `artifacts/report.md`, and mark complete.',
    '- [ ] 4. Leave the change uncommitted (dirty=0), write `artifacts/report.md`, and mark complete.',
  ],
  [
    '- [ ] **4. Commit the fixes locally:** [PROOF: artifacts/a.md]',
    '- [ ] **4. Leave the change uncommitted:** [PROOF: artifacts/a.md]',
  ],
  [
    'Fix the issues the review found, commit locally and signal.',
    'Fix the issues the review found, leave the change uncommitted and signal.',
  ],
  [
    'Stage only files in scope (never `git add -A`) and commit locally. Do not push.',
    'Stage only files in scope (never `git add -A`) and leave the change uncommitted. Do not push.',
  ],
  [
    'Record the after proof from the clean local commit.',
    'Record the after proof from the final working tree.',
  ],
];

const UNCHANGED = [
  'Include committed, staged, unstaged and untracked changes; record base and head.',
  'Never commit to make an analyzer see working-tree changes.',
  'Never commit secrets or the task directory; do not commit it.',
  'When commits are forbidden, capture the uncommitted working tree with `git stash create`.',
  'Compare with the commit the run started on, then the merge commit.',
  'Start with `## Description`: no `**Branch:**` or `**Commit:**` header above it.',
  'Run `git log --oneline` and `node check-conventional-commits.mjs`.',
];

test('blind checklists keep their steps but ask for no commit', () => {
  for (const [from, to] of REWRITTEN) assert.equal(removeCommitInstructions(from), to);
  for (const line of UNCHANGED) assert.equal(removeCommitInstructions(line), line);
  assert.equal(
    removeCommitInstructions(
      '```bash\ngit status\n  git add -A && git commit \\\n    -m "fix: x"\ngit diff\n```',
    ),
    '```bash\ngit status\n  # Blind eval: commit command removed.\ngit diff\n```',
  );
});

const TEMPLATE = [
  '# Task',
  '',
  '  - **If PR_NUMBER is empty** — create the branch and draft PR:',
  '    gh pr create --draft',
  '    Update `PR_NUMBER:` in TASK.md.',
  '',
  '- [ ] **8. On approval — commit, push, update PR:**',
  '  - Run `git push origin HEAD`.',
  '- [ ] **9. Signal completion**',
  '',
].join('\n');

test('replay guardrails follow the output mode: blind trials never commit, other replays do', () => {
  for (const base of ['abc1234', undefined]) {
    const blind = applyArtifactOnlyTaskPolicy(TEMPLATE, { base, uncommittedOutput: true });
    assert.ok(blind.includes(BLIND_EVAL_NO_COMMIT_RULE));
    assert.match(blind, /- \[ \] \*\*8\. Blind eval completion/);
    assert.match(blind, /- \[ \] \*\*9\. Signal completion\*\*/);
    assert.doesNotMatch(
      blind,
      /Conventional Commit|commit (?:your |the )?(?:changes? )?locally|local commit|sourceDirty=false/i,
    );
    const replay = applyArtifactOnlyTaskPolicy(TEMPLATE, { base });
    assert.match(replay, /Commit your changes locally .* Conventional Commit/);
    assert.ok(!replay.includes(BLIND_EVAL_NO_COMMIT_RULE));
  }
});
