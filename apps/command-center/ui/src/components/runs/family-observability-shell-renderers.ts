import { html, nothing, type TemplateResult } from 'lit';

import type {
  FamilyObservabilityRunSummary,
  FamilyObservabilitySnapshot,
  PRStatus,
} from '@farmslot/protocol';
import {
  evalFamilyIdentityView,
  githubPullUrl,
  parseGitHubRef,
  shortFamilyId,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

import { familyOriginLabel, prStateColor } from './family-observability-display-model.js';
import { familyTicketUrl } from './family-observability-link-model.js';
import {
  familyCostMetricLabel,
  familyTokenMetricLabel,
  resolveFamilyTokenSummary,
} from './family-observability-token-model.js';
import { summarizeUsage } from './family-observability-usage-model.js';
import { usageCost } from './family-observability-usage-renderers.js';

interface FamilyTopbarRenderOptions {
  snapshot: FamilyObservabilitySnapshot;
  selectedRun: FamilyObservabilityRunSummary | null;
  prs: PRStatus[];
  reportLoading: boolean;
  commandsReady?: boolean;
  renderConvergedPill: () => TemplateResult | typeof nothing;
  onBackToRuns: () => void;
  onGenerateReport: () => void;
}

interface FamilyMetricsRenderOptions {
  snapshot: FamilyObservabilitySnapshot;
  renderFamilyDiffLink: (snapshot: FamilyObservabilitySnapshot) => TemplateResult | typeof nothing;
}

export function renderFamilyTopbar(options: FamilyTopbarRenderOptions): TemplateResult {
  const { snapshot, selectedRun } = options;
  // A family of eval trials leads with its source; its own ticket is a generated id.
  const source = evalFamilyIdentityView(snapshot.runs);
  const ticketUrl = familyTicketUrl(snapshot.familyRootTicketOrPr, snapshot.runs, selectedRun);
  const prNumber = snapshot.runs.find((run) => run.prNumber != null)?.prNumber ?? null;
  const pr = prNumber == null ? null : (options.prs.find((entry) => entry.pr === prNumber) ?? null);
  const repoFromTicket = snapshot.runs
    .map((run) => parseGitHubRef(run.ticketOrPr)?.repo)
    .find(Boolean);
  const repo = pr?.repo ?? repoFromTicket ?? null;
  const prUrl = prNumber != null && repo ? githubPullUrl({ repo, number: prNumber }) : null;
  const stateColor = pr ? prStateColor(pr.prState) : colors.textMuted;
  const stateLabel = pr ? pr.prState.toLowerCase() : 'unknown';

  return html`
    <div class="back" @click=${options.onBackToRuns}>&lt; Back to runs</div>
    <div class="topbar">
      <div>
        <div class="eyebrow">Retrospective</div>
        <h2>
          ${source
            ? source.title
            : ticketUrl
              ? html`<a
                  class="ticket-link"
                  href=${ticketUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  >${snapshot.familyRootTicketOrPr}</a
                >`
              : html`${snapshot.familyRootTicketOrPr}`}
          ${options.renderConvergedPill()}
        </h2>
        <div class="summary">${source ? snapshot.familyRootTicketOrPr : snapshot.summary}</div>
      </div>
      <div class="top-actions">
        ${prNumber == null
          ? nothing
          : html`
              <a
                class="action-link"
                href=${prUrl ?? '#'}
                target=${prUrl ? '_blank' : '_self'}
                rel=${prUrl ? 'noopener noreferrer' : ''}
                title=${pr?.mergeState ? `merge: ${pr.mergeState.replace(/_/g, ' ')}` : stateLabel}
              >
                PR #${prNumber}
                <span
                  class="badge status"
                  style=${`border-color:${stateColor}; color:${stateColor}; font-size:9px; padding:1px 5px; margin-left:4px`}
                  >${stateLabel}</span
                >
              </a>
            `}
        ${selectedRun && selectedRun.runId !== snapshot.latestRunId
          ? html`<a class="action-link" href=${`#run/${selectedRun.runId}`}
              >Open selected run · ${selectedRun.runId.slice(0, 8)}</a
            >`
          : snapshot.latestRunId
            ? html`<a class="action-link" href=${`#run/${snapshot.latestRunId}`}
                >Open latest run</a
              >`
            : nothing}
        <button
          class="action-btn"
          ?disabled=${options.reportLoading || options.commandsReady === false}
          @click=${options.onGenerateReport}
        >
          ${options.reportLoading ? 'Generating…' : 'Generate family report'}
        </button>
      </div>
    </div>
  `;
}

export function renderFamilyMetricsGrid(options: FamilyMetricsRenderOptions): TemplateResult {
  const { snapshot } = options;
  const tokenSummary = resolveFamilyTokenSummary(snapshot);
  const receiptTotals = snapshot.usage
    ? summarizeUsage(snapshot.usage.contributions.map((row) => row.usage))
    : null;
  const tokenCapture = snapshot.usage
    ? summarizeUsage(snapshot.usage.sessions.map((row) => row.usage)).measured > 0
    : undefined;
  return html`
    <div class="metrics-grid">
      <div class="metric-card">
        <div class="metric-label">Family</div>
        <div class="metric-value">${shortFamilyId(snapshot.familyId)}</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Origin</div>
        <div class="metric-value">${familyOriginLabel(snapshot)}</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Family state</div>
        <div class="metric-value">${snapshot.workflowState}</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Runs</div>
        <div class="metric-value">${snapshot.familyRunCount}</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Active</div>
        <div class="metric-value">${snapshot.activeRunCount}</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Diff</div>
        <div class="metric-value">${options.renderFamilyDiffLink(snapshot)}</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Recipe quality</div>
        <div class="metric-value">
          ${snapshot.recipeQuality.semantic}${snapshot.recipeQuality.score != null
            ? ` · ${snapshot.recipeQuality.score}`
            : ''}
        </div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Family tokens</div>
        <div class="metric-value">${familyTokenMetricLabel(tokenSummary, tokenCapture)}</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">${receiptTotals ? 'Known cost' : 'Est. cost'}</div>
        <div class="metric-value">
          ${receiptTotals
            ? receiptTotals.cost != null || receiptTotals.measured
              ? usageCost(receiptTotals.cost)
              : 'Not captured'
            : familyCostMetricLabel(tokenSummary)}
        </div>
      </div>
    </div>
  `;
}
