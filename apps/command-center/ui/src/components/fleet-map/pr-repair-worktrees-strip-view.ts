import { html, nothing, type TemplateResult } from 'lit';

import {
  type FleetPRRepairWorktreeEntry,
  type FleetPRRepairWorktreeHost,
  formatRepairWorktreeTtl,
} from '@farmslot/protocol';
import { formatBytes } from '@farmslot/protocol/format';

import { viewDetails } from '../../utils/view-state.js';

export interface RepairWorktreesStripState {
  /** Workspace ids with a prune request in flight. */
  pruning: ReadonlySet<string>;
  /** Rejection for the last prune attempted from this strip, tied to its workspace. */
  failure?: { workspaceId: string; message: string };
  now: number;
  onPrune: (entry: FleetPRRepairWorktreeEntry) => void;
}

function pruneTitle(entry: FleetPRRepairWorktreeEntry): string {
  return entry.canPrune
    ? `Prune ${entry.workspaceId} on ${entry.machine}`
    : (entry.pruneBlockedReason ?? 'Prune unavailable');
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
    <span class="rw-ttl rw-ttl-${entry.ttlState}"
      >${formatRepairWorktreeTtl(entry, state.now)}</span
    >
    <span class="rw-disk">${formatBytes(entry.diskBytes)}</span>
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
  // Expansion persists per host in the shared `panels` view state (same id as Companion).
  return html`<details
    class="rw-strip"
    data-testid="repair-worktrees-strip"
    ${viewDetails(`repair-worktrees:${host.machine}`)}
  >
    <summary>
      <span class="rw-title">Ephemeral Repair Worktrees</span>
      <span class="rw-count" data-testid="repair-worktrees-count">${host.count}</span>
      <span class="rw-summary">${formatBytes(host.diskBytes)} retained${active}</span>
    </summary>
    <ul class="rw-list">
      ${host.entries.map((entry) => renderEntry(entry, state))}
    </ul>
    ${state.failure && host.entries.some((e) => e.workspaceId === state.failure?.workspaceId)
      ? html`<div class="rw-error" role="alert" data-testid="repair-worktree-error">
          ${state.failure.workspaceId}: ${state.failure.message}
        </div>`
      : nothing}
  </details>`;
}
