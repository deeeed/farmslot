import { createHash } from 'node:crypto';

import {
  isTerminalRunStatus,
  type MachineParkCurrentStep,
  MachineParkEligibilityCodes,
  type MachineParkPhase,
  type MachineParkRecord,
  type MachineParkResource,
  type MachinePauseMode,
  type MachinePausePreviewRun,
  type MachinePauseReviewedTarget,
  type MachinePauseSelector,
  needsGateParkRestore,
  type Run,
} from '@farmslot/protocol';

import { RunnerParkStopError } from '../runners/session-lifecycle.js';
import { RunnerProcessProbeError } from '../runners/session-process.js';

import type { Fleet } from './types.js';

export function isSlotBusyRestoreRefusal(code: string, reason: string): boolean {
  if (code === MachineParkEligibilityCodes.restoreSlotTaken) return true;
  return (
    code === MachineParkEligibilityCodes.restoreNoRehomeTarget && /sustained pressure/i.test(reason)
  );
}

export function selectPauseRuns(
  runs: Run[],
  fleet: Fleet,
  machine: string,
  selector: MachinePauseSelector,
): Run[] {
  const machineSlots = new Set(
    fleet.slots.filter((slot) => slot.machine === machine).map((slot) => slot.slot),
  );
  const machineRuns = runs.filter(
    (run) =>
      !isTerminalRunStatus(run.status) && Boolean(run.slotId && machineSlots.has(run.slotId)),
  );
  if (selector.kind === 'include') {
    for (const id of selector.runIds) {
      const run = runs.find((candidate) => candidate.id === id);
      if (!run) throw new Error(`Run not found: ${id}`);
      if (!machineRuns.some((candidate) => candidate.id === id)) machineRuns.push(run);
    }
  }
  return machineRuns.sort((a, b) => a.id.localeCompare(b.id));
}

export function selectRestoreRuns(
  runs: Run[],
  machine: string,
  selector: MachinePauseSelector,
): Run[] {
  const parked = runs.filter(
    (run) =>
      run.park?.machine === machine &&
      run.park.phase !== 'restored' &&
      run.park.phase !== 'cancelled',
  );
  if (selector.kind === 'include') {
    for (const id of selector.runIds) {
      if (!parked.some((candidate) => candidate.id === id)) {
        throw new Error(`No machine park record found for run: ${id}`);
      }
    }
  }
  return parked.sort((a, b) => a.id.localeCompare(b.id));
}

export function assertExecutablePreview(
  runs: MachinePausePreviewRun[],
  reviewed: MachinePauseReviewedTarget[],
): void {
  const selected = runs.filter((run) => run.selected);
  if (selected.length === 0) throw new Error('machine pause selection resolved to no runs');
  const rejected = selected.filter((run) => !run.eligibility.eligible);
  if (rejected.length > 0) {
    throw new Error(
      `batch rejected before mutation: ${rejected.map((run) => `${run.runId}: ${run.eligibility.reason}`).join('; ')}`,
    );
  }
  assertExactTargets(
    selected.map((run) => ({ runId: run.runId, generation: run.generation })),
    reviewed,
  );
}

export function assertReviewedRecords(
  records: MachineParkRecord[],
  reviewed: MachinePauseReviewedTarget[],
  previewId: string,
): void {
  if (records.some((record) => record.previewId !== previewId)) {
    throw new Error('operationId was already used for a different preview');
  }
  assertExactTargets(
    records.map((record) => ({ runId: record.runId, generation: record.generation })),
    reviewed,
  );
}

export function assertExactTargets(
  expected: MachinePauseReviewedTarget[],
  actual: MachinePauseReviewedTarget[],
): void {
  const normalize = (items: MachinePauseReviewedTarget[]) =>
    [...items]
      .map((item) => `${item.runId}:${item.generation}`)
      .sort()
      .join('|');
  if (normalize(expected) !== normalize(actual)) {
    throw new Error('reviewedTargets do not exactly match the current preview; refusing widening');
  }
}

export function currentRunStep(run: Run): MachineParkCurrentStep | null {
  const index = run.steps.findIndex((step) => step.status === 'running');
  if (index < 0) return null;
  return { index, name: run.steps[index]!.name, status: run.steps[index]!.status };
}

export function recoveryHandleKey(runId: string, generation: number): string {
  return `${runId}:${generation}`;
}

export function buildMachineParkingContinuationPrompt(
  run: Pick<Run, 'id' | 'project' | 'ticketOrPr' | 'taskFile'>,
  record: MachineParkRecord,
): string {
  const step = record.prePauseCurrentStep;
  const delta = record.detachedWatchDelta;
  return [
    `Continue Farmslot run ${run.id} after machine restore.`,
    `Project: ${run.project}`,
    `Work item: ${run.ticketOrPr}`,
    `Machine: ${record.machine}`,
    `Slot: ${record.slotId}`,
    `Prior orchestration state: ${record.prePauseStatus}`,
    `Prior step: ${step ? `${step.name} (index ${step.index})` : 'monitoring state'}`,
    ...(run.taskFile ? [`Task file: ${run.taskFile}`] : []),
    `Restore operation: ${record.operationId}`,
    ...(delta
      ? [
          `Wakeup delta (${delta.kind} at ${delta.detectedAt}): ${delta.summary}`,
          ...(delta.details ? [`Delta details:\n${delta.details}`] : []),
        ]
      : []),
    'Resume the persisted session from that monitoring step. Do not start a fresh run or repeat completed work.',
  ].join('\n');
}

export function selectedBySelector(runId: string, selector: MachinePauseSelector): boolean {
  if (selector.kind === 'all') return true;
  if (selector.kind === 'include') return selector.runIds.includes(runId);
  return !selector.runIds.includes(runId);
}

export function operationOutcome(
  records: MachineParkRecord[],
  successPhase: 'parked' | 'restored',
): 'complete' | 'partial' | 'failed' {
  if (records.length === 0) return 'failed';
  const completed = records.filter((record) => record.phase === successPhase).length;
  if (completed === records.length) return 'complete';
  return completed > 0 ? 'partial' : 'failed';
}

export function intentFailureRecords(
  records: readonly MachineParkRecord[],
  error: unknown,
  occurredAt: string,
): MachineParkRecord[] {
  return records.map((record) => ({
    ...structuredClone(record),
    phase: 'failed',
    updatedAt: occurredAt,
    errors: [
      ...record.errors,
      {
        phase: 'failed',
        action: 'intent.journal',
        code: 'INTENT_BATCH_NOT_DURABLE',
        message: `zero effects applied: ${messageOf(error)}`,
        occurredAt,
        retryable: true,
      },
    ],
  }));
}

/**
 * Whether this record's restore has to run the freed-slot stages.
 *
 * `slotFreedAt` is the marker a live record carries for exactly this, and it
 * survives until the last stage lands. The second clause is for records written
 * before that was true: they cleared the marker at their first stage, so the
 * only thing left saying the slot was ever freed is the disposition plus the
 * rebind that answered it. Without it those records take the retained path,
 * probe the pane a successor destroyed, and refuse RECOVERY_HANDLE_STALE with
 * no way forward.
 */
export function owesFreedSlotStages(record: MachineParkRecord): boolean {
  if (record.slotFreedAt) return true;
  return record.slotDisposition === 'freed' && Boolean(record.slotReboundAt);
}

/**
 * A release park that declared it would free the run's slot. Keyed on the
 * INTENT, because the callers that use it — the preview's `paused` relaxation
 * and the restore preflight — must admit a gate park whose release never
 * landed just as readily as one whose did.
 */
export function isGateParkRecord(record: MachineParkRecord): boolean {
  return record.mode === 'release' && record.slotDisposition === 'freed';
}

export function zeroEffectIntent(
  run: Run,
  record: MachineParkRecord,
  residuals: MachineParkRecord['residuals'],
): boolean {
  // A gate park preserves the run's status by design, so the status comparison
  // below says nothing about whether it had effects. Its two effects are the
  // workspace detach and the slot release; either one landing means the intent
  // was not zero-effect, and discarding the record would lose the only note of
  // which branch was taken out of the slot's working tree.
  //
  // Keyed on the OBLIGATION rather than on `slotFreedAt` alone, because a
  // record that cleared its freed marker at the rebind — everything written
  // before restores tracked their stages — otherwise reads as a park that never
  // touched anything. Zero-effect repair settles `restored` with no stages and
  // no proof, so choosing it for a record that still owes a restore drops the
  // consumption fence and the next answer skips the restoration entirely. A run
  // that owes a restore has had effects by definition: something freed or
  // re-bound its slot.
  if (needsGateParkRestore({ park: record })) return false;
  if (record.preservedWorkspace?.detachedAt) return false;
  // A released lease is an effect the residuals cannot show. A manifest that is
  // all `retain` resources reports every resource `running` by design, and a
  // lease-only manifest has no resources at all, so without this a park that
  // already gave up its leases would look untouched and its record — the only
  // note of which leases were released — would be deleted.
  if (
    record.resourceManifest.capabilityLeases.some(
      (lease) => lease.state !== 'held' && lease.state !== 'failed',
    )
  ) {
    return false;
  }
  if (run.status !== record.prePauseStatus) return false;
  if (
    record.phase !== 'intent-persisted' &&
    record.phase !== 'orchestration-pausing' &&
    record.phase !== 'failed' &&
    record.phase !== 'partial'
  ) {
    return false;
  }
  return (
    residuals.runner === 'running' &&
    residuals.resources.every((resource) => resource.state === 'running')
  );
}

export function zeroEffectRecord(run: Run, record: MachineParkRecord): boolean {
  return zeroEffectIntent(run, record, record.residuals);
}

/**
 * What a settled release park must observe for one manifest resource. A
 * retained resource that stopped is as much a failure as a stopped one that
 * kept running: both mean the park did not do what the catalog claims.
 * Records journalled before the metadata existed carry no `releaseEffect`,
 * and every one of those parks stopped every resource.
 */
export function expectedResidualState(resource: MachineParkResource): 'running' | 'stopped' {
  return resource.releaseEffect === 'retain' ? 'running' : 'stopped';
}

export function manifestResidualsSettled(
  record: MachineParkRecord,
  residuals: MachineParkRecord['residuals'],
): boolean {
  return record.resourceManifest.resources.every(
    (resource) =>
      residuals.resources.find((candidate) => candidate.resourceId === resource.resourceId)
        ?.state === expectedResidualState(resource),
  );
}

export function expectedRestoreRunnerState(
  record: MachineParkRecord,
): 'stopped' | 'stopped-or-live' {
  return record.phase === 'parked' ? 'stopped' : 'stopped-or-live';
}

export function settledPhase(phase: MachineParkPhase): boolean {
  return phase === 'parked' || phase === 'restored' || phase === 'cancelled';
}

export function assertMachine(machine: string): string {
  if (typeof machine !== 'string' || !machine.trim()) throw new Error('machine is required');
  if (machine !== machine.trim()) throw new Error('machine must not have surrounding whitespace');
  return machine;
}

export function assertPauseMode(mode: unknown): asserts mode is MachinePauseMode {
  if (!isPauseMode(mode)) {
    throw new Error("mode must be exactly 'orchestration' or 'release'");
  }
}

export function isPauseMode(mode: unknown): mode is MachinePauseMode {
  return mode === 'orchestration' || mode === 'release';
}

export function assertKnownMachine(machine: string, fleet: Fleet): void {
  if (
    !fleet.slots.some((slot) => slot.machine === machine) &&
    !fleet.machines?.some((candidate) => candidate.machine === machine)
  ) {
    throw new Error(`Machine not found: ${machine}`);
  }
}

export function assertSelector(selector: MachinePauseSelector): void {
  if (!selector || !['all', 'include', 'exclude'].includes(selector.kind)) {
    throw new Error('selector must be all, include, or exclude');
  }
  if (selector.kind === 'include' || selector.kind === 'exclude') {
    if (!Array.isArray(selector.runIds)) throw new Error('selector.runIds must be an array');
    if (selector.runIds.some((id) => typeof id !== 'string' || !id.trim())) {
      throw new Error('selector.runIds must contain non-empty run ids');
    }
    if (new Set(selector.runIds).size !== selector.runIds.length) {
      throw new Error('selector.runIds must not contain duplicates');
    }
  }
}

export function digestPreview(kind: string, value: unknown): string {
  return `${kind}-${createHash('sha256').update(stableJson(value)).digest('hex').slice(0, 24)}`;
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined && key !== 'createdAt' && key !== 'capturedAt')
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Prefer the failure's own typed code over the blanket `EFFECT_FAILED`. A park
 * that could not stop the runner because the host never answered the liveness
 * probe is a different operational problem from one whose runner ignored
 * `/exit`, and the record is where an operator reads that distinction.
 */
export function parkErrorCode(error: unknown): string {
  if (error instanceof RunnerParkStopError) {
    return error.code.replaceAll('-', '_').toUpperCase();
  }
  // A liveness probe can also throw straight past the stop wrapper — from a
  // pre-flight inspection, or from any other park effect that walks a pane
  // tree. Its own code is the operational fact worth recording.
  if (error instanceof RunnerProcessProbeError) {
    return error.code.replaceAll('-', '_').toUpperCase();
  }
  return 'EFFECT_FAILED';
}

export function lastError(record: MachineParkRecord): string {
  return record.errors.at(-1)?.message ?? `operation stopped in phase '${record.phase}'`;
}
