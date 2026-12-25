import { html } from 'lit';
import { guard } from 'lit/directives/guard.js';

import { canActivateRunOnSlot, type RunListRow } from '@farmslot/protocol';

import { tintedPill } from '../../styles/control-styles.js';
import { formatCreatedAt, routeForRun, runStatusColor } from '../runs/run-utils.js';
import { renderRunTitle } from '../shared/run-title.js';
import { shouldBindOnlyForLoadRun } from '../shared/slot-prepare-client.js';

/** What a row shows besides its run. */
export interface LoadRunRowContext {
  slotId: string;
  slotBranch: string;
  /** The run whose button asks for a second press. */
  pendingRunId: string;
  busy: boolean;
  ready: boolean;
  forcePrepare: boolean;
  load: (run: RunListRow) => void;
}

/** Why the run cannot be loaded onto a slot, or empty. */
export function loadRunBlocker(run: RunListRow): string {
  if (!run.branch) return 'Run has no branch to check out';
  if (!canActivateRunOnSlot(run.status))
    return 'Run is mid-pipeline; only terminal or blocked runs can be loaded';
  return '';
}

function loadHint(run: RunListRow, { slotId, slotBranch, forcePrepare }: LoadRunRowContext) {
  return shouldBindOnlyForLoadRun(run.branch, slotBranch, forcePrepare)
    ? `Slot is already on ${run.branch} — load will bind only (no checkout). Health/deps checks are skipped; run ensure-js-runtime prepare if recipe replay fails.`
    : `Warm-switch ${slotId} onto this run's branch and bind the run. No new run is created.`;
}

/** Typing and scrolling leave a row as it is: it renders again only when what it shows changed. */
export function renderLoadRunRow(run: RunListRow, context: LoadRunRowContext) {
  const { slotId, slotBranch, busy, ready, forcePrepare } = context;
  const confirming = context.pendingRunId === run.id;
  const updated = formatCreatedAt(run.updatedAt);
  return guard([run, updated, confirming, slotId, slotBranch, busy, ready, forcePrepare], () =>
    renderRow(run, updated, confirming, context),
  );
}

function renderRow(
  run: RunListRow,
  updated: string,
  confirming: boolean,
  context: LoadRunRowContext,
) {
  const { slotId, busy, ready } = context;
  const blocker = loadRunBlocker(run);
  return html`
    <div class="sm-row sm-row-main slrm-row" data-run-id=${run.id}>
      <span class="sm-id">${run.id.slice(0, 8)}</span>
      <span class="sm-status" style=${tintedPill(runStatusColor(run.status))}>${run.status}</span>
      <span class="sm-run-info">
        ${renderRunTitle(run, 'sm-run-title')}
        <span class="sm-run-meta">
          <span>${run.flowType}</span>
          <span class="sm-meta-strong">${run.ticketOrPr}</span>
          <span>${run.project}</span>
          <span>${run.branch ?? 'no branch'}</span>
          <span>${run.metrics.runner ?? '-'} / ${run.metrics.model ?? '-'}</span>
          <span>updated ${updated}</span>
        </span>
      </span>
      <span class="sm-actions">
        <a class="sm-btn slrm-link" href=${`#${routeForRun({ id: run.id })}`}>Open</a>
        ${blocker
          ? html`<button class="sm-btn slrm-load" disabled title=${blocker}>
              Load onto ${slotId} →
            </button>`
          : html`<button
              class="sm-btn primary slrm-load ${confirming ? 'confirm' : ''}"
              ?disabled=${busy || !ready}
              title=${loadHint(run, context)}
              @click=${() => context.load(run)}
            >
              ${busy && confirming ? 'Loading…' : confirming ? 'Confirm?' : `Load onto ${slotId} →`}
            </button>`}
      </span>
    </div>
  `;
}
