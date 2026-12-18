import { html, nothing, type TemplateResult } from 'lit';

import {
  type FleetPRRepairWorktreeEntry,
  type FleetPRRepairWorktreeHost,
  formatRepairWorktreeBytes,
  formatRepairWorktreeTtl,
} from '@farmslot/protocol';

export interface RepairWorktreesStripState {
  /** Workspace ids with a prune request in flight. */
  pruning: ReadonlySet<string>;
  error: string;
  onPrune: (entry: FleetPRRepairWorktreeEntry) => void;
}

function pruneTitle(entry: FleetPRRepairWorktreeEntry): string {
  if (entry.canPrune) return `Prune ${entry.workspaceId} on ${entry.machine}`;
  if (entry.ttlState === 'pruning') return 'Prune already in progress';
  return entry.activeRepairRunId
    ? `Active repair run ${entry.activeRepairRunId} owns this worktree`
    : 'An active repair owns this worktree';
}

function renderEntry(
  entry: FleetPRRepairWorktreeEntry,
  state: RepairWorktreesStripState,
): TemplateResult {
  const busy = state.pruning.has(entry.workspaceId);
  return html`<li
    class="rw-entry"
    data-testid="repair-worktree-entry"
    data-workspace-id=${entry.workspaceId}
    data-ttl-state=${entry.ttlState}
  >
    <a class="rw-pr" href=${entry.prsRouteHash} title=${entry.prUrl}>${entry.prRef}</a>
    <span class="rw-tier rw-tier-${entry.tierShortLabel.toLowerCase()}" title="Repair tier"
      >${entry.tierShortLabel}</span
    >
    <span class="rw-ttl rw-ttl-${entry.ttlState}">${formatRepairWorktreeTtl(entry)}</span>
    <span class="rw-disk">${formatRepairWorktreeBytes(entry.diskBytes)}</span>
    <button
      type="button"
      class="rw-prune"
      data-testid="repair-worktree-prune"
      ?disabled=${!entry.canPrune || busy}
      title=${pruneTitle(entry)}
      @click=${() => state.onPrune(entry)}
    >
      ${busy ? 'Pruning...' : 'Prune'}
    </button>
  </li>`;
}

/** Collapsible host-card strip; hosts with zero materialized worktrees render nothing. */
export function renderRepairWorktreesStrip(
  host: FleetPRRepairWorktreeHost | undefined,
  state: RepairWorktreesStripState,
): TemplateResult | typeof nothing {
  if (!host || host.count === 0) return nothing;
  const active = host.activeCount ? `, ${host.activeCount} active` : '';
  return html`<details class="rw-strip" data-testid="repair-worktrees-strip">
    <summary>
      <span class="rw-title">Ephemeral Repair Worktrees</span>
      <span class="rw-count" data-testid="repair-worktrees-count">${host.count}</span>
      <span class="rw-summary">${formatRepairWorktreeBytes(host.diskBytes)} retained${active}</span>
    </summary>
    <ul class="rw-list">
      ${host.entries.map((entry) => renderEntry(entry, state))}
    </ul>
    ${state.error
      ? html`<div class="rw-error" role="alert" data-testid="repair-worktree-error">
          ${state.error}
        </div>`
      : nothing}
  </details>`;
}
