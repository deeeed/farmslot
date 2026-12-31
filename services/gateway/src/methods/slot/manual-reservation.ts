import { randomUUID } from 'node:crypto';

import {
  Methods,
  type NativeSessionInfo,
  type Principal,
  SLOT_LIFECYCLE,
  type SlotClaimManualParams,
  type SlotClaimManualResult,
  type SlotManualReservation,
  type SlotReleaseManualParams,
  type SlotReleaseManualResult,
} from '@farmslot/protocol';

import {
  claimSlotStatusIf,
  isLocal,
  loadSlotVars,
  readSlotRow,
  SLOT_PHASE_RELEASING,
  type SlotVars,
  updateSlotStatusIf,
} from '../../core/index.js';
import { GatewayMethodError } from '../../core/method-error.js';
import { manualReservationFromRow } from '../../fleet/manual-reservation.js';
import type { slotCleanup } from '../../fleet/slot-cleanup.js';
import { loadFleetStatus, loadProjectConfig, statusRowLifecycle } from '../../fleet/state.js';
import { assertFarmAdmissionOpen } from '../../host-services/farm-packs.js';
import { noteClosedChatSession } from '../../native-control/session-links-route.js';
import { nativeSessionRoute } from '../native-session.js';

import {
  canClaimSlotRowManually,
  checkWorkspaceBaselineClean,
  explainManualClaimRefusal,
  resourceStopRefusal,
  type WorkingTreeCleanCheckResult,
} from './manual-reservation-clean.js';
import { slotRelease } from './release.js';
import type { EventEmitter } from './shared.js';

export type { WorkingTreeCleanCheckResult } from './manual-reservation-clean.js';

export interface SlotManualReservationDeps {
  loadSlotVars: typeof loadSlotVars;
  loadFleetStatus: typeof loadFleetStatus;
  loadProjectConfig: typeof loadProjectConfig;
  readSlotRow: typeof readSlotRow;
  claimSlotStatusIf: typeof claimSlotStatusIf;
  updateSlotStatusIf: typeof updateSlotStatusIf;
  createNativeSession: (
    params: Record<string, unknown>,
    actingPrincipal: Principal,
    emit: EventEmitter,
  ) => Promise<{ session: NativeSessionInfo }>;
  closeNativeSession: (
    params: { sessionId: string; executionNodeId: string },
    actingPrincipal: Principal,
    emit: EventEmitter,
  ) => Promise<void>;
  checkWorkingTreeClean: (
    vars: SlotVars,
    row: Readonly<Record<string, unknown>>,
    deps: SlotManualReservationDeps,
  ) => Promise<WorkingTreeCleanCheckResult>;
  releaseSlot: typeof slotRelease;
  cleanupSlot: typeof slotCleanup;
  now: () => string;
  randomToken: () => string;
}

function defaultDeps(): SlotManualReservationDeps {
  return {
    loadSlotVars,
    loadFleetStatus,
    loadProjectConfig,
    readSlotRow,
    claimSlotStatusIf,
    updateSlotStatusIf,
    createNativeSession: async (params, actingPrincipal, emit) =>
      (await nativeSessionRoute(Methods.NATIVE_SESSION_CREATE, params, actingPrincipal, emit)) as {
        session: NativeSessionInfo;
      },
    closeNativeSession: async (params, actingPrincipal, emit) => {
      noteClosedChatSession(
        await nativeSessionRoute(Methods.NATIVE_SESSION_CLOSE, params, actingPrincipal, emit),
      );
    },
    checkWorkingTreeClean: (vars, row, deps) =>
      checkWorkspaceBaselineClean(vars, row, { loadProjectConfig: deps.loadProjectConfig }),
    releaseSlot: slotRelease,
    cleanupSlot: async (params) =>
      (await import('../../fleet/slot-cleanup.js')).slotCleanup(params),
    now: () => new Date().toISOString(),
    randomToken: () => randomUUID(),
  };
}

function isNameCollisionError(error: unknown): boolean {
  return (
    error instanceof GatewayMethodError &&
    error.code === 'INVALID_PARAMS' &&
    /Session name .* is already in use/i.test(error.message)
  );
}

function isNotFoundSessionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return code === 'NOT_FOUND' || code === 'NATIVE_SESSION_NOT_FOUND';
}

async function resolveDefaultRunner(
  slotId: string,
  projectName: string,
  deps: SlotManualReservationDeps,
): Promise<string> {
  const fleet = await deps.loadFleetStatus(false).catch((err) => {
    console.warn(
      `[slot.claimManual] fleet read failed while resolving runner for ${slotId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  });
  const slot = fleet?.slots.find((entry) => entry.slot === slotId);
  if (slot?.runner) return slot.runner;
  const project = await deps.loadProjectConfig(projectName).catch((err) => {
    console.warn(
      `[slot.claimManual] project config read failed for ${projectName}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  });
  return (
    project?.defaults?.dev?.runner || Object.values(project?.defaults ?? {})[0]?.runner || 'claude'
  );
}

async function rollbackManualClaim(
  slotId: string,
  epoch: number | null,
  pendingSessionId: string,
  deps: SlotManualReservationDeps,
): Promise<void> {
  await deps.updateSlotStatusIf(
    slotId,
    (row) =>
      (Number(row.slot_epoch) || 0) === (epoch ?? 0) &&
      manualReservationFromRow(row)?.sessionId === pendingSessionId,
    {
      lifecycle: SLOT_LIFECYCLE.ready,
      phase: null,
      manual_reservation: null,
    },
  );
}

async function spawnManualSessionWithFallbackName(
  params: SlotClaimManualParams,
  baseCreateParams: Record<string, unknown>,
  actingPrincipal: Principal,
  emit: EventEmitter,
  deps: SlotManualReservationDeps,
): Promise<NativeSessionInfo> {
  const explicitName = params.name?.trim();
  const initialName = explicitName || params.slotId;
  try {
    const created = await deps.createNativeSession(
      { ...baseCreateParams, name: initialName },
      actingPrincipal,
      emit,
    );
    return created.session;
  } catch (error) {
    if (explicitName || !isNameCollisionError(error)) throw error;
    const fallbackName = `${params.slotId}-${deps.randomToken().slice(0, 6)}`;
    const created = await deps.createNativeSession(
      { ...baseCreateParams, name: fallbackName },
      actingPrincipal,
      emit,
    );
    return created.session;
  }
}

async function launchAndFinalizeManualSession(
  params: SlotClaimManualParams & { slotId: string },
  vars: SlotVars,
  context: {
    executionNodeId: string;
    claimedAt: string;
    note?: string;
    epoch: number | null;
    pendingSessionId: string;
  },
  actingPrincipal: Principal,
  emit: EventEmitter,
  deps: SlotManualReservationDeps,
): Promise<SlotClaimManualResult> {
  let createdSession: NativeSessionInfo | undefined;
  try {
    const runner =
      params.runner?.trim() || (await resolveDefaultRunner(params.slotId, vars.projectName, deps));
    const createParams: Record<string, unknown> = {
      executionNodeId: context.executionNodeId,
      runner,
      cwd: vars.repo,
      ...(params.model ? { model: params.model } : {}),
      ...(params.effort ? { effort: params.effort } : {}),
      ...(params.mode ? { mode: params.mode } : {}),
      ...(params.approvalMode ? { approvalMode: params.approvalMode } : {}),
    };
    createdSession = await spawnManualSessionWithFallbackName(
      params,
      createParams,
      actingPrincipal,
      emit,
      deps,
    );

    const finalReservation: SlotManualReservation = {
      sessionId: createdSession.id,
      executionNodeId: createdSession.executionNodeId || context.executionNodeId,
      principalId: actingPrincipal.id,
      claimedAt: context.claimedAt,
      ...(context.note ? { note: context.note } : {}),
    };

    const finalized = await deps.updateSlotStatusIf(
      params.slotId,
      (row) =>
        (Number(row.slot_epoch) || 0) === (context.epoch ?? 0) &&
        manualReservationFromRow(row)?.sessionId === context.pendingSessionId,
      { manual_reservation: finalReservation },
    );
    if (!finalized) {
      throw new GatewayMethodError(
        'SLOT_NOT_AVAILABLE',
        `Slot ${params.slotId} reservation changed concurrently while attaching session ${createdSession.id}`,
      );
    }
    return { slotId: params.slotId, reservation: finalReservation, session: createdSession };
  } catch (error) {
    await rollbackManualClaim(params.slotId, context.epoch, context.pendingSessionId, deps).catch(
      (rollbackErr) => {
        console.warn(
          `[slot.claimManual] rollback failed for ${params.slotId}:`,
          rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
        );
      },
    );
    if (createdSession) {
      await deps
        .closeNativeSession(
          {
            sessionId: createdSession.id,
            executionNodeId: createdSession.executionNodeId || context.executionNodeId,
          },
          actingPrincipal,
          emit,
        )
        .catch((closeErr) => {
          console.warn(
            `[slot.claimManual] cleanup close failed for session ${createdSession?.id}:`,
            closeErr instanceof Error ? closeErr.message : String(closeErr),
          );
        });
    }
    throw error;
  }
}

async function ensureLinkedManualSessionClosed(
  reservation: SlotManualReservation,
  actingPrincipal: Principal | undefined,
  emit: EventEmitter,
  deps: SlotManualReservationDeps,
): Promise<string | null> {
  if (reservation.sessionId.startsWith('pending:')) return null;
  if (!actingPrincipal) {
    return `Cannot verify manual session ${reservation.sessionId} is closed without an authenticated principal`;
  }
  if (reservation.principalId && reservation.principalId !== actingPrincipal.id) {
    return `Manual session ${reservation.sessionId} is owned by principal ${reservation.principalId}; release it from that principal so its live session can be closed safely`;
  }
  try {
    await deps.closeNativeSession(
      {
        sessionId: reservation.sessionId,
        executionNodeId: reservation.executionNodeId,
      },
      actingPrincipal,
      emit,
    );
    return null;
  } catch (error) {
    // Only the owning principal (verified above) may treat NOT_FOUND as an absent session.
    if (isNotFoundSessionError(error)) return null;
    const message = error instanceof Error ? error.message : String(error);
    return `Could not close linked manual session ${reservation.sessionId}: ${message}`;
  }
}

/**
 * Atomically reserve a `ready` farm slot for an interactive manual session and (unless an existing
 * `sessionId` is supplied) launch a standalone native session rooted at the slot repo.
 * Rolls back the reservation atomically if native session creation fails.
 */
export async function slotClaimManual(
  params: SlotClaimManualParams,
  actingPrincipal: Principal,
  emit: EventEmitter = () => {},
  overrides?: Partial<SlotManualReservationDeps>,
): Promise<SlotClaimManualResult> {
  const slotId = typeof params?.slotId === 'string' ? params.slotId.trim() : '';
  if (!slotId) throw new GatewayMethodError('INVALID_PARAMS', 'slotId is required');
  assertFarmAdmissionOpen({ slotId });

  const deps: SlotManualReservationDeps = { ...defaultDeps(), ...overrides };
  let vars: SlotVars;
  try {
    vars = await deps.loadSlotVars(slotId);
  } catch (error) {
    throw new GatewayMethodError(
      'SLOT_NOT_FOUND',
      error instanceof Error ? error.message : `Slot ${slotId} not found`,
    );
  }
  if (!vars.repo) {
    throw new GatewayMethodError('INVALID_PARAMS', `Slot ${slotId} does not define a repo path`);
  }

  const executionNodeId =
    (params.sessionId ? params.executionNodeId?.trim() : undefined) ||
    (isLocal(vars.host, vars.machine) ? 'local' : vars.machine);
  const claimedAt = deps.now();
  const note = params.note?.trim() || undefined;
  const suppliedSessionId = params.sessionId?.trim();
  const pendingSessionId = suppliedSessionId || `pending:${deps.randomToken()}`;

  const pendingReservation: SlotManualReservation = {
    sessionId: pendingSessionId,
    executionNodeId,
    principalId: actingPrincipal.id,
    claimedAt,
    ...(note ? { note } : {}),
  };

  const { claimed, epoch } = await deps.claimSlotStatusIf(
    slotId,
    (row) => {
      assertFarmAdmissionOpen({ slotId });
      return canClaimSlotRowManually(row);
    },
    {
      lifecycle: SLOT_LIFECYCLE.held,
      phase: null,
      manual_reservation: pendingReservation,
    },
  );

  if (!claimed) {
    const currentRow = await deps.readSlotRow(slotId).catch((err) => {
      console.warn(
        `[slot.claimManual] failed reading slot row ${slotId} after refusal:`,
        err instanceof Error ? err.message : String(err),
      );
      return null;
    });
    throw new GatewayMethodError(
      'SLOT_NOT_AVAILABLE',
      explainManualClaimRefusal(slotId, currentRow),
    );
  }

  if (suppliedSessionId) {
    return { slotId, reservation: pendingReservation };
  }

  return launchAndFinalizeManualSession(
    { ...params, slotId },
    vars,
    { executionNodeId, claimedAt, note, epoch, pendingSessionId },
    actingPrincipal,
    emit,
    deps,
  );
}

/**
 * Release a manual slot reservation cleanly when the slot has no active run.
 * Closes any live linked native session first, verifies baseline cleanliness without silent
 * destruction, and supports explicit delegation to `slot.release` (`delegateRelease` / `keepWork` / `forceReset`).
 */
export async function slotReleaseManual(
  params: SlotReleaseManualParams,
  actingPrincipal?: Principal,
  emit: EventEmitter = () => {},
  overrides?: Partial<SlotManualReservationDeps>,
): Promise<SlotReleaseManualResult> {
  const slotId = typeof params?.slotId === 'string' ? params.slotId.trim() : '';
  if (!slotId) throw new GatewayMethodError('INVALID_PARAMS', 'slotId is required');

  const deps: SlotManualReservationDeps = { ...defaultDeps(), ...overrides };
  const row = await deps.readSlotRow(slotId);
  const reservation = manualReservationFromRow(row);
  if (!row || !reservation) {
    return {
      released: false,
      slotId,
      reason: `Slot ${slotId} does not have an active manual reservation`,
    };
  }
  if (params.expectedSessionId && reservation.sessionId !== params.expectedSessionId) {
    return {
      released: false,
      slotId,
      reason: `Slot ${slotId} is reserved by session ${reservation.sessionId}, not ${params.expectedSessionId}`,
    };
  }
  if (typeof row.current_run_id === 'string' && row.current_run_id) {
    return {
      released: false,
      slotId,
      reason: `Slot ${slotId} has active run ${row.current_run_id}`,
    };
  }

  const closeRefusal = await ensureLinkedManualSessionClosed(
    reservation,
    actingPrincipal,
    emit,
    deps,
  );
  if (closeRefusal) {
    return { released: false, slotId, reason: closeRefusal };
  }

  if (params.delegateRelease || params.forceReset || params.keepWork) {
    // slot.release keeps simulators and dev servers warm, so a full reset stops them here, while
    // the reservation still keeps every dispatch off the slot.
    if (params.forceReset && !params.keepWork && !params.keepWarm) {
      const refusal = resourceStopRefusal(await deps.cleanupSlot({ slotId, reason: 'manual' }));
      if (refusal) return { released: false, slotId, reason: refusal };
    }
    const delegated = await deps.releaseSlot(
      {
        slotId,
        forceReset: params.forceReset,
        keepWork: params.keepWork,
        keepWarm: params.keepWarm,
      },
      emit,
    );
    return {
      released: delegated.released,
      slotId,
      ...(delegated.reason ? { reason: delegated.reason } : {}),
    };
  }

  const vars = await deps.loadSlotVars(slotId);
  const cleanCheck = await deps.checkWorkingTreeClean(vars, row, deps);
  if (!cleanCheck.clean) {
    return {
      released: false,
      slotId,
      dirty: true,
      dirtyDetail: cleanCheck.detail,
      reason: `Slot ${slotId} is not clean on baseline; use Park & release or Reset & release instead.`,
    };
  }

  const released = await deps.updateSlotStatusIf(
    slotId,
    (current) =>
      manualReservationFromRow(current)?.sessionId === reservation.sessionId &&
      !current.current_run_id &&
      current.phase !== SLOT_PHASE_RELEASING &&
      statusRowLifecycle(current).lifecycle === SLOT_LIFECYCLE.held,
    {
      lifecycle: SLOT_LIFECYCLE.ready,
      phase: null,
      manual_reservation: null,
    },
  );

  if (!released) {
    return {
      released: false,
      slotId,
      reason: `Slot ${slotId} state changed concurrently before manual reservation could be released`,
    };
  }
  return { released: true, slotId };
}
