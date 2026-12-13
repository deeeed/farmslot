import type { ReviewIssue } from '@farmslot/protocol';
import {
  assertReviewRecommendation,
  isReviewSeverity,
  type ReviewApprovalPolicy,
  ReviewApprovalPolicyError,
  type ReviewRecommendation,
  reviewRecommendation,
  type ReviewSeverity,
} from '@farmslot/protocol/review-approval-policy.cjs';

import { loadSlotVars } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { shellQuote } from '../core/tmux.js';

import {
  loadReviewApprovalPolicy,
  normalizeReviewRecommendation,
  reviewPolicyFindings,
  stricterReviewRecommendation,
} from './approval-policy.js';
import { parseReviewIssueBullets } from './issues.js';
import type { ReviewAgentResult } from './review-agent.js';

// ─── Read review output ───

interface StructuredReviewFeedbackCandidate {
  schemaVersion?: unknown;
  verdict?: unknown;
  issues?: unknown;
  recommendation?: unknown;
}

interface StructuredReviewIssueCandidate {
  file?: unknown;
  line?: unknown;
  description?: unknown;
  severity?: unknown;
}

/** Location of a finding that names no file; review history shows the same label. */
const GENERAL_FINDING_FILE = 'General finding';

function isValidStructuredIssue(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const { file, line, description, severity } = value as StructuredReviewIssueCandidate;
  const hasLine = line !== undefined && line !== null;
  // A body-only finding may concern no single file; a line always needs one.
  const validFile =
    file === undefined || file === null
      ? !hasLine
      : typeof file === 'string' && file.trim().length > 0;
  return (
    validFile &&
    (!hasLine || (typeof line === 'number' && Number.isInteger(line) && line > 0)) &&
    typeof description === 'string' &&
    description.trim().length > 0 &&
    (severity === undefined || isReviewSeverity(severity))
  );
}

export function parseStructuredReviewFeedback(
  raw: string,
  resultRelPath: string,
  policy?: Partial<ReviewApprovalPolicy>,
  additionalIssues?: ReviewIssue[],
  reviewRound?: number,
): ReviewAgentResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      verdict: 'issues',
      issues: [],
      incomplete: true,
      terminalInvalidReason: `${resultRelPath} is not valid JSON: ${(error as Error).message}`,
    };
  }
  if (!parsed || typeof parsed !== 'object') {
    return {
      verdict: 'issues',
      issues: [],
      incomplete: true,
      terminalInvalidReason: `${resultRelPath} must contain a JSON object`,
    };
  }
  const candidate = parsed as StructuredReviewFeedbackCandidate;
  const verdict =
    typeof candidate.verdict === 'string' ? candidate.verdict.trim().toLowerCase() : undefined;
  const issues = Array.isArray(candidate.issues) ? candidate.issues : null;
  const validIssues = issues?.every(isValidStructuredIssue) ?? false;
  if (
    candidate.schemaVersion !== 1 ||
    (verdict !== 'pass' && verdict !== 'issues') ||
    !validIssues ||
    (verdict === 'issues' && issues!.length === 0)
  ) {
    return {
      verdict: 'issues',
      issues: [],
      incomplete: true,
      terminalInvalidReason:
        `${resultRelPath} must match schemaVersion 1 with a valid issues array and verdict pass or issues; ` +
        'an issues verdict requires at least one { file?, line?, description, severity } entry, and a line requires its file',
    };
  }
  const normalizedIssues = (issues as StructuredReviewIssueCandidate[]).map((issue) => ({
    file: typeof issue.file === 'string' ? issue.file : GENERAL_FINDING_FILE,
    ...(typeof issue.line === 'number' ? { line: issue.line } : {}),
    description: issue.description as string,
    ...(issue.severity !== undefined ? { severity: issue.severity as ReviewSeverity } : {}),
  }));
  try {
    const findings = [
      ...normalizedIssues,
      ...(additionalIssues ?? []).filter(
        (issue) =>
          !normalizedIssues.some(
            (existing) =>
              existing.file === issue.file &&
              existing.line === issue.line &&
              existing.description === issue.description &&
              existing.severity === issue.severity,
          ),
      ),
    ];
    // The task's round-3+ rule keeps minor/nit follow-ups visible but non-blocking.
    // Only gateway-owned admission metadata supplies the round, never result JSON.
    const { blocking: blockingFindings, advisoriesOnly } = reviewPolicyFindings(
      findings,
      reviewRound,
    );
    const required = reviewRecommendation(blockingFindings, policy);
    if (advisoriesOnly) {
      if (
        candidate.recommendation !== undefined &&
        !normalizeReviewRecommendation(candidate.recommendation)
      )
        throw new Error('Review recommendation must be APPROVE, COMMENT or REQUEST_CHANGES');
      return {
        verdict: 'pass',
        issues: normalizedIssues,
        recommendation: 'APPROVE',
        ...(verdict !== 'pass' ||
        (candidate.recommendation !== undefined && candidate.recommendation !== 'APPROVE')
          ? {
              recommendationCorrection: {
                verdict,
                ...(candidate.recommendation === undefined
                  ? {}
                  : { recommendation: String(candidate.recommendation) }),
                read: 'APPROVE',
              },
            }
          : {}),
      };
    }
    try {
      const recommendation =
        candidate.recommendation === undefined
          ? required
          : assertReviewRecommendation(blockingFindings, candidate.recommendation, policy);
      if ((verdict === 'pass') !== (required === 'APPROVE'))
        throw new ReviewApprovalPolicyError(required);
      return {
        verdict,
        issues: normalizedIssues,
        ...(candidate.recommendation !== undefined || additionalIssues !== undefined
          ? { recommendation }
          : {}),
      };
    } catch (conflict) {
      // A reviewer whose verdict or recommendation conflicts with its own findings (ba397e2c:
      // pass and APPROVE with 3 minor findings) is read at the strictest of what the policy
      // requires, what it recommended and, for an issues verdict, COMMENT. That never approves
      // a finding, and the run continues on a valid issues result instead of stranding. Line
      // comments from elsewhere (additionalIssues) still refuse: that is how a stale gate's
      // approval is withdrawn.
      if (!(conflict instanceof ReviewApprovalPolicyError) || additionalIssues !== undefined)
        throw conflict;
      const stated = normalizeReviewRecommendation(candidate.recommendation);
      const floors: Array<ReviewRecommendation | null> = [
        stated,
        verdict === 'issues' ? 'COMMENT' : null,
      ];
      const read = floors.reduce<ReviewRecommendation>(
        (strictest, next) => (next ? stricterReviewRecommendation(strictest, next) : strictest),
        required,
      );
      if (read === 'APPROVE' || !normalizedIssues.length) throw conflict;
      return {
        verdict: 'issues',
        issues: normalizedIssues,
        recommendation: read,
        recommendationCorrection: {
          verdict,
          ...(candidate.recommendation === undefined
            ? {}
            : { recommendation: String(candidate.recommendation) }),
          read,
        },
      };
    }
  } catch (error) {
    return {
      verdict: 'issues',
      issues: [],
      incomplete: true,
      ...(error instanceof ReviewApprovalPolicyError
        ? { recommendation: error.recommendation }
        : {}),
      terminalInvalidReason: `${resultRelPath}: ${(error as Error).message}`,
    };
  }
}

/** Once per reviewer completion: the reviewer's own words, and how the policy read them. */
export function logRecommendationCorrection(reviewerId: string, feedback: ReviewAgentResult): void {
  const correction = feedback.recommendationCorrection;
  if (!correction) return;
  console.warn(
    `[review] ${reviewerId}: verdict ${correction.verdict}${correction.recommendation === undefined ? '' : ` / ${correction.recommendation}`} conflicts with its findings; read as ${feedback.verdict} / ${correction.read}`,
  );
}

export async function readReviewFeedback(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  taskDir: string,
  feedbackRelPath = 'artifacts/review-feedback.md',
  resultRelPath?: string | null,
  reviewRound?: number,
): Promise<ReviewAgentResult> {
  if (resultRelPath) {
    const resultPath = `${vars.remoteRepo}/${taskDir}/${resultRelPath}`;
    const result = await execOnSlot(vars, `cat ${shellQuote(resultPath)} 2>/dev/null`);
    const raw = result.stdout.trim();
    if (!raw) {
      return {
        verdict: 'issues',
        issues: [],
        incomplete: true,
        terminalInvalidReason:
          result.exitCode === 0 ? `${resultRelPath} is empty` : `${resultRelPath} is missing`,
      };
    }
    return parseStructuredReviewFeedback(
      raw,
      resultRelPath,
      await loadReviewApprovalPolicy(vars.projectName),
      undefined,
      reviewRound,
    );
  }

  const feedbackPath = `${vars.remoteRepo}/${taskDir}/${feedbackRelPath}`;
  try {
    const content = (
      await execOnSlot(vars, `cat ${shellQuote(feedbackPath)} 2>/dev/null`)
    ).stdout.trim();
    if (!content) {
      console.warn(`[review] ${feedbackRelPath} is empty or missing — agent did not complete`);
      return { verdict: 'pass', issues: [], incomplete: true };
    }

    // Parse verdict
    const verdictMatch = content.match(/##\s*Verdict:\s*(PASS|ISSUES)/i);
    if (!verdictMatch) {
      console.warn(
        `[review] ${feedbackRelPath} has no PASS or ISSUES verdict — treating as incomplete`,
      );
      return { verdict: 'pass', issues: [], incomplete: true };
    }
    const verdict = verdictMatch[1]?.toUpperCase() === 'ISSUES' ? 'issues' : 'pass';

    // Parse issues
    let issues: ReviewIssue[] = [];
    if (verdict === 'issues') {
      issues = parseReviewIssueBullets(content);
    }

    if (verdict === 'issues' && issues.length === 0) {
      // Parser invariant: ISSUES verdict implies at least one bullet. If the agent wrote
      // ISSUES but the bullets didn't match the expected `- **file:line** — desc` shape,
      // demote to pass-equivalent so the retry loop's `result.issues.length > 0` guard
      // (line 271) doesn't silently exit with empty-issues.
      console.warn(`[review] verdict=ISSUES but no issue bullets parsed — treating as incomplete`);
      return { verdict: 'pass', issues: [], incomplete: true };
    }

    return { verdict, issues };
  } catch (err) {
    // Re-throw parsing/code errors — only the empty-content check above should
    // produce an incomplete result. Swallowing here masks real failures.
    throw new Error(`Failed to parse ${feedbackRelPath}: ${(err as Error).message}`);
  }
}
