import {
  Events,
  type MachineParkCapabilityLease,
  type MachineParkError,
  type MachineParkPhase,
  type MachineParkRecord,
  type MachineParkRestoreEffect,
  type MachineParkRestoreProgress,
  type MachineParkRestoreRefusal,
  type MachineParkRestoreStage,
  type ResourcePressureMachine,
  type Run,
} from '@farmslot/protocol';

import { messageOf, parkErrorCode } from './state-helpers.js';
import type { CachedPreview, ParkingContext } from './types.js';

const PREVIEW_TTL_MS = 5 * 60_000;
const PREVIEW_CACHE_LIMIT = 100;
const previewCache = new Map<string, CachedPreview>();

export function requireRun(ctx: ParkingContext, runId: string): Run {
  const run = ctx.deps.getRun(runId);
  if (!run) throw new Error(`Run not found: ${runId}`);
  return run;
}

export function prunePreviews(): void {
  const cutoff = Date.now() - PREVIEW_TTL_MS;
  for (const [id, preview] of previewCache) {
    if (preview.createdAtMs < cutoff) previewCache.delete(id);
  }
}

export function cachePreview(previewId: string, preview: Omit<CachedPreview, 'createdAtMs'>): void {
  prunePreviews();
  previewCache.set(previewId, { ...preview, createdAtMs: Date.now() });
  while (previewCache.size > PREVIEW_CACHE_LIMIT) {
    previewCache.delete(previewCache.keys().next().value!);
  }
}

export function requirePreview(previewId: string, kind: CachedPreview['kind']): CachedPreview {
  prunePreviews();
  const cached = previewCache.get(previewId);
  if (!cached || cached.kind !== kind) {
    throw new Error('preview is missing or expired; preview again');
  }
  return cached;
}

export function idempotentRecords(
  ctx: ParkingContext,
  operationId: string,
  machine: string,
): MachineParkRecord[] {
  return ctx.deps
    .allRuns()
    .flatMap((run) =>
      run.park?.operationId === operationId && run.park.machine === machine
        ? [structuredClone(run.park)]
        : [],
    )
    .sort((a, b) => a.runId.localeCompare(b.runId));
}

export function recordsForOperation(
  ctx: ParkingContext,
  operationId: string,
  machine: string,
): MachineParkRecord[] {
  return idempotentRecords(ctx, operationId, machine);
}

export async function optionalPressure(
  ctx: ParkingContext,
  machine: string,
): Promise<{ pressure?: ResourcePressureMachine }> {
  const now = Date.now();
  const cached = ctx.pressureCache.get(machine);
  if (cached?.inFlight) {
    const pressure = await cached.inFlight;
    return pressure ? { pressure } : {};
  }
  if (cached && cached.expiresAt > now) return cached.value ? { pressure: cached.value } : {};
  const inFlight = ctx.deps.pressure(machine);
  ctx.pressureCache.set(machine, { expiresAt: now + 1_000, inFlight });
  while (ctx.pressureCache.size > 16) {
    ctx.pressureCache.delete(ctx.pressureCache.keys().next().value!);
  }
  let pressure: ResourcePressureMachine | undefined;
  try {
    pressure = await inFlight;
  } catch (error) {
    ctx.pressureCache.delete(machine);
    throw error;
  }
  ctx.pressureCache.set(machine, { expiresAt: Date.now() + 1_000, value: pressure });
  return pressure ? { pressure } : {};
}

export async function emitRecord(ctx: ParkingContext, record: MachineParkRecord): Promise<void> {
  try {
    await ctx.deps.emit(Events.MACHINE_PAUSE_UPDATED, {
      machine: record.machine,
      operationId: record.operationId,
      record: structuredClone(record),
    });
  } catch (error) {
    // Progress publication is advisory after the record is durable. A disconnected client
    // must not turn a successful lifecycle effect into a partial park/restore result.
    console.warn(`[machine-pause] progress emit failed: ${messageOf(error)}`);
  }
}

export async function withQueuedEmit<T>(
  ctx: ParkingContext,
  operation: (emit: (event: string, payload: unknown) => void) => Promise<T>,
): Promise<T> {
  let tail = Promise.resolve();
  const result = await operation((event, payload) => {
    tail = tail.then(async () => {
      try {
        await ctx.deps.emit(event, payload);
      } catch (error) {
        // run.pause/run.resume already mutated durable state; publication is advisory.
        console.warn(`[machine-pause] lifecycle emit failed for ${event}: ${messageOf(error)}`);
      }
    });
  });
  await tail;
  return result;
}

export async function patchRecord(
  ctx: ParkingContext,
  runId: string,
  mutate: (record: MachineParkRecord) => MachineParkRecord,
): Promise<MachineParkRecord> {
  const current = requireRun(ctx, runId).park;
  if (!current) throw new Error(`run ${runId} has no park record`);
  const next = { ...mutate(structuredClone(current)), updatedAt: ctx.deps.now() };
  const run = ctx.deps.updatePark(runId, next);
  await ctx.deps.persistRun(run, `machine-pause-${next.phase}`);
  await emitRecord(ctx, next);
  return structuredClone(next);
}

/** Append one lifecycle effect, so the record states what restore did. */
export function recordRestoreEffect(
  ctx: ParkingContext,
  runId: string,
  effect: Omit<MachineParkRestoreEffect, 'at'>,
): Promise<MachineParkRecord> {
  return patchRecord(ctx, runId, (record) => ({
    ...record,
    restoreEffects: [...(record.restoreEffects ?? []), { ...effect, at: ctx.deps.now() }],
  }));
}

export function patchResource(
  ctx: ParkingContext,
  runId: string,
  resourceId: string,
  patch: Partial<MachineParkRecord['resourceManifest']['resources'][number]>,
): Promise<MachineParkRecord> {
  return patchRecord(ctx, runId, (record) => ({
    ...record,
    resourceManifest: {
      ...record.resourceManifest,
      resources: record.resourceManifest.resources.map((resource) =>
        resource.resourceId === resourceId ? { ...resource, ...patch } : resource,
      ),
    },
  }));
}

export function patchCapability(
  ctx: ParkingContext,
  runId: string,
  leaseId: string,
  patch: Partial<MachineParkCapabilityLease>,
): Promise<MachineParkRecord> {
  return patchRecord(ctx, runId, (record) => ({
    ...record,
    resourceManifest: {
      ...record.resourceManifest,
      capabilityLeases: record.resourceManifest.capabilityLeases.map((lease) =>
        lease.leaseId === leaseId ? { ...lease, ...patch } : lease,
      ),
    },
  }));
}

export async function appendError(
  ctx: ParkingContext,
  runId: string,
  phase: MachineParkPhase,
  action: string,
  error: unknown,
  resourceId?: string,
): Promise<void> {
  const item: MachineParkError = {
    phase,
    action,
    code: parkErrorCode(error),
    message: messageOf(error),
    occurredAt: ctx.deps.now(),
    retryable: true,
    ...(resourceId ? { resourceId } : {}),
  };
  await patchRecord(ctx, runId, (record) => ({ ...record, errors: [...record.errors, item] }));
}

/**
 * Declare a restore stage before it runs.
 *
 * Write-ahead, and that is the whole point: a crash inside a stage has to be
 * visible as an unfinished stage rather than as an absence. The per-stage
 * FACTS — the slot row, the reattached branch, the lease states, the runner
 * proof — are each written after their stage, so reading them alone cannot
 * tell "never started" from "died half way".
 */
export async function beginRestoreStage(
  ctx: ParkingContext,
  runId: string,
  operationId: string,
  stage: MachineParkRestoreStage,
): Promise<void> {
  const at = ctx.deps.now();
  await patchRecord(ctx, runId, (record) => ({
    ...record,
    restoreProgress: {
      operationId,
      // A NEW attempt starts its own history. Every stage re-runs and
      // re-verifies its own fact, so carrying an earlier attempt's stages
      // forward would only let the record claim a stage landed in this one —
      // and a `rebind` an earlier attempt completed says nothing about a slot
      // a rival has since taken. The repair path continues the SAME attempt,
      // so it keeps what that attempt recorded.
      completed:
        record.restoreProgress?.operationId === operationId ? record.restoreProgress.completed : [],
      attempting: stage,
      updatedAt: at,
    },
  }));
}

/** Mark a stage landed. Only ever called after the stage proved its own fact. */
export async function completeRestoreStage(
  ctx: ParkingContext,
  runId: string,
  operationId: string,
  stage: MachineParkRestoreStage,
): Promise<void> {
  const at = ctx.deps.now();
  await patchRecord(ctx, runId, (record) => {
    const previous = record.restoreProgress?.completed ?? [];
    const completed = previous.includes(stage) ? previous : [...previous, stage];
    const progress: MachineParkRestoreProgress = { operationId, completed, updatedAt: at };
    return { ...record, restoreProgress: progress };
  });
}

/**
 * Record why a restore refused, without touching anything else.
 *
 * A refusal is not a park failure: the record stays `parked`, its slot stays
 * freed, and its gate decision stays pending. Persisting the reason is what
 * lets a client that reconnects — or one that never saw the RPC error —
 * still explain why the operator's answer did not go through.
 */
export function recordRestoreRefusal(
  ctx: ParkingContext,
  runId: string,
  code: string,
  reason: string,
): Promise<MachineParkRecord> {
  const refusal: MachineParkRestoreRefusal = { code, reason, at: ctx.deps.now() };
  return patchRecord(ctx, runId, (record) => ({ ...record, restoreRefusal: refusal }));
}
