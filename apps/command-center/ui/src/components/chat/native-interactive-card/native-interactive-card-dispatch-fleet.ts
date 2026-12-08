import type {
  FleetStatus,
  InteractiveDispatchSelection,
  MachineHealth,
  SlotLifecycle,
  SlotStatus,
} from '@farmslot/protocol';

import { buildHash } from '../../../utils/url-state.js';
import type { SleekPickerBadgeTone, SleekPickerOption } from '../../shared/sleek-picker-model.js';

const SLOT_LIFECYCLE_ORDER: Readonly<Record<SlotLifecycle, number>> = {
  ready: 0,
  held: 1,
  busy: 2,
  manual: 3,
  disabled: 4,
};

const SLOT_LIFECYCLE_BADGE: Readonly<
  Record<SlotLifecycle, { badge: string; badgeTone: SleekPickerBadgeTone }>
> = {
  ready: { badge: 'Idle', badgeTone: 'ok' },
  busy: { badge: 'Busy', badgeTone: 'warn' },
  held: { badge: 'Held', badgeTone: 'accent' },
  manual: { badge: 'Manual', badgeTone: 'warn' },
  disabled: { badge: 'Disabled', badgeTone: 'fail' },
};

function activeFleetSlots(fleet?: FleetStatus | null): SlotStatus[] {
  return (fleet?.slots ?? []).filter((slot) => !slot.missingFromPool);
}

function customFallbackOption(value: string, hasFleetData: boolean): SleekPickerOption {
  return {
    value,
    label: value,
    subtitle: hasFleetData ? 'Not in current fleet list' : 'Fleet loading — keeping proposed value',
    badge: hasFleetData ? 'Custom' : 'Proposed',
    badgeTone: 'accent',
  };
}

function projectSlotCounts(
  slots: readonly SlotStatus[],
  project: string,
): { ready: number; total: number } {
  let ready = 0;
  let total = 0;
  for (const slot of slots) {
    if (slot.project !== project) continue;
    total += 1;
    if (slot.lifecycle === 'ready') ready += 1;
  }
  return { ready, total };
}

/** Build live fleet-aware Project options while preserving custom or pre-filled values. */
export function buildProjectOptions(
  currentProject: string,
  fleet?: FleetStatus | null,
  projects?: readonly string[],
): SleekPickerOption[] {
  const slots = activeFleetSlots(fleet);
  const names = new Set<string>();
  for (const project of projects ?? []) {
    const trimmed = project.trim();
    if (trimmed) names.add(trimmed);
  }
  for (const slot of slots) {
    const trimmed = slot.project.trim();
    if (trimmed) names.add(trimmed);
  }

  const sortedNames = [...names].sort((a, b) => a.localeCompare(b));
  const options: SleekPickerOption[] = [{ value: '', label: 'Select project…' }];
  for (const name of sortedNames) {
    const counts = projectSlotCounts(slots, name);
    const subtitle =
      counts.total > 0
        ? `${counts.ready} idle / ${counts.total} slot${counts.total === 1 ? '' : 's'}`
        : undefined;
    const badge =
      counts.total === 0 ? undefined : counts.ready > 0 ? `${counts.ready} idle` : 'Busy';
    const badgeTone: SleekPickerBadgeTone | undefined =
      counts.total === 0 ? undefined : counts.ready > 0 ? 'ok' : 'warn';
    options.push({
      value: name,
      label: name,
      ...(subtitle ? { subtitle } : {}),
      ...(badge ? { badge, badgeTone } : {}),
    });
  }

  const trimmedCurrent = currentProject.trim();
  if (trimmedCurrent && !names.has(trimmedCurrent)) {
    options.push(customFallbackOption(trimmedCurrent, sortedNames.length > 0));
  }
  return options;
}

function machineBadge(
  health: MachineHealth | undefined,
  readySlots: number,
  totalSlots: number,
): { badge?: string; badgeTone?: SleekPickerBadgeTone } {
  if (health && !health.online) return { badge: 'Offline', badgeTone: 'fail' };
  if (health?.headroom === 'red') return { badge: 'High load', badgeTone: 'fail' };
  if (readySlots > 0) return { badge: `${readySlots} idle`, badgeTone: 'ok' };
  if (totalSlots > 0) return { badge: 'Busy', badgeTone: 'warn' };
  if (health?.headroom === 'yellow') return { badge: 'Busy', badgeTone: 'warn' };
  if (health?.online) return { badge: 'Online', badgeTone: 'ok' };
  return {};
}

function machineSubtitle(
  health: MachineHealth | undefined,
  projectSlots: readonly SlotStatus[],
  allSlots: readonly SlotStatus[],
  selectedProject: string,
): string | undefined {
  if (selectedProject && projectSlots.length > 0) {
    const ready = projectSlots.filter((slot) => slot.lifecycle === 'ready').length;
    return `${ready} idle / ${projectSlots.length} ${selectedProject} slot${projectSlots.length === 1 ? '' : 's'}`;
  }
  if (allSlots.length > 0) {
    const ready = allSlots.filter((slot) => slot.lifecycle === 'ready').length;
    return `${ready} idle / ${allSlots.length} slot${allSlots.length === 1 ? '' : 's'}`;
  }
  if (health?.capacity) {
    return `${health.capacity.activeSlots}/${health.capacity.maxSlots} active`;
  }
  return undefined;
}

/** Build live fleet-aware Machine options while preserving custom or pre-filled values. */
export function buildMachineOptions(
  currentMachine: string,
  selectedProject: string,
  fleet?: FleetStatus | null,
): SleekPickerOption[] {
  const slots = activeFleetSlots(fleet);
  const healthByMachine = new Map<string, MachineHealth>();
  const names = new Set<string>();
  for (const health of fleet?.machines ?? []) {
    const trimmed = health.machine.trim();
    if (!trimmed) continue;
    names.add(trimmed);
    healthByMachine.set(trimmed, health);
  }
  for (const slot of slots) {
    const trimmed = slot.machine.trim();
    if (trimmed) names.add(trimmed);
  }

  const trimmedProject = selectedProject.trim();
  const sortedNames = [...names].sort((a, b) => {
    const aOnline = healthByMachine.get(a)?.online !== false ? 0 : 1;
    const bOnline = healthByMachine.get(b)?.online !== false ? 0 : 1;
    return aOnline - bOnline || a.localeCompare(b);
  });

  const options: SleekPickerOption[] = [{ value: '', label: 'Any machine' }];
  for (const machine of sortedNames) {
    const health = healthByMachine.get(machine);
    const machineSlots = slots.filter((slot) => slot.machine === machine);
    const projectSlots = trimmedProject
      ? machineSlots.filter((slot) => slot.project === trimmedProject)
      : machineSlots;
    const counted = trimmedProject && projectSlots.length > 0 ? projectSlots : machineSlots;
    const ready = counted.filter((slot) => slot.lifecycle === 'ready').length;
    const subtitle = machineSubtitle(health, projectSlots, machineSlots, trimmedProject);
    const status = machineBadge(health, ready, counted.length);
    options.push({
      value: machine,
      label: machine,
      ...(subtitle ? { subtitle } : {}),
      ...(status.badge ? { badge: status.badge, badgeTone: status.badgeTone } : {}),
    });
  }

  const trimmedCurrent = currentMachine.trim();
  if (trimmedCurrent && !names.has(trimmedCurrent)) {
    options.push(customFallbackOption(trimmedCurrent, sortedNames.length > 0));
  }
  return options;
}

function compareSlots(a: SlotStatus, b: SlotStatus): number {
  const orderDiff = SLOT_LIFECYCLE_ORDER[a.lifecycle] - SLOT_LIFECYCLE_ORDER[b.lifecycle];
  if (orderDiff !== 0) return orderDiff;
  return a.slot.localeCompare(b.slot);
}

function slotOptionSubtitle(slot: SlotStatus, selectedProject: string): string {
  const parts = [
    slot.machine,
    !selectedProject ? slot.project : undefined,
    slot.phase || slot.branch,
    slot.currentTicketOrPr || slot.taskId,
    slot.warm ? 'warm' : undefined,
  ].filter(Boolean);
  return parts.join(' · ');
}

/** Build live fleet-aware Slot options with idle/busy/held badges and fallback preservation. */
export function buildSlotOptions(
  currentSlot: string,
  selectedProject: string,
  selectedMachine: string,
  fleet?: FleetStatus | null,
): SleekPickerOption[] {
  const allSlots = activeFleetSlots(fleet);
  const trimmedProject = selectedProject.trim();
  const trimmedMachine = selectedMachine.trim();
  const matchingSlots = allSlots
    .filter((slot) => !trimmedProject || slot.project === trimmedProject)
    .filter((slot) => !trimmedMachine || slot.machine === trimmedMachine)
    .sort(compareSlots);

  const options: SleekPickerOption[] = [{ value: '', label: 'Auto-select slot' }];
  const seen = new Set<string>();
  for (const slot of matchingSlots) {
    seen.add(slot.slot);
    const status = SLOT_LIFECYCLE_BADGE[slot.lifecycle];
    const subtitle = slotOptionSubtitle(slot, trimmedProject);
    options.push({
      value: slot.slot,
      label: slot.slot,
      ...(subtitle ? { subtitle } : {}),
      badge: status.badge,
      badgeTone: status.badgeTone,
      ...(!trimmedMachine ? { group: slot.machine } : {}),
      keywords: [slot.slot, slot.machine, slot.project, slot.lifecycle, slot.branch, slot.taskId]
        .filter(Boolean)
        .join(' '),
    });
  }

  const trimmedCurrent = currentSlot.trim();
  if (trimmedCurrent && !seen.has(trimmedCurrent)) {
    options.push(customFallbackOption(trimmedCurrent, allSlots.length > 0));
  }
  return options;
}

/** True when a selected fleet slot belongs to a different project than `nextProject`. */
export function shouldClearSlotForProject(
  slotId: string,
  nextProject: string,
  fleet?: FleetStatus | null,
): boolean {
  const trimmedSlot = slotId.trim();
  const trimmedProject = nextProject.trim();
  if (!trimmedSlot || !trimmedProject) return false;
  const matched = activeFleetSlots(fleet).find((slot) => slot.slot === trimmedSlot);
  return Boolean(matched && matched.project !== trimmedProject);
}

/** True when a selected fleet slot lives on a different machine than `nextMachine`. */
export function shouldClearSlotForMachine(
  slotId: string,
  nextMachine: string,
  fleet?: FleetStatus | null,
): boolean {
  const trimmedSlot = slotId.trim();
  const trimmedMachine = nextMachine.trim();
  if (!trimmedSlot || !trimmedMachine) return false;
  const matched = activeFleetSlots(fleet).find((slot) => slot.slot === trimmedSlot);
  return Boolean(matched && matched.machine !== trimmedMachine);
}

/** Build a canonical `#dispatch?...` hash route prefilled with the card's current settings. */
export function buildFullDispatchHash(selection: InteractiveDispatchSelection): string {
  const params = new URLSearchParams();
  const flow = selection.flow?.trim();
  const project = selection.project?.trim();
  const task = selection.task?.trim();
  const machine = selection.machine?.trim();
  const slot = selection.slot?.trim();
  const qaProfileId = selection.qaProfileId?.trim();

  if (flow) params.set('flow', flow);
  if (project) params.set('project', project);
  if (task) params.set('ticket', task);
  if (flow === 'review-pr') {
    if (machine) params.set('reviewMachine', machine);
  } else {
    if (slot) params.set('slot', slot);
    if (machine) params.set('machines', machine);
  }
  if (selection.transport === 'native' || selection.transport === 'tmux') {
    params.set('transport', selection.transport);
  }
  if (qaProfileId && (!flow || flow === 'qa')) {
    params.set('qaProfileId', qaProfileId);
  }
  return buildHash('dispatch', params);
}
