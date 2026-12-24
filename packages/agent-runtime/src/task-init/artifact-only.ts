import { literalReplacement } from '@farmslot/protocol/scripts/literal-replacement.mjs';

import {
  assertArtifactOnlyTaskGuard,
  evaluateArtifactOnlyTaskGuard,
} from './artifact-only-guard.js';
import { adaptToUncommittedOutput, BLIND_EVAL_NO_COMMIT_RULE } from './uncommitted-output.js';

export interface ArtifactOnlyReplay {
  /**
   * The commit this replay compares against. Absent when the run recorded no
   * base: the guardrails then say so, because naming an unresolvable
   * placeholder sends the worker hunting through git history for it.
   */
  base?: string;
  ignoredPaths?: readonly string[];
  /** Blind eval: the working-tree diff is the output, so the worker never commits. */
  uncommittedOutput?: boolean;
}

function taskBlockValue(markdown: string, key: string): string {
  const match = markdown.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'));
  return match?.[1]?.trim() ?? '';
}

function stripPublicationLines(markdown: string): string {
  let inFence = false;
  return markdown
    .split('\n')
    .map((line) => {
      if (line.trim().startsWith('```')) {
        inFence = !inFence;
        return line;
      }
      const guard = evaluateArtifactOnlyTaskGuard(line);
      if (guard.allowed) return line;
      const indent = line.match(/^\s*/)?.[0] ?? '';
      return inFence
        ? `${indent}# Artifact-only replay: publication command removed.`
        : `${indent}Artifact-only replay: publication instruction removed.`;
    })
    .join('\n');
}

function buildArtifactOnlyPreamble(replay: ArtifactOnlyReplay): string {
  const replayBase = replay.base;
  const hasBase = typeof replayBase === 'string' && replayBase.trim().length > 0;
  const harnessOverlayGuardrail = replay.ignoredPaths?.length
    ? `Ignore injected recipe-harness overlay paths when reasoning about the product bug or product diff: ${replay.ignoredPaths.map((entry) => `\`${entry}\``).join(', ')}.`
    : '';
  return [
    '## Artifact-only replay guardrails',
    '',
    hasBase
      ? `This task is an artifact-only comparison replay from \`${replayBase}\`.`
      : 'This task is an artifact-only comparison replay. No replay base was recorded for it: do not search branches, tags or git history for one.',
    hasBase
      ? 'The local `main` branch may be newer than this replay base and may already contain the original fix; do not use `main` as the comparison baseline.'
      : 'The local `main` branch may already contain the original fix; do not use `main` as the comparison baseline.',
    hasBase
      ? `When inspecting candidate changes, compare against the replay base: \`git diff ${replayBase}\` (or \`git diff ${replayBase} -- <paths>\`).`
      : replay.uncommittedOutput
        ? 'Inspect candidate changes with `git status --short` and `git diff HEAD`.'
        : 'Before editing, record the starting commit (`git rev-parse HEAD`). Before committing, inspect candidate changes with `git status --short` and `git diff`; after making your local commit, compare against that recorded starting commit (`git diff <starting-head>..HEAD`) so committed changes remain visible.',
    harnessOverlayGuardrail,
    'Avoid every publication action: no remote pushes, no GitHub PR CLI mutations, no ready/merge/publication state changes.',
    replay.uncommittedOutput
      ? `${BLIND_EVAL_NO_COMMIT_RULE} Capture final validation evidence after your last edit; recording \`sourceDirty=true\` is expected. Stop after writing \`artifacts/report.md\` and the completion signal.`
      : 'Commit your changes locally on the work branch with a Conventional Commit before final validation and evidence capture so recipe provenance records a clean HEAD (`sourceDirty=false`), and never push. The local commit, validation evidence, and artifacts are the output. Stop after writing `artifacts/report.md` and the completion signal.',
    '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function applyArtifactOnlyTaskPolicy(
  markdown: string,
  replay: ArtifactOnlyReplay | undefined,
  // Split layout: the checklist has no Task block, so BRANCH/REPO come from the
  // task document instead of the markdown being rewritten.
  taskBlockSource: string = markdown,
): string {
  if (!replay) return markdown;
  const branch = taskBlockValue(taskBlockSource, 'BRANCH') || '<branch-from-task-block>';
  const repo = taskBlockValue(taskBlockSource, 'REPO') || '<repo-from-task-block>';
  const replayBase = replay.base;
  const hasBase = typeof replayBase === 'string' && replayBase.trim().length > 0;
  const artifactOnlyPreamble = buildArtifactOnlyPreamble(replay);

  let result = markdown.replace(
    /^(#.+\n)/,
    (_match, heading: string) => `${heading}\n${artifactOnlyPreamble}`,
  );

  result = result.replace(
    / {2}- \*\*If PR_NUMBER is empty\*\* — create the branch and draft PR:[\s\S]*? {4}Update `PR_NUMBER:`[^\n]*(?:\n|$)/g,
    literalReplacement(
      [
        '  - **If PR_NUMBER is empty** — artifact-only replay mode: do not open a PR and do not publish. Confirm a local work branch exists only:',
        '    ```bash',
        `    cd "${repo.replace(/"/g, '\\"')}"`,
        `    branch="${branch.replace(/"/g, '\\"')}"`,
        '    current=$(git symbolic-ref --short HEAD 2>/dev/null || true)',
        '    if [ "$current" != "$branch" ]; then',
        '      git checkout -B "$branch"',
        '    fi',
        '    git status --short',
        '    ```',
        replay.uncommittedOutput
          ? '    Leave `PR_NUMBER:` empty. This run ends with uncommitted working-tree changes and artifacts only.'
          : '    Leave `PR_NUMBER:` empty. Commit changes locally on this branch (never push); this run ends with local commits and artifacts only.',
        '',
      ].join('\n'),
    ),
  );

  // The template's own instructions compare against `main`, which the
  // guardrails above forbid. With a base they are rewritten to it; without one
  // they are rewritten to the working tree, because leaving them would tell the
  // worker to use the very baseline the preamble just ruled out.
  result = result.replace(
    /or create it from `[^`]+` if needed\./g,
    literalReplacement(
      hasBase
        ? `or verify it was prepared from replay base \`${replayBase}\`; do not recreate it from \`main\`.`
        : 'or verify it was prepared by this run; do not recreate it from `main`.',
    ),
  );
  result = result.replace(
    /git diff main\.\.\.HEAD/g,
    literalReplacement(hasBase ? `git diff ${replayBase}` : 'git diff'),
  );
  result = result.replace(
    /git diff main\.\.HEAD/g,
    literalReplacement(hasBase ? `git diff ${replayBase}` : 'git diff'),
  );
  // `git merge-base origin/<default> HEAD` is the same main-relative baseline (run
  // 6562483b's fix-bug step 7). It resolved to the pin there only by luck. A standalone
  // `git diff "$(…)"` reads the base or, without one, the working tree; with a base, every
  // other use takes the base, keeping any quotes around a larger word. Without a base other
  // uses stay: dropping them would break the commands that depend on them.
  const mergeBase = String.raw`\$\(git merge-base origin\/[^\s)"]+ HEAD\)`;
  result = result.replace(
    // Only when the merge base is the sole revision: followed by `--`, a separator or the end.
    new RegExp(
      String.raw`git diff (?:"${mergeBase}"|${mergeBase})(?=\s*(?:[\x60&;|)]|--(?:\s|$)|$))`,
      'gm',
    ),
    literalReplacement(hasBase ? `git diff ${replayBase}` : 'git diff'),
  );
  if (hasBase)
    result = result
      .replace(new RegExp(`"${mergeBase}"`, 'g'), literalReplacement(replayBase))
      .replace(new RegExp(mergeBase, 'g'), literalReplacement(replayBase));
  if (hasBase) {
    result = result.replace(
      /git log main\.\.HEAD/g,
      literalReplacement(`git log ${replayBase}..HEAD`),
    );
    result = result.replace(
      /git log HEAD\.\.main/g,
      literalReplacement(`git log HEAD..${replayBase}`),
    );
  } else {
    // A commit range has no honest substitute without a base: `git log -n 20
    // HEAD` would make a step that counts, pipes or records the range report
    // twenty commits of HEAD instead, and `HEAD..main` loses its meaning
    // altogether. Drop the instruction rather than answer it wrongly.
    result = result.replace(/^.*git log (?:main\.\.HEAD|HEAD\.\.main).*(?:\r?\n|$)/gm, '');
  }
  result = result.replace(/commit\/push approval/g, 'artifact-only completion approval');
  result = result.replace(
    /- \[ \] \*\*(\d+)\. On approval — commit, push, update PR:\*\*[\s\S]*?(?=\s*Write completion signal:|\n- \[ \] \*\*\d+\.)/g,
    (replay.uncommittedOutput
      ? [
          '- [ ] **$1. Blind eval completion — leave the working-tree diff and local evidence:**',
          `  - ${BLIND_EVAL_NO_COMMIT_RULE}`,
          '',
        ]
      : [
          '- [ ] **$1. Artifact-only completion — commit locally and leave local evidence only:**',
          '  - Commit your changes locally on the work branch with a Conventional Commit before final evidence capture so the tracked working tree is clean (`sourceDirty=false`).',
          '  - Do not push to any remote, use GitHub PR CLI mutation commands, edit/comment on PRs, mark ready, merge, or publish this replay.',
          '  - Leave the local commit, `artifacts/report.md`, and validation artifacts as the comparison output.',
          '',
        ]
    ).join('\n'),
  );

  result = stripPublicationLines(result);
  assertArtifactOnlyTaskGuard(result);
  return result;
}

/**
 * The same policy for the template's own checklist, whose steps a blind eval adapts to uncommitted
 * output. TASK.md quotes the ticket, so its wording is never adapted.
 */
export function applyArtifactOnlyChecklistPolicy(
  checklist: string,
  replay: ArtifactOnlyReplay,
  taskMarkdown: string,
): string {
  const rendered = applyArtifactOnlyTaskPolicy(checklist, replay, taskMarkdown);
  return replay.uncommittedOutput ? adaptToUncommittedOutput(rendered) : rendered;
}
