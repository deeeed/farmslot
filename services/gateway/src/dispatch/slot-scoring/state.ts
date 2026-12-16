import {
  DEFAULT_BRANCH,
  DETACHED_HEAD_BRANCH,
  isCdpLiveValue,
  isCompletionPrerequisiteFailure,
  isDispatchScoreStale,
  isSlotFreedByPark,
  isSlotRefreshStaleBranch,
  parkOriginalSlotId,
  type PhysicalDeviceSlotPolicy,
  type ProjectSlotSelectionConfig,
  type Run,
  type RunStatus,
  SLOT_STALE_BRANCH_SCORE_PENALTY,
  type SlotStatus,
  type SlotTrackingProjectConfig,
  TERMINAL_RUN_STATUSES,
} from '@farmslot/protocol';

export { isDispatchScoreStale, SLOT_STALE_BRANCH_SCORE_PENALTY };

const COMPANION_RESOURCE_IDS = ['ios-sim', 'android-emu', 'android-device'] as const;
const COMPANION_PREPARE_PROFILES = new Set([
  'sandbox-companion',
  'companion-warm',
  'companion-full',
]);

export function isFreeSlot(
  slot: Pick<
    SlotStatus,
    'missingFromPool' | 'lifecycle' | 'agent' | 'enabled' | 'manualReservation'
  >,
): boolean {
  // Ghost slots (status-file entries absent from live pools) can never be
  // dispatched — selecting one fails run creation with SLOT_NOT_FOUND.
  if (slot.missingFromPool) return false;
  // A slot disabled in its pool can still read `ready` until the next refresh, e.g. right after a
  // release writes its lifecycle; `enabled` already says it is held.
  if (slot.enabled === false) return false;
  if (slot.manualReservation) return false;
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
    !slot.manualReservation &&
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

export interface SlotScoringProjectConfig extends SlotTrackingProjectConfig {
  physicalDevices?: PhysicalDeviceSlotPolicy;
  /** project.json `defaults`: per-flow runner and model. */
  defaults?: Readonly<Record<string, { runner: string; model: string }>>;
}

/**
 * ADR-054 amendment (2026-10-31): under `slot_selection.physical_devices: on-request`,
 * automatic selection leaves physical device slots to runs that request a capability
 * (the capability check then decides) and to operator pins.
 */
export function physicalDevicePolicyBlocker(
  slot: Pick<SlotStatus, 'project' | 'platform' | 'resources'>,
  options?: {
    projectConfigs?: Readonly<Record<string, SlotScoringProjectConfig>>;
    requiredCapabilities?: readonly string[];
    pinnedSlotSelection?: boolean;
  },
): string | null {
  if (options?.pinnedSlotSelection || options?.requiredCapabilities?.length) return null;
  if (options?.projectConfigs?.[slot.project]?.physicalDevices !== 'on-request') return null;
  if (physicalDeviceSerial(slot) === null) return null;
  return 'Physical device slot is reserved for runs that request a device (project slot_selection.physical_devices = on-request)';
}

/** Map task profile flow labels to project default keys. */
export function flowTypeToKey(flowType: string): string {
  if (!flowType) return '';
  if (flowType.includes('review')) return 'review';
  if (flowType.includes('fix')) return 'fix';
  if (flowType.includes('dev')) return 'dev';
  return '';
}

/**
 * A project's `defaults` entry for a flow, as placement reads it: the exact flow type
 * (`defaults["fix-bug"]`) first, then the canonical launch key (`defaults.fix`). FIND_SLOT
 * persists the chosen runner and model on the run, and launch uses them; launch looks up only
 * the canonical key (`flowTypeToKey`) when the run carries none.
 */
export function projectFlowDefault<T>(
  defaults: Readonly<Record<string, T>> | undefined,
  flowType: string | null | undefined,
): T | undefined {
  if (!defaults || !flowType) return undefined;
  return defaults[flowType] ?? defaults[flowTypeToKey(flowType)];
}

export function projectConfigsFromProjects(
  projects: ReadonlyArray<{
    name: string;
    defaultBranch?: string;
    slotTrackingBranch?: string;
    slotSelection?: ProjectSlotSelectionConfig;
    defaults?: SlotScoringProjectConfig['defaults'];
  }>,
): Record<string, SlotScoringProjectConfig> {
  return Object.fromEntries(
    projects.map((p) => [
      p.name,
      {
        defaultBranch: p.defaultBranch ?? DEFAULT_BRANCH,
        slotTrackingBranch: p.slotTrackingBranch,
        physicalDevices: p.slotSelection?.physicalDevices ?? 'any',
        defaults: p.defaults,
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
