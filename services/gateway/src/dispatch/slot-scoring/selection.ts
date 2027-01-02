import {
  SLOT_LIFECYCLE,
  SLOT_STALE_BRANCH_SCORE_PENALTY,
  type SlotStatus,
} from '@farmslot/protocol';

import { isMachineDraining } from '../../core/gateway-drain.js';
import { hostEgressBlocker } from '../../fleet/egress-gate.js';
import { slotCapabilityBlocker } from '../../run-engine/slot-capability-requirements.js';
import { machineDiskFloorBlocker } from '../disk-floor.js';
import type { AutomaticSlotLoad } from '../pressure-admission.js';
import { JIRA_KEY_RE, normalizeTicketRef } from '../ticket-ref.js';

import {
  companionResourceBlocker,
  isCdpLive,
  isDispatchStaleBranch,
  isFreeSlot,
  type ParkPreservedWorkspace,
  physicalDevicePolicyBlocker,
  type SlotScoringProjectConfig,
  unattachedDeviceBlocker,
} from './state.js';
import {
  automaticSlotLoadBlocker,
  evaluateSlotIdentityPolicy,
  slotBranchCheckoutBlocker,
  slotModelNodeBlocker,
  slotRepoBlocker,
  type SlotSelectionOptions,
  slotSelectionOptionsFor,
} from './validation.js';

// ─── Slot Scoring ───

const RED_HOST_PENALTY = 100;
const YELLOW_HOST_PENALTY = 20;
const TARGET_BRANCH_BONUS = 100;
const BASE_SHA_AFFINITY_BONUS = 80;
const FAMILY_AFFINITY_BONUS = 75;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/;

function matchesBaseSha(
  candidate: string | null | undefined,
  requested: string | null | undefined,
): boolean {
  const actual = candidate?.trim().toLowerCase();
  const target = requested?.trim().toLowerCase();
  if (!actual || !target) return false;
  if (actual === target) return true;
  return (
    HEX_SHA_RE.test(actual) &&
    HEX_SHA_RE.test(target) &&
    (actual.startsWith(target) || target.startsWith(actual))
  );
}

export function slotMatchesBaseSha(slot: SlotStatus, baseSha?: string | null): boolean {
  if (!baseSha?.trim()) return false;
  return (
    matchesBaseSha(slot.lastPreparedBaseSha, baseSha) ||
    matchesBaseSha(slot.workspace?.headSha, baseSha) ||
    matchesBaseSha(slot.headSha, baseSha)
  );
}
const STALE_BRANCH_PENALTY = SLOT_STALE_BRANCH_SCORE_PENALTY;
const CDP_MISSING_PENALTY = 5;
const DEVICE_MISSING_PENALTY = 5;
const FIXTURE_STALE_PENALTY = 1;

export function slotScore(
  slot: SlotStatus,
  targetBranch?: string,
  options?: {
    familyId?: string | null;
    baseSha?: string | null;
    startRef?: string | null;
    projectConfigs?: Readonly<Record<string, SlotScoringProjectConfig>>;
    parkPreservedSlotIds?: ReadonlyMap<string, ParkPreservedWorkspace[]>;
  },
): number {
  let score = 0;
  const hostHeadroom = slot.hostLoad?.headroom;
  const hostRed = hostHeadroom === 'red';
  // Host load penalty. Red stays dominant; yellow remains eligible for PR-branch affinity.
  if (slot.hostLoad) {
    if (slot.hostLoad.headroom === 'red') score += RED_HOST_PENALTY;
    if (slot.hostLoad.headroom === 'yellow') score += YELLOW_HOST_PENALTY;
  }
  // Branch matching — PR-bound flows pass the PR's head branch as targetBranch.
  // A slot already sitting on that branch has no update-branch / checkout cost,
  // so flip the usual stale penalty into a decisive bonus. Without this, the
  // PR's own slot would score +50 (stale) and lose to any slot on main.
  if (targetBranch && slot.branch === targetBranch && !hostRed) {
    score -= TARGET_BRANCH_BONUS;
  } else if (isDispatchStaleBranch(slot, options?.projectConfigs, options?.parkPreservedSlotIds)) {
    // Stale branch is the primary penalty — prepare must reset to idle baseline first
    score += STALE_BRANCH_PENALTY;
  }
  // Base-SHA matching — prefer slots already at or last prepared on the requested base
  // commit so build-heavy projects reuse warm caches instead of cold-rebuilding on another
  // commit. Strictly subordinate to red host load.
  const requestedBaseSha = options?.baseSha ?? options?.startRef;
  if (requestedBaseSha && slotMatchesBaseSha(slot, requestedBaseSha) && !hostRed) {
    score -= BASE_SHA_AFFINITY_BONUS;
  }
  // Family matching — follow-up flows (review-pr / pr-complete / update-branch) often
  // target a PR whose head branch is not discoverable yet from pr.list/gh, but the
  // run store can still tell us which dev/fix family produced it. Prefer the slot
  // already carrying that family over clean main so the operator lands back in the
  // prepared workspace with inherited context nearby. Red host load remains dominant
  // just like target-branch affinity.
  if (options?.familyId && slot.currentFamilyId === options.familyId && !hostRed) {
    score -= FAMILY_AFFINITY_BONUS;
  }
  // Device and CDP are tiebreakers — prepare rebuilds these anyway
  if (!isCdpLive(slot.health?.cdp)) score += CDP_MISSING_PENALTY;
  if (!slot.health?.device?.endsWith(':OK')) score += DEVICE_MISSING_PENALTY;
  if (!['OK', 'not-required'].includes(slot.health?.fixtures ?? '')) score += FIXTURE_STALE_PENALTY;
  return score;
}

export function resolveJiraTargetBranchFromFleet(
  slots: SlotStatus[],
  project: string,
  ticketOrPr: string,
  projectConfigs?: Readonly<Record<string, SlotScoringProjectConfig>>,
): string | undefined {
  const canonical = normalizeTicketRef(ticketOrPr);
  if (!JIRA_KEY_RE.test(canonical)) return undefined;
  return (
    slots.find(
      (s) =>
        s.project === project &&
        isFreeSlot(s) &&
        s.branch &&
        isDispatchStaleBranch(s, projectConfigs) &&
        branchContainsJiraKey(s.branch, canonical),
    )?.branch || undefined
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function branchContainsJiraKey(branch: string, jiraKey: string): boolean {
  const ticketSlug = normalizeTicketRef(jiraKey).toLowerCase();
  return new RegExp(`(^|[^a-z0-9])${escapeRegExp(ticketSlug)}($|[^a-z0-9])`, 'i').test(branch);
}

/** Lower machine dispatch priority fills first; a machine without one ranks as 0. */
export function compareDispatchPriority(
  a: Pick<SlotStatus, 'machineDispatch'>,
  b: Pick<SlotStatus, 'machineDispatch'>,
): number {
  return (a.machineDispatch?.dispatchPriority ?? 0) - (b.machineDispatch?.dispatchPriority ?? 0);
}

/**
 * Add each machine whose busy slots reach its `maxConcurrentRuns` to the automatic
 * load exclusions, so a capped machine is skipped, waited for and exempted for pins
 * exactly like a node under CPU load. A machine under a pre-restart drain is excluded the
 * same way, and so is a machine under the dispatch disk floor or without outbound network.
 * `slots` must be the whole fleet: the cap counts busy slots of every project on the machine.
 */
export function withMachineRunCaps(
  slots: readonly SlotStatus[],
  loads: ReadonlyMap<string, AutomaticSlotLoad> | undefined,
  pinned: boolean,
): ReadonlyMap<string, AutomaticSlotLoad> | undefined {
  const busy = new Map<string, number>();
  const caps = new Map<string, number>();
  const draining = new Set<string>();
  for (const slot of slots) {
    if (isMachineDraining(slot.machine)) draining.add(slot.machine);
    const cap = slot.machineDispatch?.maxConcurrentRuns;
    if (cap === undefined) continue;
    caps.set(slot.machine, cap);
    if (slot.lifecycle === SLOT_LIFECYCLE.busy)
      busy.set(slot.machine, (busy.get(slot.machine) ?? 0) + 1);
  }
  const capped = [...caps].filter(([machine, cap]) => (busy.get(machine) ?? 0) >= cap);
  const machines = [...new Set(slots.map((slot) => slot.machine))];
  const blockedBy = (blocker: (machine: string) => string | null) =>
    machines.flatMap((machine) => {
      const reason = blocker(machine);
      return reason ? [[machine, reason] as const] : [];
    });
  const lowDisk = blockedBy(machineDiskFloorBlocker);
  const offline = blockedBy((machine) => hostEgressBlocker(machine));
  if (![capped, [...draining], lowDisk, offline].some((blocked) => blocked.length > 0))
    return loads;
  const merged = new Map(loads);
  const skip = (machine: string, reason: string, skipped: boolean) => {
    const load = loads?.get(machine);
    merged.set(machine, {
      cpuIdlePercent: load?.cpuIdlePercent ?? null,
      sampledAt: load?.sampledAt ?? null,
      threshold: load?.threshold ?? 0,
      skipped,
      reason,
    });
  };
  for (const [machine, cap] of capped)
    skip(
      machine,
      `Machine ${machine} runs ${busy.get(machine)} of max_concurrent_runs ${cap}${
        pinned
          ? '; explicitly pinned slot, dispatch continues'
          : '; skipped for automatic selection'
      }.`,
      !pinned,
    );
  // A drain is temporary and no pin overrides it: selection waits like for load and wakes when
  // it ends, instead of claiming a slot whose node refuses new work.
  for (const machine of draining)
    skip(machine, `Machine ${machine} is draining for a restart; waiting for it to end.`, true);
  // Nor does a pin reach the model API from a host with no network: the run waits for it.
  for (const [machine, reason] of offline)
    skip(machine, `Dispatch waits for the network: ${reason}.`, true);
  // No pin overrides the disk floor; find-slot refuses a pinned run instead of waiting.
  for (const [machine, reason] of lowDisk)
    skip(machine, `Dispatch refused (infra): ${reason}.`, true);
  return merged;
}

/** Preserve red-headroom priority, then prefer higher fresh CPU idle; scores settle ties. */
export function compareSlotLoads(
  a: Pick<SlotStatus, 'machine' | 'hostLoad'>,
  b: Pick<SlotStatus, 'machine' | 'hostLoad'>,
  options?: Pick<SlotSelectionOptions, 'automaticLoads'>,
): number {
  if (!options?.automaticLoads?.size) return 0;
  const redHeadroom =
    Number(a.hostLoad?.headroom === 'red') - Number(b.hostLoad?.headroom === 'red');
  if (redHeadroom) return redHeadroom;
  const before = options.automaticLoads.get(a.machine)?.cpuIdlePercent ?? -Infinity;
  const after = options.automaticLoads.get(b.machine)?.cpuIdlePercent ?? -Infinity;
  return before === after ? 0 : before > after ? -1 : 1;
}

function isCandidateSlotEligible(
  s: SlotStatus,
  slots: SlotStatus[],
  project: string,
  options?: SlotSelectionOptions,
): boolean {
  const selected = slotSelectionOptionsFor(s, options);
  if (!selected) return false;
  const allow = selected.allowedSlots?.length ? new Set(selected.allowedSlots) : null;
  if (s.project !== project || !isFreeSlot(s) || (allow && !allow.has(s.slot))) return false;
  if (slotRepoBlocker(s, selected) || automaticSlotLoadBlocker(s, selected)) return false;
  if (slotCapabilityBlocker(s.slot, selected.requiredCapabilities, selected.capabilityCatalogs))
    return false;
  if (slotModelNodeBlocker(s, selected)) return false;
  if (selected.pressureRejectedMachines?.has(s.machine)) return false;
  // A draining node takes no new runs; the picker waits or chooses another machine.
  if (isMachineDraining(s.machine)) return false;
  if (
    slotBranchCheckoutBlocker(s, slots, selected.targetBranch, selected.releasableBranchHolderIds)
  ) {
    return false;
  }
  if (companionResourceBlocker(s, selected.requiredPrepareProfile)) return false;
  if (unattachedDeviceBlocker(s) || physicalDevicePolicyBlocker(s, selected)) return false;
  if (
    !s.currentRunId &&
    !s.currentFamilyId &&
    !s.currentLane &&
    !s.currentVariant &&
    !s.currentTicketOrPr &&
    !s.currentFlowType
  ) {
    return true;
  }
  const policy = evaluateSlotIdentityPolicy(
    {
      runId: s.currentRunId,
      ticket: s.currentTicketOrPr,
      flow: s.currentFlowType,
      familyId: s.currentFamilyId,
      lane: s.currentLane,
      variant: s.currentVariant,
    },
    { familyId: selected.familyId, lane: selected.lane, variant: selected.variant },
  );
  return policy.action !== 'block';
}

/** Prefer a non-red slot already warm on the requested base SHA before breaking ties on CPU idle. */
export function compareSlotBaseShaAffinity(
  a: SlotStatus,
  b: SlotStatus,
  options?: SlotSelectionOptions,
): number {
  const warmMatch = (slot: SlotStatus): boolean => {
    if (slot.hostLoad?.headroom === 'red') return false;
    const selected = slotSelectionOptionsFor(slot, options);
    const requested = selected?.baseSha ?? selected?.startRef;
    return Boolean(requested && slotMatchesBaseSha(slot, requested));
  };
  return Number(warmMatch(b)) - Number(warmMatch(a));
}

export function findBestSlot(
  slots: SlotStatus[],
  project: string,
  options?: SlotSelectionOptions,
): SlotStatus | null {
  const candidates = slots
    .filter((s) => isCandidateSlotEligible(s, slots, project, options))
    .sort((a, b) => {
      const before = slotSelectionOptionsFor(a, options)!;
      const after = slotSelectionOptionsFor(b, options)!;
      return (
        compareSlotModelAvailability(a, b, options) ||
        compareDispatchPriority(a, b) ||
        compareSlotBaseShaAffinity(a, b, options) ||
        compareSlotLoads(a, b, options) ||
        slotScore(a, before.targetBranch ?? undefined, before) -
          slotScore(b, after.targetBranch ?? undefined, after)
      );
    });
  if (candidates.length === 0) return null;
  // A previous QA slot is a preference among eligible slots, never a pin. It beats load
  // ordering only while dispatchable and SSH-healthy; otherwise it stays an ordinary candidate.
  if (options?.priorQa || options?.plans) {
    const prior = candidates.find(
      (slot) =>
        slotSelectionOptionsFor(slot, options)?.priorQa?.priorSlotId === slot.slot &&
        slot.dispatchable &&
        slot.health.ssh !== 'FAIL',
    );
    if (prior) return prior;
  }
  if (candidates.length === 1) return candidates[0];
  // Prefer live CDP only when model availability, machine priority, base-SHA affinity,
  // node load, and score match.
  const bestOptions = slotSelectionOptionsFor(candidates[0], options)!;
  const bestScore = slotScore(candidates[0], bestOptions.targetBranch ?? undefined, bestOptions);
  const cdpCandidates = candidates.filter((s) => {
    const selected = slotSelectionOptionsFor(s, options)!;
    return (
      compareSlotModelAvailability(s, candidates[0], options) === 0 &&
      compareDispatchPriority(s, candidates[0]) === 0 &&
      compareSlotBaseShaAffinity(s, candidates[0], options) === 0 &&
      compareSlotLoads(s, candidates[0], options) === 0 &&
      slotScore(s, selected.targetBranch ?? undefined, selected) <= bestScore &&
      isCdpLive(s.health.cdp)
    );
  });
  return cdpCandidates.length > 0 ? cdpCandidates[0] : candidates[0];
}

/** Rank listed nodes first among eligible candidates, falling back when none lists the model. */
export function compareSlotModelAvailability(
  a: SlotStatus,
  b: SlotStatus,
  options?: SlotSelectionOptions,
): number {
  const listed = (slot: SlotStatus): boolean => {
    const selected = slotSelectionOptionsFor(slot, options);
    return Boolean(
      selected?.model &&
      selected.modelNodePreference?.(
        selected.runner || slot.runner || '',
        selected.model,
        slot.machine,
      ),
    );
  };
  return Number(listed(b)) - Number(listed(a));
}
