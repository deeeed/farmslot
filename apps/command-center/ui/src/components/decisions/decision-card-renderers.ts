// The parts of a decision card that only read the decision.
import { html, nothing } from 'lit';

import type {
  DecisionAction,
  DecisionType,
  LearningsDraftPayload,
  PendingDecision,
  RunMeta,
} from '@farmslot/protocol';
import { isResultDecision } from '@farmslot/review-dispatch';

import { colors } from '../../styles/theme-tokens.js';
import { renderFeedbackCandidates } from '../runs/family-observability-retrospective-renderers.js';
import { flowColor, flowLabel } from '../runs/run-utils.js';

export function typeColor(type: DecisionType | string): string {
  switch (type) {
    case 'engine_learnings_draft':
      return '#06b6d4';
    case 'collision_check':
      return colors.statusWarn;
    case 'plan_confirmation':
      return colors.accent;
    case 'retrospective':
      return '#8b5cf6';
    case 'review_posting':
      return '#06b6d4';
    case 'blocked_alert':
      return colors.statusFail;
    case 'review_comments':
      return colors.statusWarn;
    case 'ci_ci_timeout':
      return colors.statusWarn;
    case 'ci_ci_failed':
      return colors.statusFail;
    case 'ci_merge_conflict':
      return colors.statusFail;
    case 'ci_review_comments':
      return colors.statusWarn;
    case 'ci_review_comments_early':
      return colors.statusWarn;
    case 'improvement':
      return '#22d3ee';
    default:
      return colors.statusUnknown;
  }
}

export function actionStyle(style: DecisionAction['style']): string {
  switch (style) {
    case 'primary':
      return `background:${colors.accent}; color:#fff; border-color:${colors.accent};`;
    case 'danger':
      return `background:${colors.statusFail}22; color:${colors.statusFail}; border-color:${colors.statusFail}44;`;
    default:
      return `background:${colors.bgCard}; color:${colors.textPrimary}; border-color:#2a2a44;`;
  }
}

export function renderLearningsDraftCard(d: PendingDecision) {
  const payload = d.payload as LearningsDraftPayload | undefined;
  if (!payload || payload.kind !== 'learnings-draft') return nothing;
  return html`
    ${payload.destination
      ? html`<div class="improvement-rationale" data-testid="learnings-destination">
          Canonical destination: <code>${payload.destination.repo}</code> ·
          <code>${payload.destination.path}</code>
          <span style="opacity:0.7">(from ${payload.destination.source})</span>
        </div>`
      : nothing}
    ${payload.drafts.map(
      (draft) => html`
        <div class="improvement-rationale">
          <strong>${draft.id}</strong> →
          <code>${draft.targetRepo ? `${draft.targetRepo}:` : ''}${draft.targetPath}</code>
          <div><em>Symptom:</em> ${draft.symptom}</div>
          <div><em>Cause:</em> ${draft.cause}</div>
          <div><em>Action:</em> ${draft.action}</div>
          <div style="opacity:0.7" title=${draft.sourceEntry}>
            source: ${draft.sourceEntry.slice(0, 220)}
          </div>
        </div>
      `,
    )}
    ${payload.holds.map(
      (hold) => html`
        <div class="improvement-rationale" style="border-left-color:${colors.statusWarn};">
          <strong>Held:</strong> ${hold.reason}
          <div style="opacity:0.7" title=${hold.entry}>${hold.entry.slice(0, 220)}</div>
        </div>
      `,
    )}
    ${renderFeedbackCandidates(payload.feedbackCandidates, undefined)}
    ${payload.receipt
      ? html`<div class="improvement-rationale" style="opacity:0.8">
          Inbox receipt:
          ${payload.receipt.status === 'appended'
            ? `appended for package ${payload.receipt.packageId}`
            : payload.receipt.status === 'already-processed'
              ? `already processed (${payload.receipt.packageId})`
              : `skipped — ${payload.receipt.reason}`}
        </div>`
      : nothing}
  `;
}

/** The screen that owns this decision, when it has one beyond the inbox. */
export function decisionWorkspaceLink(d: PendingDecision): { href: string; label: string } | null {
  const kind = (d.payload as { kind?: string } | undefined)?.kind;
  const context = d.context as { kind?: string; route?: string } | undefined;
  if (context?.kind === 'roadmap-promotion' && context.route) {
    return { href: context.route, label: 'Open roadmap item' };
  }
  if (isResultDecision(d) && d.runMeta?.runId) {
    return { href: `#run/${d.runMeta.runId}`, label: 'Open decision' };
  }
  if ((kind === 'review' || kind === 'ready') && d.runMeta?.runId) {
    return {
      href: `#run/${d.runMeta.runId}`,
      label: kind === 'review' ? 'Open review screen' : 'Open ready screen',
    };
  }
  if (kind === 'retrospective' && d.runMeta?.familyId && d.runMeta?.runId) {
    return {
      href: `#family/${d.runMeta.familyId}?run=${encodeURIComponent(d.runMeta.runId)}`,
      label: 'Open retrospective',
    };
  }
  return null;
}

function prUrl(meta: RunMeta): string | null {
  // ticketOrPr like "example-org/example-mobile#28072" or just "#28072"
  const t = meta.ticketOrPr;
  if (!t) return null;
  const full = t.match(/^([^#]+)#(\d+)$/);
  if (full) return `https://github.com/${full[1]}/pull/${full[2]}`;
  const short = t.match(/^#(\d+)$/);
  if (short && meta.prNumber) return null; // no repo info
  return null;
}

export function renderDecisionChecks(d: PendingDecision) {
  const checks = (d.context as Record<string, unknown>)?.checks as
    | Array<{ name: string; status: string }>
    | undefined;
  if (!checks?.length) return nothing;
  const failed = checks.filter((c) => c.status === 'fail');
  const pending = checks.filter((c) => c.status === 'pending');
  const items = [
    ...failed.map((c) => ({ name: c.name, color: colors.statusFail })),
    ...pending.map((c) => ({ name: c.name, color: colors.statusWarn })),
  ];
  if (!items.length) return nothing;
  return html`
    <div class="check-list">
      ${items.map(
        (i) => html`
          <div class="check-item">
            <span class="check-dot" style="background:${i.color}"></span>
            <span class="check-name">${i.name}</span>
          </div>
        `,
      )}
    </div>
  `;
}

export function renderDecisionMeta(meta: RunMeta) {
  const fc = flowColor(meta.flowType);
  const href = prUrl(meta);
  const prLabel = meta.prNumber ? `PR #${meta.prNumber}` : null;
  const runner = [meta.runner, meta.model].filter(Boolean).join('/');

  return html`
    <div class="decision-meta">
      <span class="meta-flow" style="background:${fc}22; color:${fc}"
        >${flowLabel(meta.flowType)}</span
      >
      ${prLabel
        ? href
          ? html`<a class="meta-pr" href=${href} target="_blank" rel="noopener">${prLabel}</a>`
          : html`<span class="meta-pr">${prLabel}</span>`
        : nothing}
      ${meta.branch
        ? html`<span class="meta-sep">·</span><span class="meta-branch">${meta.branch}</span>`
        : nothing}
      ${runner
        ? html`<span class="meta-sep">·</span><span class="meta-runner">${runner}</span>`
        : nothing}
      <a class="meta-view-run" href="#run/${meta.runId}">View run →</a>
    </div>
  `;
}
