import {
  blockedWorkerRecoveryStep,
  DEFAULT_BRANCH,
  DETACHED_HEAD_BRANCH,
  type DispatchPreviewParams,
  isCdpLiveValue,
  isCompletionPrerequisiteFailure,
  isDispatchScoreStale,
  isGateParkInFlightOrFreed,
  isSlotFreedByPark,
  isSlotRefreshStaleBranch,
  parkOriginalSlotId,
  type PhysicalDeviceSlotPolicy,
  type ProjectSlotSelectionConfig,
  type Run,
  type RunStatus,
  SLOT_LIFECYCLE,
  SLOT_STALE_BRANCH_SCORE_PENALTY,
  type SlotStatus,
  type SlotTrackingProjectConfig,
  TERMINAL_RUN_STATUSES,
} from '@farmslot/protocol';

export { isDispatchScoreStale, SLOT_STALE_BRANCH_SCORE_PENALTY };

import {
  SLOT_CLEANUP_STOP_UNCONFIRMED,
  SLOT_PHASE_RELEASING,
  SLOT_RELEASING_SINCE,
} from '../../core/index.js';
import {
  slotCapabilityBlocker,
  type SlotCapabilityCatalogs,
} from '../../run-engine/slot-capability-requirements.js';

import type { AutomaticSlotLoad } from './pressure-admission.js';
import { JIRA_KEY_RE, normalizeTicketRef } from './ticket-ref.js';

// ─── Slot Scoring ───

const RED_HOST_PENALTY = 100;
const YELLOW_HOST_PENALTY = 20;
const TARGET_BRANCH_BONUS = 100;
const FAMILY_AFFINITY_BONUS = 75;
const STALE_BRANCH_PENALTY = SLOT_STALE_BRANCH_SCORE_PENALTY;
const CDP_MISSING_PENALTY = 5;
const DEVICE_MISSING_PENALTY = 5;
const FIXTURE_STALE_PENALTY = 1;
const COMPANION_RESOURCE_IDS = ['ios-sim', 'android-emu', 'android-device'] as const;
const COMPANION_PREPARE_PROFILES = new Set([
  'sandbox-companion',
  'companion-warm',
  'companion-full',
]);

type SlotClaimStatus = Readonly<Partial<Pick<SlotStatus, 'lifecycle' | 'phase'>>>;

export function isFreeSlot(
  slot: Pick<SlotStatus, 'missingFromPool' | 'lifecycle' | 'agent' | 'enabled'>,
): boolean {
  // Ghost slots (status-file entries absent from live pools) can never be
  // dispatched — selecting one fails run creation with SLOT_NOT_FOUND.
  if (slot.missingFromPool) return false;
  // A slot disabled in its pool can still read `ready` until the next refresh, e.g. right after a
  // release writes its lifecycle; `enabled` already says it is held.
  if (slot.enabled === false) return false;
  if (slot.lifecycle !== 'ready') return false;
  return slot.agent !== 'working';
}

/**
 * Slots occupied by a non-terminal run.
 *
 * A run whose park record freed its slot (ADR-054 `free-slot` at an operator
 * wait) is excluded: it keeps `slotId` so restore and its workspace branch
 * still resolve, but the slot is dispatchable while it waits. The predicate
 * lives in the run engine so fleet refresh and dispatch cannot drift.
 */
export function activeRunSlotIds(
  runs: ReadonlyArray<Pick<Run, 'id' | 'slotId' | 'status' | 'park'> & Partial<Pick<Run, 'steps'>>>,
  excludeRunId?: string,
): Set<string> {
  return new Set(
    runs.filter((run) => isActiveSlotHolder(run, excludeRunId)).map((run) => run.slotId as string),
  );
}

/** Whether `run` occupies its slot, by the rule of {@link activeRunSlotIds}. */
export function isActiveSlotHolder(
  run: Pick<Run, 'id' | 'slotId' | 'status' | 'park'> & Partial<Pick<Run, 'steps'>>,
  excludeRunId?: string,
): boolean {
  return (
    run.id !== excludeRunId &&
    Boolean(run.slotId) &&
    !TERMINAL_RUN_STATUSES.includes(run.status as RunStatus) &&
    !isSlotFreedByPark(run)
  );
}

/**
 * Before find-slot claims it, a run's slotId is only its request for that slot
 * (an explicit pick waiting for the slot), not occupancy. A slot row naming the
 * run as owner or handoff target means it did claim.
 */
export function slotPinIsRequestOnly(
  run: Pick<Run, 'id' | 'status' | 'steps'>,
  row?: Readonly<Record<string, unknown>> | null,
): boolean {
  if (row && (row.current_run_id === run.id || row.handoff_run_id === run.id)) return false;
  return (
    ['created', 'slot-finding'].includes(run.status) ||
    (run.steps ?? []).some(
      (step) =>
        step.name === 'find-slot' && (step.status === 'pending' || step.status === 'running'),
    )
  );
}

export function activeRunIds(
  runs: ReadonlyArray<Pick<Run, 'id' | 'status'> & Partial<Pick<Run, 'steps'>>>,
  excludeRunId?: string,
): Set<string> {
  return new Set(
    runs
      .filter(
        (run) =>
          run.id !== excludeRunId &&
          (!TERMINAL_RUN_STATUSES.includes(run.status as RunStatus) ||
            isCompletionPrerequisiteFailure(run)),
      )
      .map((run) => run.id),
  );
}

/** A retained runner with no active Run owner. Manual slots remain protected. */
export function isReplaceableWarmSlot(
  slot: SlotStatus,
  activeSlotIds: ReadonlySet<string>,
  activeOwnerIds: ReadonlySet<string>,
): boolean {
  return (
    !slot.missingFromPool &&
    slot.lifecycle === 'ready' &&
    slot.agent === 'working' &&
    (!slot.currentRunId || !activeOwnerIds.has(slot.currentRunId)) &&
    !activeSlotIds.has(slot.slot)
  );
}

export function isCdpLive(cdp: string): boolean {
  return isCdpLiveValue(cdp);
}

export function prepareProfileNeedsCompanionResource(profile?: string | null): boolean {
  const normalized = profile?.trim();
  return Boolean(normalized && COMPANION_PREPARE_PROFILES.has(normalized));
}

export function slotHasCompanionResource(slot: Pick<SlotStatus, 'resources'>): boolean {
  return COMPANION_RESOURCE_IDS.some((id) => Boolean(slot.resources?.[id]));
}

export function companionResourceBlocker(
  slot: Pick<SlotStatus, 'resources'>,
  requiredPrepareProfile?: string | null,
): string | null {
  if (!prepareProfileNeedsCompanionResource(requiredPrepareProfile)) return null;
  if (slotHasCompanionResource(slot)) return null;
  return `Prepare profile ${requiredPrepareProfile} requires one of: ${COMPANION_RESOURCE_IDS.join(', ')}`;
}

/**
 * The adb serial of a physical device slot: an Android slot with an
 * `android-device` and no `android-emu` AVD to boot instead. Null otherwise.
 */
function physicalDeviceSerial(slot: Pick<SlotStatus, 'platform' | 'resources'>): string | null {
  const serial = slot.resources?.['android-device']?.adb_serial;
  if (slot.platform !== 'android' || serial === undefined || slot.resources?.['android-emu'])
    return null;
  return String(serial);
}

/**
 * Why a slot whose Android target is a physical device cannot dispatch, or null.
 * Prepare boots a simulator or an emulator; it cannot attach a phone, so a slot
 * with no AVD to fall back on is unusable while its device is not attached.
 */
export function unattachedDeviceBlocker(
  slot: Pick<SlotStatus, 'platform' | 'resources' | 'health'>,
): string | null {
  const serial = physicalDeviceSerial(slot);
  if (serial === null || slot.health.device.endsWith(':OK')) return null;
  return `Android device ${serial} is not attached and the slot has no AVD to boot`;
}

/**
 * ADR-054 amendment (2026-10-31): under `slot_selection.physical_devices: on-request`,
 * automatic selection leaves physical device slots to runs that request a capability
 * (the capability check then decides) and to operator pins.
 */
export function physicalDevicePolicyBlocker(
  slot: Pick<SlotStatus, 'project' | 'platform' | 'resources'>,
  options?: Pick<
    SlotSelectionOptions,
    'projectConfigs' | 'requiredCapabilities' | 'pinnedSlotSelection'
  >,
): string | null {
  if (options?.pinnedSlotSelection || options?.requiredCapabilities?.length) return null;
  if (options?.projectConfigs?.[slot.project]?.physicalDevices !== 'on-request') return null;
  if (physicalDeviceSerial(slot) === null) return null;
  return 'Physical device slot is reserved for runs that request a device (project slot_selection.physical_devices = on-request)';
}

export interface SlotScoringProjectConfig extends SlotTrackingProjectConfig {
  physicalDevices?: PhysicalDeviceSlotPolicy;
}

export function projectConfigsFromProjects(
  projects: ReadonlyArray<{
    name: string;
    defaultBranch?: string;
    slotTrackingBranch?: string;
    slotSelection?: ProjectSlotSelectionConfig;
  }>,
): Record<string, SlotScoringProjectConfig> {
  return Object.fromEntries(
    projects.map((p) => [
      p.name,
      {
        defaultBranch: p.defaultBranch ?? DEFAULT_BRANCH,
        slotTrackingBranch: p.slotTrackingBranch,
        physicalDevices: p.slotSelection?.physicalDevices ?? 'any',
      },
    ]),
  );
}

export function slotTrackingConfigForSlot(
  slot: SlotStatus,
  projectConfigs?: Readonly<Record<string, SlotScoringProjectConfig>>,
): SlotScoringProjectConfig {
  const cfg = projectConfigs?.[slot.project];
  return {
    defaultBranch: cfg?.defaultBranch ?? DEFAULT_BRANCH,
    slotTrackingBranch: cfg?.slotTrackingBranch,
  };
}

/**
 * Slots whose detached HEAD is a park's preserved workspace, so dispatch may
 * treat them as idle. Derived from the run store, never from the slot row
 * alone: a detached HEAD is only safe to dispatch over when a park record says
 * the commits survive on a branch ref. Any OTHER detached slot may hold real
 * unpushed work, which is why `isSlotIdleBranch` still calls it stale for
 * `slot.release` and fleet health.
 */
export interface ParkPreservedWorkspace {
  /** The run whose park detached this workspace. */
  runId: string;
  /** The commit the park left HEAD on. */
  headSha: string;
}

export function parkPreservedSlotIds(
  runs: ReadonlyArray<Pick<Run, 'id' | 'slotId' | 'park'>>,
): Map<string, ParkPreservedWorkspace[]> {
  // ALL claims for a slot, not the last one written. Runs are not enumerated in
  // parking order, so keeping one claim per slot let an older record overwrite
  // the one that actually matches the checkout — and the exception then failed
  // for a slot it should have covered.
  const preserved = new Map<string, ParkPreservedWorkspace[]>();
  for (const run of runs) {
    const workspace = run.park?.preservedWorkspace;
    if (!run.park || !workspace?.detachedAt) continue;
    // The slot the detach physically HAPPENED on, which is not the run's slot
    // once a restore has re-homed it: the re-home moves `run.slotId` and the
    // record's `slotId` to the new home while the detached HEAD stays behind in
    // the old slot's working tree. Keying on the run would move the exemption
    // to a slot that is not detached and strip it from the one that is.
    const slotId = parkOriginalSlotId(run.park, run.slotId);
    if (!slotId) continue;
    const claims = preserved.get(slotId);
    const claim = { runId: run.id, headSha: workspace.headSha };
    if (claims) claims.push(claim);
    else preserved.set(slotId, [claim]);
  }
  return preserved;
}

export function isDispatchStaleBranch(
  slot: SlotStatus,
  projectConfigs?: Readonly<Record<string, SlotScoringProjectConfig>>,
  parkPreserved?: ReadonlyMap<string, ParkPreservedWorkspace[]>,
): boolean {
  // Scoped exception, dispatch only. ADR-054 `free-slot` detaches the parked
  // branch precisely so the next occupant's `git reset --hard` cannot move it,
  // and the branch ref survives at the recorded tip. Without this the freed
  // slot carries the stale penalty and a lone freed slot forces an operator
  // pick. A plain detached slot stays stale everywhere, including
  // `slot.release`'s unmerged-work refusal.
  //
  // Matching the SLOT ID is not enough. A park record outlives the checkout it
  // describes: once a successor has taken the slot and left its own detached
  // commits behind, the stale record would keep suppressing the penalty over
  // work nobody has accounted for. So the current checkout has to be evidence
  // for itself — either the slot still sits on the exact commit the park
  // detached to, or the slot row still names that park's run as its owner.
  if (slot.branch === DETACHED_HEAD_BRANCH) {
    const claims = parkPreserved?.get(slot.slot) ?? [];
    const matched = claims.some(
      (claim) =>
        (slot.headSha !== undefined && slot.headSha === claim.headSha) ||
        (slot.currentRunId != null && slot.currentRunId === claim.runId),
    );
    if (matched) return false;
  }
  return isSlotRefreshStaleBranch(
    slot.branch ?? '',
    slotTrackingConfigForSlot(slot, projectConfigs),
    {
      session: slot.session,
      slotId: slot.slot,
      linkedWorktree: slot.linkedWorktree,
    },
  );
}

export function slotScore(
  slot: SlotStatus,
  targetBranch?: string,
  options?: {
    familyId?: string | null;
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
  if (!isCdpLive(slot.health.cdp)) score += CDP_MISSING_PENALTY;
  if (!slot.health.device.endsWith(':OK')) score += DEVICE_MISSING_PENALTY;
  if (!['OK', 'not-required'].includes(slot.health.fixtures)) score += FIXTURE_STALE_PENALTY;
  return score;
}

export interface SlotSelectionPlan {
  params: DispatchPreviewParams;
  projectConfigs?: Readonly<Record<string, SlotScoringProjectConfig>>;
}

export interface SlotSelectionRefusal {
  refusal: string;
}

export type SlotSelectionPlans = ReadonlyMap<string, SlotSelectionPlan | SlotSelectionRefusal>;

export interface SlotSelectionOptions {
  requiredCapabilities?: readonly string[];
  capabilityCatalogs?: SlotCapabilityCatalogs;
  allowedSlots?: string[] | null;
  targetBranch?: string | null;
  releasableBranchHolderIds?: ReadonlySet<string>;
  familyId?: string | null;
  lane?: string | null;
  variant?: string | null;
  requiredPrepareProfile?: string | null;
  projectConfigs?: Readonly<Record<string, SlotScoringProjectConfig>>;
  pressureRejectedMachines?: ReadonlySet<string>;
  automaticLoads?: ReadonlyMap<string, AutomaticSlotLoad>;
  /**
   * Caller intent before internal narrowing: an explicit slot or a one-slot operator
   * allowlist (ADR-054 `isPinnedSlotSelection`). Exempts the physical device policy.
   */
  pinnedSlotSelection?: boolean;
  parkPreservedSlotIds?: ReadonlyMap<string, ParkPreservedWorkspace[]>;
  skipPrepare?: boolean;
  plans?: SlotSelectionPlans;
  /** The run's runner override and model, checked against the slot's node by `modelNodeBlocker`. */
  runner?: string | null;
  model?: string | null;
  /** Per-node runner catalog check (`runnerModelNodeBlocker`); absent skips it. */
  modelNodeBlocker?: (runner: string, model: string, machine: string) => string | null;
  /** Prefer a node that last listed the model; never refuses a candidate. */
  modelNodePreference?: (runner: string, model: string, machine: string) => boolean;
}

/** Fresh catalog evidence may refuse a model on a node. */
export function slotModelNodeBlocker(
  slot: Pick<SlotStatus, 'machine' | 'runner'>,
  options?: Pick<SlotSelectionOptions, 'runner' | 'model' | 'modelNodeBlocker'>,
): string | null {
  if (!options?.model || !options.modelNodeBlocker) return null;
  return options.modelNodeBlocker(options.runner || slot.runner || '', options.model, slot.machine);
}

/** One candidate context supplies eligibility and score; a missing scoped plan refuses. */
export function slotSelectionOptionsFor(
  slot: Pick<SlotStatus, 'slot'>,
  fallback: SlotSelectionOptions = {},
): SlotSelectionOptions | undefined {
  if (!fallback.plans) return fallback;
  const plan = fallback.plans.get(slot.slot);
  if (!plan || 'refusal' in plan) return undefined;
  return {
    ...fallback,
    ...plan.params,
    targetBranch: plan.params.targetBranch ?? fallback.targetBranch,
    requiredPrepareProfile: plan.params.prepareProfile ?? null,
    skipPrepare: plan.params.skipPrepare,
    projectConfigs: plan.projectConfigs,
  };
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

/** A machine's automatic-dispatch cap, enforced again when a claim commits. */
export interface MachineRunCap {
  machine: string;
  maxConcurrentRuns: number;
}

/**
 * Why claiming `slotId` would exceed its machine's cap, counted over the status rows of the
 * same serialized claim write, so concurrent claims on different slots cannot both pass.
 */
export function machineRunCapRefusal(
  cap: MachineRunCap,
  slotId: string,
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
): string | null {
  const busy = rows.filter(
    (row) =>
      row.slot !== slotId && row.machine === cap.machine && row.lifecycle === SLOT_LIFECYCLE.busy,
  ).length;
  return busy >= cap.maxConcurrentRuns
    ? `Machine ${cap.machine} runs ${busy} of max_concurrent_runs ${cap.maxConcurrentRuns}`
    : null;
}

/**
 * Add each machine whose busy slots reach its `maxConcurrentRuns` to the automatic
 * load exclusions, so a capped machine is skipped, waited for and exempted for pins
 * exactly like a node under CPU load. `slots` must be the whole fleet: the cap counts
 * busy slots of every project on the machine.
 */
export function withMachineRunCaps(
  slots: readonly SlotStatus[],
  loads: ReadonlyMap<string, AutomaticSlotLoad> | undefined,
  pinned: boolean,
): ReadonlyMap<string, AutomaticSlotLoad> | undefined {
  const busy = new Map<string, number>();
  const caps = new Map<string, number>();
  for (const slot of slots) {
    const cap = slot.machineDispatch?.maxConcurrentRuns;
    if (cap === undefined) continue;
    caps.set(slot.machine, cap);
    if (slot.lifecycle === SLOT_LIFECYCLE.busy)
      busy.set(slot.machine, (busy.get(slot.machine) ?? 0) + 1);
  }
  const capped = [...caps].filter(([machine, cap]) => (busy.get(machine) ?? 0) >= cap);
  if (capped.length === 0) return loads;
  const merged = new Map(loads);
  for (const [machine, cap] of capped) {
    const load = loads?.get(machine);
    merged.set(machine, {
      cpuIdlePercent: load?.cpuIdlePercent ?? null,
      sampledAt: load?.sampledAt ?? null,
      threshold: load?.threshold ?? 0,
      skipped: !pinned,
      reason: `Machine ${machine} runs ${busy.get(machine)} of max_concurrent_runs ${cap}${
        pinned
          ? '; explicitly pinned slot, dispatch continues'
          : '; skipped for automatic selection'
      }.`,
    });
  }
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
  const after = options?.automaticLoads?.get(b.machine)?.cpuIdlePercent ?? -Infinity;
  return before === after ? 0 : before > after ? -1 : 1;
}

export function automaticSlotLoadBlocker(
  slot: Pick<SlotStatus, 'machine'>,
  options?: Pick<SlotSelectionOptions, 'automaticLoads'>,
): string | null {
  const load = options?.automaticLoads?.get(slot.machine);
  return load?.skipped ? load.reason : null;
}

export interface SlotLoadWait {
  reason: string;
  slotId: string;
}

/** No slot in the requested scope can take the dispatch now; the message says why. */
export class NoDispatchableSlotError extends Error {}

export class AutomaticSlotLoadWaitError extends NoDispatchableSlotError {
  constructor(
    message: string,
    readonly wait: SlotLoadWait,
  ) {
    super(message);
  }
}

export function findBestSlot(
  slots: SlotStatus[],
  project: string,
  options?: SlotSelectionOptions,
): SlotStatus | null {
  const candidates = slots
    .filter((s) => {
      const selected = slotSelectionOptionsFor(s, options);
      if (!selected) return false;
      const allow = selected.allowedSlots?.length ? new Set(selected.allowedSlots) : null;
      if (s.project !== project || !isFreeSlot(s) || (allow && !allow.has(s.slot))) return false;
      if (slotRepoBlocker(s, selected) || automaticSlotLoadBlocker(s, selected)) return false;
      if (slotCapabilityBlocker(s.slot, selected.requiredCapabilities, selected.capabilityCatalogs))
        return false;
      if (slotModelNodeBlocker(s, selected)) return false;
      if (selected.pressureRejectedMachines?.has(s.machine)) return false;
      if (
        slotBranchCheckoutBlocker(
          s,
          slots,
          selected.targetBranch,
          selected.releasableBranchHolderIds,
        )
      )
        return false;
      if (companionResourceBlocker(s, selected.requiredPrepareProfile)) return false;
      if (unattachedDeviceBlocker(s) || physicalDevicePolicyBlocker(s, selected)) return false;
      if (
        !s.currentRunId &&
        !s.currentFamilyId &&
        !s.currentLane &&
        !s.currentVariant &&
        !s.currentTicketOrPr &&
        !s.currentFlowType
      )
        return true;
      const policy = evaluateSlotIdentityPolicy(
        {
          runId: s.currentRunId,
          ticket: s.currentTicketOrPr,
          flow: s.currentFlowType,
          familyId: s.currentFamilyId,
          lane: s.currentLane,
          variant: s.currentVariant,
        },
        {
          familyId: selected.familyId,
          lane: selected.lane,
          variant: selected.variant,
        },
      );
      return policy.action !== 'block';
    })
    .sort((a, b) => {
      const before = slotSelectionOptionsFor(a, options)!;
      const after = slotSelectionOptionsFor(b, options)!;
      return (
        compareSlotModelAvailability(a, b, options) ||
        compareDispatchPriority(a, b) ||
        compareSlotLoads(a, b, options) ||
        slotScore(a, before.targetBranch ?? undefined, before) -
          slotScore(b, after.targetBranch ?? undefined, after)
      );
    });
  if (candidates.length === 0) return null;
  // Prefer live CDP only when model availability, machine priority and node load match.
  const cdpCandidates = candidates.filter(
    (s) =>
      compareSlotModelAvailability(s, candidates[0], options) === 0 &&
      compareDispatchPriority(s, candidates[0]) === 0 &&
      compareSlotLoads(s, candidates[0], options) === 0 &&
      isCdpLive(s.health.cdp),
  );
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

export function slotBranchCheckoutBlocker(
  slot: SlotStatus,
  slots: readonly SlotStatus[],
  targetBranch?: string | null,
  releasableBranchHolderIds?: ReadonlySet<string>,
): SlotStatus | null {
  if (!targetBranch || !slot.linkedWorktree || slot.branch === targetBranch) return null;
  return (
    slots.find(
      (other) =>
        other.slot !== slot.slot &&
        other.project === slot.project &&
        other.machine === slot.machine &&
        !releasableBranchHolderIds?.has(other.slot) &&
        other.linkedWorktree &&
        other.branch === targetBranch,
    ) ?? null
  );
}

export function validateSlotForTargetBranch(
  slot: SlotStatus,
  slots: readonly SlotStatus[],
  targetBranch?: string | null,
  options?: { allowWorking?: boolean; releasableBranchHolderIds?: ReadonlySet<string> },
): string | null {
  const baseError = validateSlot(slot, options);
  if (baseError) return baseError;
  const blocker = slotBranchCheckoutBlocker(
    slot,
    slots,
    targetBranch,
    options?.releasableBranchHolderIds,
  );
  if (!blocker) return null;
  return `Branch ${targetBranch} is already checked out by linked worktree slot ${blocker.slot}`;
}

export function validateSlotForDispatch(
  slot: SlotStatus,
  slots: readonly SlotStatus[],
  options?: {
    targetBranch?: string | null;
    releasableBranchHolderIds?: ReadonlySet<string>;
    requiredPrepareProfile?: string | null;
    allowWorking?: boolean;
    skipPrepare?: boolean;
    requiredCapabilities?: readonly string[];
    capabilityCatalogs?: SlotCapabilityCatalogs;
    automaticLoads?: ReadonlyMap<string, AutomaticSlotLoad>;
    /**
     * An operator-named slot (a pin or a pick). Fleet device health can be minutes
     * old, so a phone plugged back in is left to dispatch's own live check.
     */
    explicitSlot?: boolean;
    projectConfigs?: Readonly<Record<string, SlotScoringProjectConfig>>;
    pinnedSlotSelection?: boolean;
  } & Pick<SlotSelectionOptions, 'runner' | 'model' | 'modelNodeBlocker'>,
): string | null {
  return (
    automaticSlotLoadBlocker(slot, options) ??
    validateSlotForTargetBranch(slot, slots, options?.targetBranch, {
      allowWorking: options?.allowWorking,
      releasableBranchHolderIds: options?.releasableBranchHolderIds,
    }) ??
    companionResourceBlocker(slot, options?.requiredPrepareProfile) ??
    (options?.explicitSlot
      ? null
      : (unattachedDeviceBlocker(slot) ?? physicalDevicePolicyBlocker(slot, options))) ??
    slotCapabilityBlocker(slot.slot, options?.requiredCapabilities, options?.capabilityCatalogs) ??
    slotModelNodeBlocker(slot, options) ??
    slotRepoBlocker(slot, options)
  );
}

/** Only transient automatic load exclusion can use the engine's queue/reselection path. */
export function automaticSlotLoadWait(
  slot: SlotStatus,
  slots: SlotStatus[],
  options?: SlotSelectionOptions,
): SlotLoadWait | null {
  const reason = automaticSlotLoadBlocker(slot, options);
  if (
    !reason ||
    !isFreeSlot(slot) ||
    options?.pressureRejectedMachines?.has(slot.machine) ||
    validateSlotForDispatch(slot, slots, { ...options, automaticLoads: undefined })
  )
    return null;
  return { slotId: slot.slot, reason: `Waiting for node load: ${reason}` };
}

/**
 * Why prepare cannot run in this slot's repo (fleet refresh's `repoBlocker`),
 * or null. A run that skips prepare keeps the slot's checkout, so the blocker
 * does not apply to it.
 */
export function slotRepoBlocker(
  slot: Pick<SlotStatus, 'repoBlocker'>,
  options?: { skipPrepare?: boolean },
): string | null {
  if (options?.skipPrepare || !slot.repoBlocker) return null;
  return `Slot repo cannot prepare: ${slot.repoBlocker}`;
}

export function validateSlot(
  slot: SlotStatus,
  options?: { allowWorking?: boolean },
): string | null {
  if (slot.lifecycle === 'disabled' || slot.enabled === false)
    return slot.repoBlocker ?? 'Slot is disabled';
  if (slot.lifecycle === 'manual') return 'Slot is in manual mode';
  if (slot.agent === 'working' && !options?.allowWorking) return 'Agent is working';
  if (slot.lifecycle === 'busy') return `Slot is busy (${slot.phase ?? 'unknown'})`;
  return null;
}

export function evaluateSlotIdentityPolicy(
  existing: {
    runId?: string | null;
    ticket?: string | null;
    flow?: string | null;
    familyId?: string | null;
    lane?: string | null;
    variant?: string | null;
  },
  requested: {
    runId?: string | null;
    ticket?: string | null;
    flow?: string | null;
    familyId?: string | null;
    lane?: string | null;
    variant?: string | null;
    /**
     * When set, the requested run was forked from a known sibling run
     * (collision-redirect or "Re-run alongside"). Allows landing on a fresh
     * (all-null) slot — the parent reference is the legitimacy signal that
     * stand-in for the missing slot identity. Without this, the strict-comparison
     * branch below would block every forked comparison from claiming a freshly
     * prepared slot.
     */
    parentRunId?: string | null;
  },
  mode?: 'interactive' | 'autonomous' | 'validation',
): { action: 'allow' | 'warn' | 'scrub' | 'block'; strictComparison: boolean } {
  const strictComparison = requested.lane === 'comparison';
  const sameRun = strictComparison
    ? Boolean(existing.runId && requested.runId && existing.runId === requested.runId)
    : !existing.runId || !requested.runId || existing.runId === requested.runId;
  if (sameRun) return { action: 'allow', strictComparison: requested.lane === 'comparison' };
  const slotIsFresh = !existing.runId && !existing.familyId && !existing.lane;
  if (strictComparison && slotIsFresh && (requested.parentRunId || requested.familyId)) {
    // Comparison run landing on a freshly-prepared slot. A `parentRunId`
    // proves a legitimate fork; a `familyId` proves a legitimate sibling
    // cluster (or the family root, where familyId == runId). A fully-null
    // slot has no residual identity to clash with, so allow the claim.
    return { action: 'allow', strictComparison };
  }
  if (strictComparison && (!existing.runId || !existing.familyId || !existing.lane)) {
    return { action: mode === 'validation' ? 'scrub' : 'block', strictComparison };
  }
  const sameTaskFamily =
    !existing.ticket || !requested.ticket || existing.ticket === requested.ticket;
  const sameFlow = !existing.flow || !requested.flow || existing.flow === requested.flow;
  const sameFamilyIdentity = strictComparison
    ? existing.familyId === requested.familyId
    : !existing.familyId || !requested.familyId || existing.familyId === requested.familyId;
  const sameLane = strictComparison
    ? existing.lane === requested.lane
    : !existing.lane || !requested.lane || existing.lane === requested.lane;
  const sameVariant = strictComparison
    ? (existing.variant ?? null) === (requested.variant ?? null)
    : !existing.variant || !requested.variant || existing.variant === requested.variant;
  const sameFamilyFollowUp = Boolean(
    existing.familyId &&
    requested.familyId &&
    existing.familyId === requested.familyId &&
    sameLane &&
    sameVariant,
  );

  if (
    (sameTaskFamily && sameFlow && sameFamilyIdentity && sameLane && sameVariant) ||
    sameFamilyFollowUp
  ) {
    const legacyIdentity = !strictComparison && (!existing.familyId || !existing.lane);
    return { action: legacyIdentity ? 'warn' : 'allow', strictComparison };
  }
  return { action: mode === 'validation' ? 'scrub' : 'block', strictComparison };
}

export function buildSlotClaimStatus(params: {
  runId?: string | null;
  taskId: string;
  flowSubdir: string;
  taskFolderId: string;
  flowType: string | null;
  mode?: 'interactive' | 'autonomous' | 'validation';
  runner: string;
  model: string;
  currentRun?: { familyId?: string | null; lane?: string | null; variant?: string | null } | null;
  fallbackLane?: string | null;
  fallbackVariant?: string | null;
}) {
  return {
    lifecycle: 'busy',
    phase: 'dispatching',
    task_id: params.taskId,
    task_file: `${params.flowSubdir}/${params.taskFolderId}`,
    current_run_id: params.runId ?? null,
    current_flow_type: params.flowType || null,
    current_ticket_or_pr: params.taskId,
    current_mode: params.mode ?? null,
    current_family_id: params.currentRun?.familyId ?? null,
    current_lane: params.currentRun?.lane ?? params.fallbackLane ?? null,
    current_variant: params.currentRun?.variant ?? params.fallbackVariant ?? null,
    dispatched_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    completed_at: null,
    runner: params.runner,
    model: params.model,
  };
}

/** The teardown hold a finished run leaves while another run on its slot is still active. */
export function activeRunOnSlotReason(runId: string): string {
  return `Another active run ${runId} uses this slot`;
}

/** A run that may inherit its parent's warm worker, and with it the parent's slot. */
export type WarmChildClaimant = Pick<
  Run,
  'id' | 'status' | 'slotId' | 'parentRunId' | 'engineState'
> &
  Partial<Pick<Run, 'steps'>>;

/**
 * A warm child before its own claim: the row still names its parent, as owner or as the
 * owner of a pending cleanup. The child's steps before dispatch do not hold this row yet;
 * once its dispatch is done, the row must name the child.
 */
export function warmChildAwaitsParentRow(
  run: WarmChildClaimant,
  row: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!row || !run.parentRunId || !run.engineState?.flags?.warmSessionReuse) return false;
  if (run.steps?.some((step) => step.name === 'dispatch' && step.status === 'done')) return false;
  if (TERMINAL_RUN_STATUSES.includes(run.status as RunStatus) || row.slot !== run.slotId)
    return false;
  if (row.current_run_id === run.id) return false;
  if (row.handoff_run_id && row.handoff_run_id !== run.id) return false;
  return (
    row.current_run_id === run.parentRunId ||
    (!row.current_run_id && row.cleanup_run_id === run.parentRunId)
  );
}

/**
 * The hold the parent's cleanup wrote only because this warm child was already active
 * (`activeRunOnSlotReason`). The parent stopped nothing for it, so the child may claim it.
 */
export function parentHoldForWarmChild(
  row: Readonly<Record<string, unknown>> | null | undefined,
  run: WarmChildClaimant,
): boolean {
  return Boolean(
    row &&
    row.lifecycle === 'held' &&
    row.phase === 'occupied' &&
    !row.current_run_id &&
    row[SLOT_CLEANUP_STOP_UNCONFIRMED] !== true &&
    !row[SLOT_RELEASING_SINCE] &&
    !row.cleanup_release_token &&
    !row.workspace_recovery &&
    row.held_reason === activeRunOnSlotReason(run.id) &&
    warmChildAwaitsParentRow(run, row),
  );
}

/** The hold fields a claim of the parent's hold clears with ownership. */
export const PARENT_HOLD_CLAIM_FIELDS = { held_reason: null, cleanup_run_id: null } as const;

/**
 * Refuse CAS claims during teardown or while retained workspace occupants
 * hold the slot. A stale fleet selection must not overwrite either protection.
 * The parent's hold for its warm child does not refuse that child.
 */
export function slotClaimBlockedByRelease(
  slot: SlotClaimStatus,
  claimant?: WarmChildClaimant,
): 'occupied' | 'releasing' | null {
  if (slot.lifecycle === 'held' && slot.phase === 'occupied')
    return claimant && parentHoldForWarmChild(slot, claimant) ? null : 'occupied';
  return slot.phase === SLOT_PHASE_RELEASING ? 'releasing' : null;
}

interface SlotOwnerRun {
  status: string;
  park?: Run['park'];
  steps?: Run['steps'];
}

function hasBlockedWorker(run: SlotOwnerRun | undefined): boolean {
  return Boolean(
    run?.status === 'blocked' &&
    run.steps &&
    blockedWorkerRecoveryStep({ status: run.status, steps: run.steps }),
  );
}

/**
 * Claim exclusivity: an existing owner blocks the claim unless it is the
 * claiming run itself, or a run that no longer exists / has gone terminal.
 * Shared by find-slot selection and the ci-watch replay reclaim so the rule
 * cannot drift between writers.
 */
export function slotClaimBlockedByLiveOwner(
  slot: Readonly<Record<string, unknown>>,
  runId: string,
  ownerRunLookup: (id: string) => SlotOwnerRun | undefined,
): string | null {
  const owner = typeof slot.current_run_id === 'string' ? slot.current_run_id : '';
  if (!owner || owner === runId) return null;
  const ownerRun = ownerRunLookup(owner);
  if (
    !ownerRun ||
    (TERMINAL_RUN_STATUSES.includes(ownerRun.status as RunStatus) && !hasBlockedWorker(ownerRun))
  )
    return null;
  return `slot is claimed by live run ${owner}`;
}

/**
 * What a terminal (failed/blocked) run may do to its slot: full reset only
 * when it owns the slot AND no other run holds a handoff reservation; an
 * owner with a pending foreign reservation releases ownership but keeps the
 * reservation (the incoming nudge's delivery is mid-flight — clearing it
 * would strand that run after its prompt already landed); a run that merely
 * held a reservation clears just that reservation (the prior owner's worker
 * is still running and must not be marked ready); a run named nowhere on the
 * slot touches nothing.
 */
export function failedRunSlotCleanup(
  slot: Readonly<Record<string, unknown>>,
  runId: string,
  ownerRunLookup: (id: string) => SlotOwnerRun | undefined,
  options: {
    /**
     * The run blocked because it declined to replace the slot's live retained
     * worker (a retained-session handoff hold). That worker is the thing being
     * preserved for the operator, so a reservation holder only clears its
     * reservation even when the recorded owner is already terminal: escalating
     * to a reset would tear the worker down and publish the slot ready.
     */
    preserveRetainedWorker?: boolean;
  } = {},
): 'reset' | 'release-keep-handoff' | 'clear-reservation' | 'none' {
  // ADR-054 `free-slot`: a gate-parked run's slot is never this cleanup's to
  // take. In flight, the run still owns the row, so the plan below would read
  // 'reset' and publish the slot ready while resources are still stopping and
  // the parked branch may still be checked out — dispatch could then prepare
  // over it, and the park's own release CAS would fail. Once freed, the row
  // belongs to a successor and resetting it would tear down that run's work.
  // Decided here, in the shared plan, so every failure path inherits it.
  const failing = ownerRunLookup(runId);
  if (failing && isGateParkInFlightOrFreed(failing)) return 'none';
  const owner = typeof slot.current_run_id === 'string' ? slot.current_run_id : '';
  const reserved = typeof slot.handoff_run_id === 'string' ? slot.handoff_run_id : '';
  if (owner === runId) {
    // A worker waiting for an answer still owns its checkout and live session.
    // Releasing it here lets dispatch prepare over the uncommitted fix before
    // fleet reconciliation restores the blocked run's lease.
    if (hasBlockedWorker(failing)) return 'none';
    return reserved && reserved !== runId ? 'release-keep-handoff' : 'reset';
  }
  if (reserved === runId) {
    if (options.preserveRetainedWorker) return 'clear-reservation';
    // The reservation holder is the sanctioned successor: when the recorded
    // owner is missing or terminal (fresh reuse terminalizes it before the
    // teardown that then failed), nobody else will ever tear this slot down —
    // a bare reservation clear would strand it busy under a dead owner, or
    // leak the preserved worker on an unowned row. Only a LIVE owner keeps
    // the slot, in which case just the reservation is cleared.
    const ownerRun = owner ? ownerRunLookup(owner) : undefined;
    const ownerLive =
      ownerRun != null && !TERMINAL_RUN_STATUSES.includes(ownerRun.status as RunStatus);
    return ownerLive ? 'clear-reservation' : 'reset';
  }
  return 'none';
}

export function assertAllowedSlotSelection(run: Pick<Run, 'allowedSlots'>, slotId: string): void {
  if (run.allowedSlots?.length && !run.allowedSlots.includes(slotId)) {
    throw new Error(`Picked slot '${slotId}' is not in the allowed slot list; pick a slot again`);
  }
}

/**
 * Eligibility gate for an operator-picked slot id (decision-card 'pick'):
 * selectionData is unconstrained, so the id must resolve to a live pool
 * member of the run's project that dispatch may target — never a
 * missingFromPool ghost, a disabled slot, another project's slot, or a
 * manual/disabled lifecycle. Busy/reserved refusal stays with the claim CAS.
 */
export function pickedSlotIneligibility(
  slot: Pick<SlotStatus, 'enabled' | 'lifecycle' | 'missingFromPool' | 'project'> | undefined,
  project: string,
): string | null {
  if (!slot) return 'not in the fleet';
  if (slot.missingFromPool) return 'missing from the pool';
  if (slot.project !== project) return `belongs to project '${slot.project}'`;
  if (!slot.enabled) return 'disabled in the pool';
  if (slot.lifecycle === SLOT_LIFECYCLE.disabled || slot.lifecycle === SLOT_LIFECYCLE.manual) {
    return `lifecycle is '${slot.lifecycle}'`;
  }
  return null;
}

/**
 * Handoff reservation: an operator-approved nudge takeover reserves the slot
 * for exactly one incoming run across the delivery window (ownership stays
 * with the prior run until nudgeDispatch's post-delivery handoff). Any other
 * claim — including a second takeover — must refuse a foreign reservation,
 * or two nudges could deliver to the same worker and split-brain it.
 */
export function slotClaimBlockedByHandoff(
  slot: Readonly<Record<string, unknown>>,
  runId: string,
): string | null {
  const reserved = typeof slot.handoff_run_id === 'string' ? slot.handoff_run_id : '';
  if (!reserved || reserved === runId) return null;
  return `slot is reserved for handoff to run ${reserved}`;
}

/**
 * Everything that refuses an ordinary (non-takeover) claim, first match wins,
 * with the holder spelled out. The find-slot claim CAS and its refusal message
 * both read this, so a new blocker cannot reach one and miss the other.
 */
export function slotClaimBlocker(
  slot: Readonly<Record<string, unknown>>,
  runId: string,
  ownerRunLookup: (id: string) => { status: string } | undefined,
): { kind: 'releasing' | 'occupied' | 'handoff' | 'live-owner'; detail: string } | null {
  const release = slotClaimBlockedByRelease(slot);
  if (release === 'releasing') {
    const since = slot[SLOT_RELEASING_SINCE];
    return {
      kind: 'releasing',
      detail: `release in progress since ${typeof since === 'string' ? since : 'an unknown time'}`,
    };
  }
  if (release === 'occupied') {
    const reason = slot.held_reason;
    return { kind: 'occupied', detail: typeof reason === 'string' ? reason : 'no reason recorded' };
  }
  const handoff = slotClaimBlockedByHandoff(slot, runId);
  if (handoff) return { kind: 'handoff', detail: handoff };
  const owner = slotClaimBlockedByLiveOwner(slot, runId, ownerRunLookup);
  if (!owner) return null;
  const status = ownerRunLookup(String(slot.current_run_id))?.status;
  return { kind: 'live-owner', detail: `${owner} (${status})` };
}

/**
 * Error code carried by refused slot claims — the thrower never owned the
 * slot, so failure handling must not reset it.
 */
export const SLOT_CLAIM_REFUSED_CODE = 'SLOT_CLAIM_REFUSED';

export function isSlotClaimRefusedError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === SLOT_CLAIM_REFUSED_CODE
  );
}
