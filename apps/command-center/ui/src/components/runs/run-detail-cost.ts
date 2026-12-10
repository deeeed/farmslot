import { html, nothing } from 'lit';

import {
  type LiveSessionUsage,
  observedReviewSessionContinuity,
  reviewChainForRun,
  type Run,
  type RunnerSessionUsage,
} from '@farmslot/protocol';
import {
  reviewChainCostView,
  runCostSummary,
  runCostSummaryForRun,
} from '@farmslot/review-dispatch';

import { formatUsageCost } from '../../utils/review-gate-display.js';

import { formatDuration } from './run-utils.js';

export {
  priorRunSessions,
  reviewRoundCosts,
  runCostBreakdown,
  runCostReceipts,
} from '@farmslot/review-dispatch';

export function renderRunCost(
  input: Run | readonly RunnerSessionUsage[],
  legacyEstimate?: number | null,
  priorSessions?: ReadonlySet<string>,
  estimatePhase: 'Implementation' | 'Review' = 'Implementation',
  liveSessionUsage?: Readonly<Record<string, LiveSessionUsage>>,
) {
  const cost =
    'metrics' in input
      ? runCostSummaryForRun(input)
      : runCostSummary(input, legacyEstimate, priorSessions, estimatePhase, liveSessionUsage);
  if (!cost) return nothing;
  return html`<section class="meta-item run-cost" aria-label="Run cost" data-testid="run-cost">
    <div class="run-cost-heading">
      <strong>${cost.subtotal}</strong>
      ${cost.chainTotal
        ? html`<span class="meta-label run-cost-chain-total" data-testid="run-cost-chain-total"
            >${cost.chainTotal}</span
          >`
        : nothing}
      ${cost.liveBadge && cost.liveBadge !== cost.subtotal
        ? html`<span class="run-cost-live" data-testid="run-cost-live" style="font-weight:600"
            >${cost.liveBadge}</span
          >`
        : nothing}
      ${cost.liveUnavailable
        ? html`<span
            class="meta-label run-cost-unavailable"
            data-testid="run-cost-unavailable"
            title=${cost.liveUnavailable}
            >${cost.liveUnavailable}</span
          >`
        : nothing}
      <span class="meta-label">${cost.coverage}</span>
      ${cost.estimate ? html`<span class="meta-label">${cost.estimate}</span>` : nothing}
    </div>
    ${cost.phases.length
      ? html`<dl class="run-cost-phases">
          ${cost.phases.map(
            ({ phase, label, detail }) =>
              html`<div data-phase=${phase}>
                <dt class="meta-label">${phase}</dt>
                <dd>${label}${detail ? html`<small> · ${detail}</small>` : nothing}</dd>
              </div>`,
          )}
        </dl>`
      : nothing}
  </section>`;
}

export function renderReviewChain(run: Run): unknown {
  const chain = reviewChainForRun(run);
  if (chain.length === 0) return nothing;
  const chainCost = reviewChainCostView(chain, formatUsageCost);
  const title = `Review chain · ${chain.length} generation(s)${chainCost.totalLabel ? ` · ${chainCost.totalLabel}` : ''}`;
  return html`
    <section class="review-chain" aria-label="Review chain">
      <div class="review-chain-title">${title}</div>
      <div class="review-chain-grid">
        ${chain.map((entry) => {
          const range = `${entry.baseSha?.slice(0, 8) ?? 'base'} → ${entry.headSha?.slice(0, 8) ?? 'pending'}`;
          const continuity = observedReviewSessionContinuity(entry);
          const cumulative = chainCost.formatEntryChainTotal(entry);
          const costTitle =
            entry.mode === 'warm' ? 'Incremental generation cost' : 'Recorded generation cost';
          const costText = `${chainCost.formatEntryCost(entry)}${cumulative ? ` (${cumulative})` : ''}`;
          return html`
            <a class="review-chain-row" href=${`#run/${entry.runId}`}>
              <span class="review-chain-generation">G${entry.generation}</span>
              <span title=${`${entry.repository}#${entry.prNumber}`}>${range}</span>
              <span class="review-chain-execution">
                <span>${entry.runner ?? 'Unknown runner'} / ${entry.model ?? 'default'}</span>
                <span class="review-chain-metrics">
                  <span title="Recorded generation duration"
                    >${entry.durationMs == null
                      ? 'Time unavailable'
                      : formatDuration(entry.durationMs)}</span
                  >
                  ·
                  <span title=${costTitle}>${costText}</span>
                </span>
              </span>
              <span>${entry.mode.toUpperCase()} · ${entry.validationDepth}</span>
              <span
                >${entry.verdict} ·
                ${entry.unresolvedCount == null
                  ? 'unresolved pending'
                  : `${entry.unresolvedCount} unresolved`}</span
              >
              <span class="review-chain-session ${continuity}">${continuity}</span>
            </a>
          `;
        })}
      </div>
    </section>
  `;
}
