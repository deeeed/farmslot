import { html, nothing } from 'lit';

import {
  evalRunDisplay,
  type PRStatus,
  type RunCleanupResult,
  type RunFamilyGroup,
  type RunListRow,
} from '@farmslot/protocol';

import { renderEvalRunIdentity } from '../shared/eval-run-badge.js';
import { renderRunTitle } from '../shared/run-title.js';

export interface CleanupPreviewHandlers {
  confirm: () => void | Promise<void>;
  dismiss: () => void;
}

export function renderRunCleanupPreview(
  preview: RunCleanupResult,
  actionInProgress: boolean,
  handlers: CleanupPreviewHandlers,
) {
  const syntheticRunsDeleted = preview.syntheticRunsDeleted ?? [];
  const total =
    preview.runsArchived.length + preview.taskDirsRemoved.length + syntheticRunsDeleted.length;
  if (total === 0) {
    return html`
      <div class="cleanup-preview">
        <h4>Cleanup Preview</h4>
        <p>Nothing to clean up.</p>
        <div class="cleanup-actions">
          <button class="cancel-btn" @click=${handlers.dismiss}>Dismiss</button>
        </div>
      </div>
    `;
  }
  return html`
    <div class="cleanup-preview">
      <h4>Cleanup Preview</h4>
      ${preview.runsArchived.length > 0
        ? html`
            <p>${preview.runsArchived.length} run(s) to archive (failed/cancelled, >7d):</p>
            <ul>
              ${preview.runsArchived.map((id) => html`<li>${id.slice(0, 8)}</li>`)}
            </ul>
          `
        : nothing}
      ${syntheticRunsDeleted.length > 0
        ? html`
            <p>${syntheticRunsDeleted.length} synthetic test run(s) to quarantine:</p>
            <ul>
              ${syntheticRunsDeleted.slice(0, 20).map((id) => html`<li>${id.slice(0, 8)}</li>`)}
            </ul>
            ${syntheticRunsDeleted.length > 20
              ? html`<p>...and ${syntheticRunsDeleted.length - 20} more</p>`
              : nothing}
          `
        : nothing}
      ${preview.taskDirsRemoved.length > 0
        ? html`
            <p>${preview.taskDirsRemoved.length} task dir(s) to remove:</p>
            <ul>
              ${preview.taskDirsRemoved.map((dir) => html`<li>${dir}</li>`)}
            </ul>
          `
        : nothing}
      <div class="cleanup-actions">
        <button class="confirm-btn" ?disabled=${actionInProgress} @click=${handlers.confirm}>
          Confirm Cleanup
        </button>
        <button class="cancel-btn" @click=${handlers.dismiss}>Cancel</button>
      </div>
    </div>
  `;
}

export function renderSupersededPrepareToggle(
  familyKey: string,
  count: number,
  expanded: boolean,
  onToggle: () => void,
) {
  if (count <= 0) return nothing;
  const label = `${count} superseded prepare ${count === 1 ? 'failure' : 'failures'}`;
  return html`
    <button
      type="button"
      class="action-secondary"
      data-testid="runs-superseded-prepare-toggle"
      data-family-key=${familyKey}
      aria-expanded=${expanded ? 'true' : 'false'}
      @click=${(event: Event) => {
        event.stopPropagation();
        onToggle();
      }}
    >
      ${expanded ? `Hide ${label}` : label}
    </button>
  `;
}

export function renderFamilyHeaderActions(
  group: RunFamilyGroup,
  comparePair: readonly [RunListRow, RunListRow] | null,
  manageMode: boolean,
  selectFamilyRuns: (familyId: string, terminalOnly: boolean) => void,
) {
  return html`
    ${manageMode
      ? html`
          <button
            class="action-secondary"
            @click=${(e: Event) => {
              e.stopPropagation();
              selectFamilyRuns(group.familyId, false);
            }}
          >
            select family
          </button>
          <button
            class="action-secondary"
            @click=${(e: Event) => {
              e.stopPropagation();
              selectFamilyRuns(group.familyId, true);
            }}
          >
            select terminal
          </button>
        `
      : nothing}
    ${group.comparisonCount >= 2
      ? html`
          <a
            class="family-link"
            href=${`#family/${group.familyId}`}
            @click=${(e: Event) => e.stopPropagation()}
          >
            compare ${group.comparisonCount} runs
          </a>
        `
      : comparePair
        ? html`
            <a
              class="family-link"
              href=${`#runs/compare?a=${comparePair[0].id}&b=${comparePair[1].id}`}
              @click=${(e: Event) => e.stopPropagation()}
            >
              compare latest siblings
            </a>
          `
        : nothing}
  `;
}

export function renderFamilySummaryRow(group: RunFamilyGroup, familyPR: PRStatus | null) {
  const rep = group.representativeRun;
  const repLinks = rep.links ?? [];
  const hasSummary = Boolean(group.familySummary?.trim());
  const hasLinks = repLinks.length > 0 || rep.prNumber != null || familyPR != null;
  if (!hasSummary && !hasLinks) return nothing;
  return html`
    <div class="family-summary-row" role="row">
      <div role="gridcell" class="family-summary-cell">
        ${hasSummary
          ? html`<div class="family-summary-text">${group.familySummary}</div>`
          : nothing}
        ${hasLinks
          ? html`
              <div class="family-summary-links">
                ${repLinks.map(
                  (l) =>
                    html`<a
                      class="ext-link"
                      href=${l.url}
                      target="_blank"
                      rel="noopener"
                      @click=${(e: Event) => e.stopPropagation()}
                      >${l.label}</a
                    >`,
                )}
                ${rep.prNumber != null && !repLinks.some((l) => /^pr\b/i.test(l.label.trim()))
                  ? html`<span>PR #${rep.prNumber}</span>`
                  : nothing}
                ${familyPR?.title
                  ? html`<span title=${familyPR.title}
                      >${familyPR.title.length > 80
                        ? `${familyPR.title.slice(0, 80)}…`
                        : familyPR.title}</span
                    >`
                  : nothing}
              </div>
            `
          : nothing}
      </div>
    </div>
  `;
}

/**
 * A run row's title line, undefined when its family header already shows the same title. An eval
 * trial always has one: only its row can say which source and arm it is.
 */
export function renderRunRowSummary(run: RunListRow, evalBadge: unknown, showSummary: boolean) {
  const evalSource = evalRunDisplay(run);
  if (!evalSource && !(showSummary && run.summary)) return undefined;
  return html`<div class="run-row-summary ${evalSource ? 'eval-source' : ''}" role="gridcell">
    ${evalBadge} ${renderRunTitle(run, 'run-title')} ${renderEvalRunIdentity(run)}
  </div>`;
}
