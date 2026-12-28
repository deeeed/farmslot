// run-completion/pr-publication.ts — PR comment, title, and ready-state mutations.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type FlowType,
  type InheritedAcceptanceProvenance,
  modelsMatch,
  type ReadyGatePrPackage,
  type Run,
} from '@farmslot/protocol';
import { formatDuration as formatDurationShared } from '@farmslot/protocol/format';
import { resolveLocalGitHubAccountForWrite } from '@farmslot/protocol/node/github-account-routing';

import { isConventionalCommitSubject } from '../../../../scripts/quality/conventional-subject.mjs';
import { loadProjectVars } from '../core/config.js';
import { github } from '../integrations/github-client.js';
import { formatPrTitleSuffix } from '../tasks/writer.js';

import { stripIssueBracketTag } from './draft-pr.js';
import { lowercaseLeadingTitleWord } from './pr-title.js';
import { localPrBodyPathResidues } from './publication-artifacts.js';
import { assertPublicationTextSafe, PublicationSecretError } from './publication-secrets.js';

// ─── PR comment ───

export function prCommentIdentityMarker(runId: string): string {
  return `<!-- farmslot-run:${runId} -->`;
}

export function prCommentBelongsToRun(body: string, runId: string): boolean {
  if (body.includes(prCommentIdentityMarker(runId))) return true;
  const looksLikeLegacyAutomatedComment =
    body.includes('## Automated') || body.includes('<summary>Worker report</summary>');
  return looksLikeLegacyAutomatedComment && body.includes(runId.slice(0, 8));
}

interface PrCommentMatch {
  body: string;
  id?: number;
}

/** This run's comment among a PR's issue comments, as the REST list returns them. */
function findRunPrCommentInArray(
  comments: Array<{ id?: unknown; body?: unknown }>,
  runId: string,
  requireId = false,
): PrCommentMatch | undefined {
  for (const item of comments) {
    const body = typeof item.body === 'string' ? item.body : undefined;
    if (!body || !prCommentBelongsToRun(body, runId)) continue;
    const id =
      typeof item.id === 'number' && Number.isSafeInteger(item.id) && item.id > 0
        ? item.id
        : undefined;
    if (requireId && !id) throw new Error('Existing run comment has no usable identity');
    return { body, id };
  }
  return undefined;
}

export function shouldPostWorkerReportComment(
  flowType: FlowType,
  reportArtifactName: string | undefined,
  enabled = false,
): boolean {
  // Worker reports can contain internal run metadata (runner/model, token
  // usage, and cost), so projects must opt in before any report reaches a PR.
  if (!enabled) return false;
  // dev/fix-bug use pr-description.md as their sole outcome artifact. It is
  // published as the PR body, so reposting it as a comment duplicates the
  // content and can expose local evidence paths before body post-processing.
  return !(
    (flowType === 'dev' || flowType === 'fix-bug') &&
    reportArtifactName === 'pr-description.md'
  );
}

function formatDuration(ms: number | undefined): string {
  return formatDurationShared(ms, { style: 'rounded-minutes', emptyFallback: '?' });
}

async function buildPRCommentHardcoded(
  run: Run,
  report: string | null,
  workflowMmd: string | null,
): Promise<string> {
  const durationMin = formatDuration(run.metrics.durationMs);

  const sections: string[] = [
    `## Automated ${run.flowType} run — ${run.ticketOrPr}`,
    '',
    '| Metric | Value |',
    '|---|---|',
    `| Run | \`${run.id.slice(0, 8)}\` |`,
    `| Duration | ${durationMin} |`,
    `| Model | ${run.metrics.runner ?? 'unknown'}/${run.metrics.model ?? 'unknown'} |`,
    `| Nudges | ${run.metrics.nudgeCount} |`,
  ];

  if (run.grade) {
    sections.push(`| Difficulty | ${run.grade.difficulty} (${run.grade.score ?? '-'}/10) |`);
    sections.push(`| Grade rationale | ${run.grade.rationale} |`);
  }

  if (run.metrics.costEstimate) {
    sections.push(`| Cost estimate | $${run.metrics.costEstimate.toFixed(2)} |`);
  }
  if (run.metrics.sessionTurns) {
    const tokenParts: string[] = [];
    if (run.metrics.sessionInputTokens)
      tokenParts.push(`in=${run.metrics.sessionInputTokens.toLocaleString()}`);
    if (run.metrics.sessionOutputTokens)
      tokenParts.push(`out=${run.metrics.sessionOutputTokens.toLocaleString()}`);
    if (run.metrics.sessionCacheRead)
      tokenParts.push(`cache-read=${run.metrics.sessionCacheRead.toLocaleString()}`);
    if (run.metrics.sessionCacheCreation)
      tokenParts.push(`cache-write=${run.metrics.sessionCacheCreation.toLocaleString()}`);
    sections.push(`| Session | ${run.metrics.sessionTurns} turns · ${tokenParts.join(' · ')} |`);
  }
  if (run.metrics.actualModel && !modelsMatch(run.metrics.model, run.metrics.actualModel)) {
    sections.push(
      `| Model drift | dispatched \`${run.metrics.model ?? '?'}\`, ran \`${run.metrics.actualModel}\` |`,
    );
  }

  if (report) {
    sections.push('', '<details><summary>Worker report</summary>', '', report, '', '</details>');
  }

  if (workflowMmd) {
    sections.push(
      '',
      '<details><summary>Recipe workflow diagram</summary>',
      '',
      '```mermaid',
      workflowMmd,
      '```',
      '',
      '</details>',
    );
  }

  return sections.join('\n');
}

async function buildPRComment(
  run: Run,
  report: string | null,
  workflowMmd: string | null,
): Promise<string> {
  const { loadPromptTemplate } = await import('../core/prompt-templates.js');

  const template = await loadPromptTemplate(run.project, 'pr-comment.md', {
    RUN_ID: run.id.slice(0, 8),
    FLOW_TYPE: run.flowType,
    TICKET: run.ticketOrPr,
    DURATION: formatDuration(run.metrics.durationMs),
    MODEL: run.metrics.model ?? 'unknown',
    RUNNER: run.metrics.runner ?? 'claude',
    NUDGE_COUNT: String(run.metrics.nudgeCount ?? 0),
    GRADE_DIFFICULTY: run.grade?.difficulty ?? 'ungraded',
    GRADE_SCORE: String(run.grade?.score ?? '-'),
    GRADE_RATIONALE: run.grade?.rationale ?? '',
    COST: run.metrics.costEstimate?.toFixed(4) ?? 'unknown',
    WORKER_REPORT: report ?? 'No report available.',
    WORKFLOW_DIAGRAM: workflowMmd ?? '',
  });

  if (!template) return buildPRCommentHardcoded(run, report, workflowMmd);

  await assertPublicationTextSafe(template);
  try {
    const { callLLM } = await import('../llm/index.js');
    const { getLLMConfig } = await import('../llm/config.js');
    const cfg = getLLMConfig();
    const result = await callLLM({
      systemPrompt: template,
      userPrompt: 'Generate the PR comment.',
      model: cfg.intelligenceModel,
      provider: cfg.defaultProvider,
    });
    await assertPublicationTextSafe(result.text);
    if (result.text.length > 50 && result.text.length < 10000) {
      return result.text;
    }
    console.warn(
      `[run-completion] LLM pr-comment output out of bounds (${result.text.length} chars), using hardcoded`,
    );
  } catch (err) {
    if (err instanceof PublicationSecretError) throw err;
    console.warn(
      `[run-completion] LLM pr-comment failed, using hardcoded: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return buildPRCommentHardcoded(run, report, workflowMmd);
}

export async function postPRComment(
  run: Run,
  report: string | null,
  ciRepo: string,
  prNumber: number,
  options: {
    failOnError?: boolean;
    inheritedAcceptance?: InheritedAcceptanceProvenance;
  } = {},
): Promise<boolean> {
  const strict = options.failOnError || Boolean(options.inheritedAcceptance);
  // Defensive short-circuit — callers already gate on a non-empty report,
  // but this catches any future caller that forgets so we never post a
  // comment whose Worker report section is literally "No report available.".
  if ((!report || report.trim().length === 0) && !options.inheritedAcceptance) {
    console.log(
      `[run-completion] postPRComment refused for ${run.id.slice(0, 8)}: report=${report ? 'empty' : 'null'}`,
    );
    return false;
  }
  try {
    // Read workflow diagram if present
    let workflowMmd: string | null = null;
    if (report && run.taskFile) {
      const mmdPath = path.join(path.dirname(run.taskFile), 'artifacts', 'workflow.mmd');
      if (existsSync(mmdPath)) {
        try {
          workflowMmd = (await readFile(mmdPath, 'utf-8')).trim();
        } catch (err) {
          if (strict) throw err;
          console.warn(
            `[run-completion] workflow diagram read failed: ${err instanceof Error ? err.message : String(err).slice(0, 200)}`,
          );
        }
      }
    }

    await assertPublicationTextSafe(report ?? '', workflowMmd ?? '');
    let generatedComment = report?.trim() ? await buildPRComment(run, report, workflowMmd) : '';
    let inheritedText: string | undefined;
    if (options.inheritedAcceptance) {
      const { inheritedAcceptanceMarkdown } = await import('./inherited-acceptance.js');
      inheritedText = inheritedAcceptanceMarkdown(options.inheritedAcceptance);
      generatedComment = [generatedComment, inheritedText].filter(Boolean).join('\n\n');
    }
    await assertPublicationTextSafe(generatedComment);
    const identityMarker = prCommentIdentityMarker(run.id);
    const comment = generatedComment.includes(identityMarker)
      ? generatedComment
      : `${identityMarker}\n${generatedComment}`;
    const localResidues = localPrBodyPathResidues(comment);
    if (localResidues.length > 0) {
      const message = `PR comment still contains local artifact path(s): ${localResidues.join(', ')}`;
      if (strict) throw new Error(message);
      console.warn(`[run-completion] skipping PR comment: ${message}`);
      return false;
    }

    // A replay after posting must be idempotent for this run, while a distinct
    // run on the same PR may still publish its own report.
    try {
      const existingComments = await github.rest<Array<{ id: number; body: string }>>(
        'GET',
        `repos/${ciRepo}/issues/${prNumber}/comments`,
        { paginate: true },
      );
      if (options.inheritedAcceptance) {
        const previous = findRunPrCommentInArray(existingComments, run.id, true);
        if (previous) {
          if (!previous.body.includes(inheritedText!)) {
            const updated = `${previous.body}\n\n${inheritedText}`;
            await assertPublicationTextSafe(updated);
            await github.rest<unknown>('PATCH', `repos/${ciRepo}/issues/comments/${previous.id}`, {
              body: { body: updated },
              force: true,
            });
          }
          return true;
        }
      }
      const alreadyPosted = Boolean(findRunPrCommentInArray(existingComments, run.id));
      if (alreadyPosted) {
        console.log(`[run-completion] comment already posted for run ${run.id.slice(0, 8)}`);
        return true;
      }
    } catch (err) {
      if (strict) throw err;
      console.warn(
        `[run-completion] bot comment dedup check failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    await github.prComment(ciRepo, prNumber, comment, { force: true });
    console.log(`[run-completion] posted comment on PR #${prNumber}`);
    return true;
  } catch (err) {
    if (err instanceof PublicationSecretError) throw err;
    if (strict) throw err;
    console.warn(
      `[run-completion] PR comment failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

// ─── PR title ───

export async function updatePRTitle(run: Run, ciRepo: string, prNumber: number): Promise<void> {
  if (!run.ticketData?.title) return;

  const pv = await loadProjectVars(run.project).catch(() => null);

  // A ticket title that is already conventional is the published title. The
  // flow prefix is only for a title that is not. A configured suffix stays.
  const rawTitle = run.ticketData.title.trim();
  const titleSuffix = formatPrTitleSuffix(pv?.projectJson.ci?.pr_title_suffix);
  let newTitle: string;
  if (isConventionalCommitSubject(rawTitle)) {
    newTitle = `${rawTitle}${titleSuffix}`;
  } else {
    const commitType =
      run.flowType === 'fix-bug' ? 'fix' : run.flowType === 'dev' ? 'feat' : 'chore';
    const scope = pv?.projectJson.ci?.default_scope || '';
    const scopePart = scope ? `(${scope})` : '';
    const desc = lowercaseLeadingTitleWord(stripIssueBracketTag(rawTitle)).replace(/\.$/, '');
    if (!desc) return;
    newTitle = `${commitType}${scopePart}: ${desc}${titleSuffix}`;
  }
  await assertPublicationTextSafe(newTitle);

  try {
    // Check current title — only update if it looks like a ticket ID
    const prView = await github.prView(ciRepo, prNumber, ['title']);
    const current = (prView.title as string | undefined) ?? '';
    // Update if current title contains just the ticket ID (e.g. "fix(perps): PROJ-2418")
    const ticketId = run.ticketOrPr.toUpperCase();
    if (current.includes(ticketId) && !current.includes(run.ticketData.title.slice(0, 20))) {
      await github.prEdit(ciRepo, prNumber, { title: newTitle }, { force: true });
      console.log(`[run-completion] updated PR #${prNumber} title: ${newTitle}`);
    }
  } catch (err) {
    console.warn(
      `[run-completion] PR title update failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ─── Mark PR ready for review ───

export type PrReadyResult = 'marked-ready' | 'already-ready' | 'merged';

interface PrLifecycle {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  mergedAt: string | null;
}

export function resolvePrReadyAction(pr: PrLifecycle): PrReadyResult | 'closed' | 'mark-ready' {
  if (pr.state === 'MERGED' || pr.mergedAt) return 'merged';
  if (pr.state === 'CLOSED') return 'closed';
  return pr.isDraft ? 'mark-ready' : 'already-ready';
}

export async function markPRReady(ciRepo: string, prNumber: number): Promise<PrReadyResult> {
  const prData = await github.prView(ciRepo, prNumber, ['state', 'isDraft', 'mergedAt']);
  const rawState = String(prData.state ?? '');
  const lifecycle: PrLifecycle = {
    state:
      rawState === 'OPEN' || rawState === 'CLOSED' || rawState === 'MERGED' ? rawState : 'OPEN',
    isDraft: Boolean(prData.isDraft),
    mergedAt: prData.mergedAt != null ? String(prData.mergedAt) : null,
  };
  const action = resolvePrReadyAction(lifecycle);
  if (action === 'merged') {
    console.log(`[run-completion] PR #${prNumber} is already merged`);
    return action;
  }
  if (action === 'already-ready') {
    console.log(`[run-completion] PR #${prNumber} is already ready for review`);
    return action;
  }
  if (action === 'closed') {
    throw new Error(`PR #${prNumber} is closed without merging; it cannot be published`);
  }
  await github.prReady(ciRepo, prNumber, { force: true });
  console.log(`[run-completion] marked PR #${prNumber} as ready for review`);
  return 'marked-ready';
}

/**
 * The repository a run publishes to must be configured and have a mapped GitHub account. Checked
 * before any evidence upload or push, so a refusal publishes nothing.
 */
export function assertPublicationRepository(repo: string | null): asserts repo is string {
  if (!repo) throw new Error('no ci.repo configured');
  resolveLocalGitHubAccountForWrite(repo);
}

/** Placeholder title and body of a draft whose final text is not published yet. */
export function pendingPublicationTitle(prPackage: ReadyGatePrPackage): string {
  return `chore: prepare farmslot publication ${prPackage.id}`;
}

export function pendingPublicationBody(prPackage: ReadyGatePrPackage): string {
  return [
    '## Summary',
    `Farmslot is preparing publication package ${prPackage.id}.`,
    '',
    'Validated evidence links have not been finalized yet. Farmslot will replace this placeholder before publication is marked ready.',
  ].join('\n');
}
