// ADR-088: the worker session of a lead-driven run: its link to the lead, its pin, and its turns.
import type { NativeSessionWait } from '@farmslot/agent-runtime/native/supervision';
import {
  type AgentContext,
  Events,
  isTerminalRunStatus,
  type LeadDrivenRunState,
  leadDrivenState,
  Methods,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeWorkerSessionBinding,
  primaryRoleForFlow,
  type Run,
} from '@farmslot/protocol';

import { selectAgentContext } from '../agents/contexts.js';
import { resolveNativeContext } from '../agents/native-context.js';
import { GatewayMethodError } from '../core/method-error.js';
import {
  afterLeadInput,
  afterSteer,
  afterWorkerObservation,
  leadReminderDue,
  type ObservedWorker,
} from '../run-engine/lead-driven-state.js';
import { broadcastMonitorEvent } from '../run-engine/run-monitor/runtime.js';
import { getRun, updateRun } from '../runs/store.js';
import { assertOwnNativeRun } from '../security/native-worker-owner.js';

import { extractOpenPendingRequests } from './child-session-message.js';
import {
  attachAutoLinks,
  ensureSessionLinksRecord,
  saveSessionLinks,
  sessionLinks,
} from './session-links.js';
import type { SessionLinksRecord, SessionRef } from './session-links-store.js';

interface LeadMessenger {
  /** Queues one message from the worker to its lead. */
  queue: (worker: SessionRef, commandId: string, text: string) => void;
  /** Follows the worker's open turn until its end is told. */
  follow: (worker: SessionRef) => void;
}
let messenger: LeadMessenger | undefined;

/** The waiting escalation owns delivery to parents; it registers itself here while it runs. */
export function setLeadMessenger(next: LeadMessenger | undefined): void {
  messenger = next;
}

const shortId = (runId: string) => runId.slice(0, 8);

/** The run's current producing worker, or undefined before one is bound. */
export function leadDrivenBinding(
  run: Run,
): { context: AgentContext; binding: NativeWorkerSessionBinding } | undefined {
  const context = selectAgentContext(run, { role: primaryRoleForFlow(run.flowType) });
  const binding = resolveNativeContext(run, context)?.binding;
  return context && binding ? { context, binding } : undefined;
}

const refOf = ({ executionNodeId, sessionId }: NativeWorkerSessionBinding): SessionRef => ({
  executionNodeId,
  sessionId,
});

/** The open lead-driven run whose current worker is this session. */
export function leadDrivenRunOf(record: SessionLinksRecord | undefined): Run | undefined {
  const run = record?.leadDriven && getRun(record.leadDriven.runId);
  if (!run || isTerminalRunStatus(run.status) || !leadDrivenState(run)) return undefined;
  return leadDrivenBinding(run)?.binding.sessionId === record.sessionId ? run : undefined;
}

export function updateLeadState(
  runId: string,
  change: (state: Partial<LeadDrivenRunState>) => Partial<LeadDrivenRunState>,
): Run | undefined {
  const run = getRun(runId);
  const state = leadDrivenState(run);
  if (!run || !state) return undefined;
  const next = change(state);
  if (next === state) return run;
  const updated = updateRun(runId, {
    engineState: {
      ...run.engineState,
      interactiveDev: { ...run.engineState?.interactiveDev, ...next },
    },
  });
  broadcastMonitorEvent(Events.RUN_UPDATED, { run: updated });
  return updated;
}

/** Links a launched worker under its lead before its first task is sent. */
export function bindLeadDrivenWorker(runId: string, session: NativeSessionInfo): void {
  const run = getRun(runId);
  const state = leadDrivenState(run);
  if (!run || !state) return;
  const lead = state.leadSession;
  const record = ensureSessionLinksRecord(session);
  saveSessionLinks({
    ...record,
    title: record.title ?? run.ticketData?.title ?? run.ticketOrPr,
    ...(lead
      ? {
          hierarchy: {
            parentSessionId: lead.sessionId,
            ...(lead.executionNodeId === 'local'
              ? {}
              : { parentExecutionNodeId: lead.executionNodeId }),
            spawnedBy: 'run',
            laneLabel: `run ${shortId(run.id)}`,
          },
        }
      : {}),
    leadDriven: { runId: run.id },
    // The first task is the input whose turn the lead hears about.
    settlement: record.settlement ?? {
      settledTurn: '',
      input: { at: new Date().toISOString(), after: '' },
    },
    updatedAt: new Date().toISOString(),
  });
  const ref = { executionNodeId: session.executionNodeId, sessionId: session.id };
  // The first turn can end before any sweep sees it run.
  messenger?.follow(ref);
  attachAutoLinks(ref, {
    runIds: [run.id],
    project: run.project,
    familyId: run.familyId,
    ...(run.branch ? { branch: run.branch } : {}),
  });
}

const RUN_TARGET_METHODS: readonly string[] = [
  Methods.NATIVE_SESSION_SEND,
  Methods.NATIVE_SESSION_READ,
  Methods.NATIVE_SESSION_RESPOND,
];

/**
 * Replaces `runId` with the current worker and its pin. Only a lead-driven run has an address:
 * every other run keeps its worker to itself, and its owner check runs before anything is said
 * about the run.
 */
export function resolveRunTarget(method: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || !('runId' in value)) return value;
  if (!RUN_TARGET_METHODS.includes(method)) return value;
  const { runId, ...params } = value as Record<string, unknown>;
  if (typeof runId !== 'string' || !runId)
    throw new GatewayMethodError('INVALID_PARAMS', 'runId must be a run ID');
  if ('sessionId' in params || 'executionNodeId' in params || 'worker' in params)
    throw new GatewayMethodError('INVALID_PARAMS', 'Address a run or a session, not both');
  const run = getRun(runId);
  if (!run) throw new GatewayMethodError('NOT_FOUND', `Run not found: ${runId}`);
  assertOwnNativeRun(run);
  if (!leadDrivenState(run))
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      `Run ${shortId(runId)} is not lead-driven; its worker takes no messages by run`,
    );
  if (isTerminalRunStatus(run.status))
    throw new GatewayMethodError('NATIVE_SESSION_ERROR', `Run ${shortId(runId)} is ${run.status}`);
  const worker = leadDrivenBinding(run);
  if (!worker?.binding.generation || worker.binding.closedAt || worker.binding.releasedAt)
    throw new GatewayMethodError(
      'NATIVE_SESSION_ERROR',
      `Run ${shortId(runId)} has no live worker yet`,
      { userAction: `Wait for the worker: farmslot run get ${runId}` },
    );
  const { context, binding } = worker;
  return {
    ...params,
    ...refOf(binding),
    worker: {
      runId: run.id,
      contextId: context.id,
      generation: binding.generation,
      leaseId: binding.leaseId,
    },
  };
}

/**
 * A message or answer goes to the worker of a lead-driven run. Noted before it is sent, because a
 * short turn can end before the send returns; the returned function takes it back if it was refused.
 */
export function noteLeadDrivenInput(
  ref: SessionRef,
  input: Parameters<typeof afterLeadInput>[1],
): () => void {
  const run = leadDrivenRunOf(sessionLinks().store.get(ref));
  const before = leadDrivenState(run);
  if (!run || !before) return () => {};
  const noted = leadDrivenState(updateLeadState(run.id, (state) => afterLeadInput(state, input)));
  return () => {
    updateLeadState(run.id, (state) =>
      state.lastSpeaker?.at === noted?.lastSpeaker?.at ? before : state,
    );
  };
}

/** The host confirmed that a steer joined the running turn. A repeated command counts once. */
export function noteLeadDrivenSteer(ref: SessionRef, commandId: string): void {
  const run = leadDrivenRunOf(sessionLinks().store.get(ref));
  if (run) updateLeadState(run.id, (state) => afterSteer(state, commandId));
}

/** Queues one message to the lead; `key` makes a repeat the same command. */
export function tellLead(runId: string, key: string, status: string, body: string): void {
  const run = getRun(runId);
  const worker = run && leadDrivenBinding(run);
  if (!worker) return;
  messenger?.queue(
    refOf(worker.binding),
    `lead-run-${runId}-${key}`,
    `[from: run ${shortId(runId)} | ${status}] ${body}`,
  );
}

/** The worker reported a terminal state. The run is held; only the lead ends it. */
export function reportLeadDrivenCompletion(
  runId: string,
  signal: { status: string; reason?: string; timestamp?: string },
): void {
  const done = signal.status === 'complete' || signal.status === 'done';
  tellLead(
    runId,
    `signal-${signal.timestamp ?? signal.status}`,
    done ? 'ready' : signal.status,
    done
      ? `Ready to review or close: \`farmslot run review ${runId}\` or \`farmslot run close ${runId}\`.`
      : `The worker reported ${signal.status}${signal.reason ? `: ${signal.reason}` : ''}. Send it direction with \`farmslot chat send --run ${runId}\`.`,
  );
}

/** What a turn message adds for a lead: which run, and whose words the worker last had. */
export function leadTurnNotes(record: SessionLinksRecord): string[] {
  const run = leadDrivenRunOf(record);
  if (!run) return [];
  const { lastSpeaker: speaker, leadSession } = leadDrivenState(run) ?? {};
  const who =
    speaker?.sessionId && speaker.sessionId === leadSession?.sessionId ? 'you' : speaker?.label;
  return [
    `Run ${shortId(run.id)} waits on you`,
    ...(speaker ? [`Last input came from ${who} at ${speaker.at}`] : []),
  ];
}

export interface LeadWorkerPorts {
  getRecords: () => readonly SessionLinksRecord[];
  readSession: (
    owner: string,
    node: string,
    sessionId: string,
  ) => Promise<Pick<NativeSessionReadResult, 'session' | 'pendingRequests'>>;
}

/**
 * Hosts leave run workers out of their wait list, so the workers of open lead-driven runs are read
 * here, one read each. The same read keeps the run's turn state.
 */
export async function leadDrivenWaits(
  owner: string,
  node: string,
  ports: LeadWorkerPorts,
): Promise<NativeSessionWait[]> {
  const waits = await Promise.all(
    ports
      .getRecords()
      .filter(
        (record) =>
          record.leadDriven &&
          record.executionNodeId === node &&
          record.ownerPrincipalId === owner &&
          leadDrivenRunOf(record),
      )
      .map((record) => readLeadDrivenWorker(record, ports)),
  );
  return waits.filter((wait): wait is NativeSessionWait => wait !== undefined);
}

async function readLeadDrivenWorker(
  record: SessionLinksRecord,
  ports: LeadWorkerPorts,
): Promise<NativeSessionWait | undefined> {
  let read: Pick<NativeSessionReadResult, 'session' | 'pendingRequests'>;
  try {
    read = await ports.readSession(
      record.ownerPrincipalId,
      record.executionNodeId,
      record.sessionId,
    );
  } catch (error) {
    // One worker out of reach must not hide the others; the next sweep reads it again.
    console.warn(`[lead-driven] could not read ${record.sessionId}: ${String(error)}`);
    return undefined;
  }
  const { session } = read;
  const pending = extractOpenPendingRequests(read.pendingRequests);
  await observeLeadDrivenWorker(record, session, pending.length);
  const turnStartedAt = session.state === 'running' ? session.turnStartedAt : undefined;
  if (!turnStartedAt && !pending.length) return undefined;
  return {
    id: session.id,
    name: session.name,
    runner: session.runner,
    ownerPrincipalId: session.ownerPrincipalId,
    executionNodeId: session.executionNodeId,
    turnStartedAt,
    pendingRequestSince: pending[0]?.at,
    queuedInputSince: undefined,
  };
}

async function observeLeadDrivenWorker(
  record: SessionLinksRecord,
  session: ObservedWorker,
  pendingRequests: number,
): Promise<void> {
  const run = leadDrivenRunOf(record);
  if (!run) return;
  const turns = leadDrivenState(run)?.turnCount;
  const updated = updateLeadState(run.id, (state) =>
    afterWorkerObservation(state, session, pendingRequests),
  );
  const state = leadDrivenState(updated);
  if (state?.reviews?.some((review) => review.status === 'running')) {
    const { settleInterruptedReviews } = await import('../methods/run/lead-review.js');
    await settleInterruptedReviews(run);
  }
  if (state?.turnCount !== turns) await attachWorkerPrs(run.id, record);
  if (!state || !leadReminderDue(state)) return;
  updateLeadState(run.id, (current) => ({ ...current, leadReminderAt: new Date().toISOString() }));
  tellLead(
    run.id,
    `reminder-${state.waitingSince}`,
    'waiting',
    `This run has waited on you since ${state.waitingSince} and still holds ${run.slotId ?? 'its slot'}. ` +
      `Send it work with \`farmslot chat send --run ${run.id}\` or end it with \`farmslot run close ${run.id}\`.`,
  );
}

/** A PR the worker opened in the run's repository belongs to the run without waiting for close. */
async function attachWorkerPrs(runId: string, seen: SessionLinksRecord): Promise<void> {
  const created = (sessionLinks().store.get(seen)?.workLinks.prs ?? []).filter(
    (pr) => pr.role === 'created',
  );
  const run = getRun(runId);
  if (!run || !created.length) return;
  const [{ loadProjectCiRepo }, { recordRunPRPublication }] = await Promise.all([
    import('../methods/run/interactive-dev.js'),
    import('../integrations/pr-linkage.js'),
  ]);
  const repo = await loadProjectCiRepo(run.project);
  for (const pr of created) {
    if (!repo || pr.repo.toLowerCase() !== repo.toLowerCase()) continue;
    if (pr.branch && run.branch && pr.branch !== run.branch) continue;
    if (getRun(runId)?.prPublications?.some((known) => known.pr.number === pr.number)) continue;
    await recordRunPRPublication(runId, repo, pr.number);
  }
}

/** The run is over: its worker's stop is the lead's own doing and needs no message. */
export function retireLeadDrivenWorker(run: Run): void {
  const worker = leadDrivenBinding(run);
  const record = worker && sessionLinks().store.get(refOf(worker.binding));
  if (!record?.hierarchy) return;
  saveSessionLinks({ ...record, hierarchy: { ...record.hierarchy, parentNotify: false } });
}
