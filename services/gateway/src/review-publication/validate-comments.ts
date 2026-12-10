import path from 'node:path';

import type {
  ReviewDemotedCommentWarning,
  ReviewDiffSnapshot,
  ReviewIssue,
  ReviewLineComment,
  Run,
} from '@farmslot/protocol';
import { normalizeReviewSeverity } from '@farmslot/protocol/review-approval-policy.cjs';

import { gitBranchDiff, gitExec, type GitExecDeps } from '../methods/git.js';
import { workspaceReviewGit } from '../review-workspaces/git.js';

import { rightDiffLines } from './diff-comments.js';

export const OFF_DIFF_NOTES_HEADING = '### Additional notes (outside diff hunk)';

export interface RelocatedReviewComments {
  inlineComments: ReviewLineComment[];
  demotedComments: ReviewDemotedCommentWarning[];
  reviewMd: string;
  warning?: string;
}

const KNOWN_COMMENT_SEVERITIES = [
  'blocker',
  'major',
  'minor',
  'nit',
  'must_fix',
  'suggestion',
  'nitpick',
  'comment',
] as const;

function isValidReviewCommentPath(filePath: unknown): filePath is string {
  if (
    typeof filePath !== 'string' ||
    !filePath.trim() ||
    filePath !== filePath.trim() ||
    filePath.includes('\0') ||
    path.posix.isAbsolute(filePath)
  )
    return false;
  const normalized = path.posix.normalize(filePath);
  return normalized !== '.' && normalized !== '..' && !normalized.startsWith('../');
}

function assertWellFormedReviewComment(comment: ReviewLineComment): void {
  if (!comment || typeof comment !== 'object')
    throw new Error('Review comment must be an object with path, line, severity, and body');
  if (!isValidReviewCommentPath(comment.path))
    throw new Error(
      `Review comment has an invalid source-relative path: ${JSON.stringify(comment.path)}`,
    );
  if (typeof comment.line !== 'number' || !Number.isSafeInteger(comment.line) || comment.line < 1)
    throw new Error(
      `Review comment ${comment.path} has an invalid line number: ${JSON.stringify(comment.line)}`,
    );
  if (typeof comment.body !== 'string' || !comment.body.trim())
    throw new Error(`Review comment ${comment.path}:${comment.line} is missing a body`);
  if (typeof comment.severity !== 'string' || !comment.severity.trim())
    throw new Error(`Review comment ${comment.path}:${comment.line} is missing a severity`);
}

function normalizeReviewBodyText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function reviewBodyContainsComment(body: string, commentText: string, bullet: string): boolean {
  if (body.includes(bullet) || body.includes(commentText)) return true;
  return (
    /\s/.test(commentText) &&
    normalizeReviewBodyText(body).includes(normalizeReviewBodyText(commentText))
  );
}

export function formatReviewLineCommentSummary(
  comments: ReadonlyArray<Pick<ReviewLineComment, 'severity'>>,
  demotedCount = 0,
): string {
  if (!comments.length) {
    return demotedCount > 0 ? `0 inline (${demotedCount} relocated to review body)` : 'none';
  }
  const counts: Record<string, number> = {};
  for (const comment of comments) {
    const sev = typeof comment.severity === 'string' ? comment.severity.toLowerCase() : 'major';
    counts[sev] = (counts[sev] ?? 0) + 1;
  }
  const parts = KNOWN_COMMENT_SEVERITIES.filter((sev) => counts[sev]).map(
    (sev) => `${counts[sev]} ${sev}`,
  );
  const base = parts.length
    ? `${comments.length} comments: ${parts.join(', ')}`
    : `${comments.length} comments`;
  return demotedCount > 0 ? `${base} (${demotedCount} relocated to review body)` : base;
}

export async function readReviewCommentDiff(
  run: Run,
  snapshot: ReviewDiffSnapshot,
  file: string,
  dependencies?: GitExecDeps,
) {
  if (!snapshot.baseSha || !snapshot.headSha)
    throw new Error('Review diff identity is unavailable');
  const deps =
    dependencies ??
    (run.reviewWorkspace
      ? await workspaceReviewGit({
          runId: run.id,
          slotId: '',
          base: snapshot.baseSha,
          head: snapshot.headSha,
        })
      : undefined);
  if (!run.reviewWorkspace && !run.slotId) throw new Error('Review source is unavailable');
  const inventory = await gitBranchDiff(
    { slotId: run.slotId ?? '', base: snapshot.baseSha, head: snapshot.headSha },
    deps,
  );
  const oldPath = inventory.files.find((entry) => entry.path === file)?.oldPath;
  return (
    await gitExec(
      run.slotId ?? '',
      [
        'diff',
        `${snapshot.baseSha}...${snapshot.headSha}`,
        '--',
        `:(literal)${file}`,
        ...(oldPath ? [`:(literal)${oldPath}`] : []),
      ],
      { maxBuffer: 10 * 1024 * 1024 },
      deps,
    )
  ).stdout;
}

/**
 * Use frozen commits and the publication resolver, never the mutable worktree.
 * Well-formed comments whose line falls outside the RIGHT-side diff hunk are
 * demoted into the review body instead of throwing, so completed reviews are
 * preserved and GitHub inline-comment APIs never 422.
 */
export async function relocateOffDiffReviewComments(
  run: Run,
  comments: ReviewLineComment[],
  reviewMd: string,
  snapshot: ReviewDiffSnapshot,
  readDiff = readReviewCommentDiff,
): Promise<RelocatedReviewComments> {
  for (const comment of comments) assertWellFormedReviewComment(comment);
  if (!comments.length) return { inlineComments: [], demotedComments: [], reviewMd };

  const locations = new Map(
    await Promise.all(
      [...new Set(comments.map((comment) => comment.path))].map(
        async (file) => [file, rightDiffLines(await readDiff(run, snapshot, file))] as const,
      ),
    ),
  );

  const inlineComments: ReviewLineComment[] = [];
  const offDiffComments: ReviewLineComment[] = [];
  for (const comment of comments) {
    if (locations.get(comment.path)?.has(comment.line)) inlineComments.push(comment);
    else offDiffComments.push(comment);
  }
  if (!offDiffComments.length) return { inlineComments, demotedComments: [], reviewMd };

  const demotedComments: ReviewDemotedCommentWarning[] = [];
  const toAppend: string[] = [];
  let trackedBody = reviewMd;
  for (const comment of offDiffComments) {
    const severity = comment.severity.trim();
    const trimmedBody = comment.body.trim();
    const formattedBody = trimmedBody.replace(/\r?\n/g, '\n  ');
    const bullet = `- **[${severity}] \`${comment.path}:${comment.line}\`**: ${formattedBody}`;
    const alreadyInBody = reviewBodyContainsComment(trackedBody, trimmedBody, bullet);
    if (!alreadyInBody) {
      toAppend.push(bullet);
      trackedBody = `${trackedBody}\n${bullet}`;
    }
    demotedComments.push({
      path: comment.path,
      line: comment.line,
      severity,
      reason: 'outside-right-diff',
      appendedToBody: !alreadyInBody,
    });
  }

  const trimmedReviewMd = reviewMd.trimEnd();
  const updatedReviewMd = toAppend.length
    ? `${trimmedReviewMd ? `${trimmedReviewMd}\n\n` : ''}${OFF_DIFF_NOTES_HEADING}\n\n${toAppend.join('\n')}\n`
    : reviewMd;
  const locationsSummary = demotedComments.map((entry) => `${entry.path}:${entry.line}`).join(', ');
  const warning = `[review-comments] run ${run.id.slice(0, 8)} relocated ${demotedComments.length} off-diff inline comment(s) at ${snapshot.headSha?.slice(0, 7) ?? 'unknown'} (${locationsSummary}); appended ${toAppend.length} note(s) to review body`;
  console.warn(warning);

  return {
    inlineComments,
    demotedComments,
    reviewMd: updatedReviewMd,
    warning,
  };
}

/** Validate and relocate off-diff comments on a mutable ReviewArtifacts record. */
export async function relocateReviewArtifactComments(
  run: Run,
  review: {
    reviewMd: string;
    lineComments: ReviewLineComment[];
    lineCommentSummary?: string;
  },
  snapshot: ReviewDiffSnapshot | undefined,
  readDiff = readReviewCommentDiff,
): Promise<ReviewDemotedCommentWarning[]> {
  if (!review.lineComments.length) return [];
  if (!snapshot) throw new Error('Review diff identity is unavailable');
  const relocated = await relocateOffDiffReviewComments(
    run,
    review.lineComments,
    review.reviewMd,
    snapshot,
    readDiff,
  );
  review.lineComments = relocated.inlineComments;
  review.reviewMd = relocated.reviewMd;
  if (relocated.demotedComments.length && review.lineCommentSummary !== undefined) {
    review.lineCommentSummary = formatReviewLineCommentSummary(
      relocated.inlineComments,
      relocated.demotedComments.length,
    );
  }
  return relocated.demotedComments;
}

/** One finding source; only locations in the frozen diff become inline comments. */
export async function deriveReviewLineComments(
  run: Run,
  issues: ReviewIssue[],
  snapshot: ReviewDiffSnapshot,
  readDiff = readReviewCommentDiff,
): Promise<ReviewLineComment[]> {
  const comments = issues.flatMap((issue) =>
    issue.line === undefined
      ? []
      : [
          {
            path: issue.file,
            line: issue.line,
            body: issue.description,
            severity: normalizeReviewSeverity(issue.severity),
          },
        ],
  );
  const locations = new Map(
    await Promise.all(
      [...new Set(comments.map((comment) => comment.path))].map(
        async (file) => [file, rightDiffLines(await readDiff(run, snapshot, file))] as const,
      ),
    ),
  );
  return comments.filter((comment) => locations.get(comment.path)?.has(comment.line));
}

/** Carry authoritative findings into publication when the report only paraphrases them. */
export function appendReviewFindingBodies(
  issues: ReviewIssue[],
  comments: ReviewLineComment[],
  report: string,
): string {
  const missing = issues.filter((issue) => {
    const inline = comments.some(
      (comment) =>
        comment.path === issue.file &&
        comment.line === issue.line &&
        comment.body === issue.description &&
        normalizeReviewSeverity(comment.severity) === normalizeReviewSeverity(issue.severity),
    );
    return !inline && !report.includes(issue.description);
  });
  if (!missing.length) return report;
  const findings = missing.map((issue) => {
    const location = issue.line === undefined ? issue.file : `${issue.file}:${issue.line}`;
    return `- **[${normalizeReviewSeverity(issue.severity)}] ${location}**: ${issue.description}`;
  });
  return `${report.trimEnd()}\n\n## Additional findings\n\n${findings.join('\n\n')}\n`;
}
