import { css, html, unsafeCSS } from 'lit';

import { type MachineHealth, slotHealthHasFailure, type SlotStatus } from '@farmslot/protocol';

import { colors, fonts, spacing } from '../../styles/theme-tokens.js';
import { isMachineUnhealthy } from '../chat/copilot-handoff-health.js';

import { canLaunchManualSessionOnSlot } from './slot-manual-session-ui.js';

export type FleetQuickStatusFilter = 'all' | 'active' | 'ready' | 'manual' | 'attention';

export const FLEET_QUICK_STATUS_FILTERS: readonly FleetQuickStatusFilter[] = [
  'all',
  'active',
  'ready',
  'manual',
  'attention',
];

export interface FleetStatusFilterCounts {
  all: number;
  active: number;
  ready: number;
  manual: number;
  attention: number;
}

export function isFleetSlotManual(slot: SlotStatus): boolean {
  return Boolean(slot.manualReservation) || slot.lifecycle === 'manual';
}

export function isFleetSlotActive(slot: SlotStatus): boolean {
  return slot.lifecycle === 'busy' || slot.agent === 'working';
}

/**
 * Whether a slot needs operator attention. A cold slot (device or dev server OFF, not booted yet)
 * is not one on its own: only FAIL probes, blockers, and an unhealthy host are.
 */
export function isFleetSlotAttention(
  slot: SlotStatus,
  pendingDecisions = 0,
  machine?: MachineHealth,
): boolean {
  if (pendingDecisions > 0) return true;
  if (slot.repoBlocker || slot.configError || slot.workspaceError || slot.missingFromPool) {
    return true;
  }
  if (slotHealthHasFailure(slot.health)) return true;
  if (isMachineUnhealthy(machine)) return true;
  if (slot.prHealth?.conflict || (slot.prHealth?.ciFailed ?? 0) > 0) return true;
  if (slot.lifecycle === 'held' && !slot.manualReservation) return true;
  return false;
}

export function matchesFleetStatusFilter(
  slot: SlotStatus,
  filter: FleetQuickStatusFilter,
  pendingDecisions = 0,
  machine?: MachineHealth,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'active':
      return isFleetSlotActive(slot);
    case 'ready':
      return canLaunchManualSessionOnSlot(slot);
    case 'manual':
      return isFleetSlotManual(slot);
    case 'attention':
      return isFleetSlotAttention(slot, pendingDecisions, machine);
  }
}

export function matchesFleetSearch(slot: SlotStatus, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  return (
    slot.slot.toLowerCase().includes(q) ||
    slot.project.toLowerCase().includes(q) ||
    slot.machine.toLowerCase().includes(q) ||
    slot.branch.toLowerCase().includes(q) ||
    (slot.taskId?.toLowerCase().includes(q) ?? false) ||
    (slot.manualReservation?.sessionId.toLowerCase().includes(q) ?? false) ||
    (slot.manualReservation?.note?.toLowerCase().includes(q) ?? false)
  );
}

export function computeFleetStatusCounts(
  slots: readonly SlotStatus[],
  slotDecisions?: ReadonlyMap<string, number>,
  machineHealth?: ReadonlyMap<string, MachineHealth>,
): FleetStatusFilterCounts {
  const counts: FleetStatusFilterCounts = {
    all: slots.length,
    active: 0,
    ready: 0,
    manual: 0,
    attention: 0,
  };
  for (const slot of slots) {
    const decisions = slotDecisions?.get(slot.slot) ?? 0;
    if (isFleetSlotActive(slot)) counts.active++;
    if (canLaunchManualSessionOnSlot(slot)) counts.ready++;
    if (isFleetSlotManual(slot)) counts.manual++;
    if (isFleetSlotAttention(slot, decisions, machineHealth?.get(slot.machine))) counts.attention++;
  }
  return counts;
}

const FILTER_LABELS: Record<FleetQuickStatusFilter, string> = {
  all: 'All',
  active: 'Active',
  ready: 'Ready',
  manual: 'Manual',
  attention: 'Attention',
};

export const fleetStatusFilterStyles = css`
  .fleet-status-chips {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.xs)};
  }
  .fleet-status-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textSecondary)};
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: 999px;
    padding: 2px 9px;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    cursor: pointer;
    line-height: 1.4;
    transition:
      border-color 0.12s,
      background 0.12s,
      color 0.12s;
  }
  .fleet-status-chip:hover {
    border-color: ${unsafeCSS(colors.accent)}88;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .fleet-status-chip.active {
    background: ${unsafeCSS(colors.accent)}22;
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.accent)};
    font-weight: 600;
  }
  .fleet-status-chip--manual.active {
    background: rgba(99, 102, 241, 0.22);
    border-color: #818cf8;
    color: #a5b4fc;
  }
  .fleet-status-chip--attention.has-items {
    border-color: ${unsafeCSS(colors.statusWarn)}66;
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .fleet-status-chip-count {
    font-size: 10px;
    opacity: 0.85;
  }
`;

export function renderFleetStatusFilterBar(options: {
  active: FleetQuickStatusFilter;
  counts: FleetStatusFilterCounts;
  onChange: (filter: FleetQuickStatusFilter) => void;
}) {
  const { active, counts, onChange } = options;
  return html`
    <div
      class="fleet-status-chips"
      role="group"
      aria-label="Filter slots by status"
      data-testid="fleet-status-filter-bar"
    >
      ${FLEET_QUICK_STATUS_FILTERS.map((id) => {
        const count = counts[id];
        const isActive = active === id;
        const modifier =
          id === 'manual'
            ? 'fleet-status-chip--manual'
            : id === 'attention'
              ? `fleet-status-chip--attention ${count > 0 ? 'has-items' : ''}`
              : '';
        return html`
          <button
            type="button"
            class="fleet-status-chip ${modifier} ${isActive ? 'active' : ''}"
            data-testid="fleet-status-filter-${id}"
            aria-pressed=${isActive ? 'true' : 'false'}
            @click=${() => onChange(id)}
          >
            <span>${FILTER_LABELS[id]}</span>
            <span class="fleet-status-chip-count">${count}</span>
          </button>
        `;
      })}
    </div>
  `;
}
