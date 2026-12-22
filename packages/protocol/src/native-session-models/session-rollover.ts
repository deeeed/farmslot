import { nativeImplementSession } from '../client-cache/native-history.js';
import { formatBytes } from '../format.js';
import { recordedApprovalMode } from '../rpc/native-approval-mode.js';
import type {
  NativeSessionEnsureParams,
  NativeSessionInfo,
  NativeSessionSendResult,
} from '../rpc/native-session.js';
import { Methods } from '../rpc/registry.js';

import {
  buildNativeSessionHandoverBrief,
  evaluateNativeSessionInfoHealth,
  type NativeSessionHandoverLane,
} from './session-health.js';

type InventorySession = Pick<
  NativeSessionInfo,
  'id' | 'executionNodeId' | 'state' | 'name' | 'hierarchy'
>;

/** Closing twice adds nothing, and a worker or a session already closing is not the reader's. */
export function canRollOverNativeSession(
  session: Pick<NativeSessionInfo, 'state' | 'workerManaged'>,
): boolean {
  return !session.workerManaged && session.state !== 'closed' && session.state !== 'closing';
}

/** Child lanes of `session` that are still open, which keep reporting to its ID. */
export function activeNativeChildLanes(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>,
  inventory: readonly InventorySession[],
): NativeSessionHandoverLane[] {
  return inventory.flatMap((child) => {
    const parent = child.hierarchy;
    if (
      parent?.parentSessionId !== session.id ||
      (parent.parentExecutionNodeId ?? 'local') !== session.executionNodeId ||
      child.state === 'closed' ||
      child.state === 'closing' ||
      child.state === 'failed'
    )
      return [];
    const label = parent.laneLabel ?? child.name ?? child.id.slice(0, 8);
    return [{ id: child.id, executionNodeId: child.executionNodeId, label, state: child.state }];
  });
}

/** The model the successor starts with: the one asked for, else the one the runner picked. */
const rolloverModel = (session: Pick<NativeSessionInfo, 'model' | 'observedModel'>) =>
  session.model ?? session.observedModel;

/** The inventory's row for `session`; without it, neither its lanes nor its parent are known. */
export function listedNativeSession<T extends InventorySession>(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>,
  inventory: readonly T[],
): T | undefined {
  return inventory.find(
    (row) => row.id === session.id && row.executionNodeId === session.executionNodeId,
  );
}

/**
 * One rollover and how far it got. A retry continues it under the same reserved session and
 * command IDs, so a lost answer or a second press never starts a second successor.
 */
export interface NativeSessionRollover {
  readonly source: NativeSessionInfo;
  readonly brief: string;
  commandId: string;
  params: NativeSessionEnsureParams;
  successor?: NativeSessionInfo;
  briefSent?: true;
  sourceClosed?: true;
}

export function planNativeSessionRollover(
  source: NativeSessionInfo,
  inventory: readonly InventorySession[],
  newId: () => string,
  now: number,
): NativeSessionRollover {
  if (source.approvalModePending)
    throw new Error('Tool approvals are unconfirmed. Set them again before rolling over.');
  // The parent link is the gateway's: a session read from its host does not carry it.
  const hierarchy = listedNativeSession(source, inventory)?.hierarchy ?? source.hierarchy;
  const model = rolloverModel(source);
  return {
    source,
    brief: buildNativeSessionHandoverBrief(
      source,
      evaluateNativeSessionInfoHealth(source, undefined, now),
      { lanes: activeNativeChildLanes(source, inventory) },
    ),
    commandId: newId(),
    params: {
      ...nativeImplementSession(source),
      mode: source.mode,
      approvalMode: recordedApprovalMode(source),
      ...(model ? { model } : {}),
      ...(source.resultSchema ? { resultSchema: source.resultSchema } : {}),
      ...(hierarchy ? { hierarchy } : {}),
      ...(source.observableWorkGuidance ? { observableWork: true } : {}),
      sessionId: newId(),
    },
  };
}

export type NativeSessionRolloverRequest = <T>(
  method:
    | typeof Methods.NATIVE_SESSION_ENSURE
    | typeof Methods.NATIVE_SESSION_SEND
    | typeof Methods.NATIVE_SESSION_CLOSE
    | typeof Methods.NATIVE_SESSION_RENAME,
  params: unknown,
) => Promise<T>;

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

async function step<T>(failed: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    throw new Error(`${failed}: ${errorText(cause)}`, { cause });
  }
}

export interface NativeSessionRolloverIo {
  request: NativeSessionRolloverRequest;
  newId: () => string;
  wait: (ms: number) => Promise<void>;
}

const BRIEF_CHECK_MS = 1_000;
const BRIEF_CHECKS = 30;

/** Confirms the successor, again on a retry: it may have ended since the last attempt. */
async function startSuccessor(
  rollover: NativeSessionRollover,
  { request, newId }: NativeSessionRolloverIo,
): Promise<NativeSessionInfo> {
  const { session } = await step(
    `The new session was not confirmed${rollover.sourceClosed ? '' : ', and this one stays open'}. Retry continues the same start`,
    () => request<{ session: NativeSessionInfo }>(Methods.NATIVE_SESSION_ENSURE, rollover.params),
  );
  if (session.state === 'closed' || session.state === 'closing' || session.state === 'failed') {
    // The host keeps an ended session under its ID, so the next try needs another.
    rollover.params = { ...rollover.params, sessionId: newId() };
    rollover.commandId = newId();
    delete rollover.successor;
    delete rollover.briefSent;
    throw new Error(
      `The new session could not start${rollover.sourceClosed ? '' : ', and this one stays open'}: ${session.error ?? session.state}`,
    );
  }
  rollover.successor = session;
  return session;
}

/**
 * Sends the brief and waits until the runner took it: a send alone may only be queued, or written
 * to a runner that never answers. Sending the same command again only reads its receipt.
 */
async function deliverBrief(
  rollover: NativeSessionRollover,
  successor: NativeSessionInfo,
  { request, newId, wait }: NativeSessionRolloverIo,
): Promise<void> {
  for (let check = 0; check < BRIEF_CHECKS; check += 1) {
    if (check) await wait(BRIEF_CHECK_MS);
    const receipt = await request<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, {
      sessionId: successor.id,
      executionNodeId: successor.executionNodeId,
      commandId: rollover.commandId,
      text: rollover.brief,
    });
    if (receipt.state === 'failed') {
      // A failed command stays failed under its ID, so the next try needs another.
      rollover.commandId = newId();
      throw new Error('the runner did not complete it');
    }
    if (receipt.accepted) {
      rollover.briefSent = true;
      return;
    }
  }
  throw new Error('the runner has not taken it yet');
}

/**
 * Starts the successor, gives it the brief, and only once its runner has that closes the source
 * and passes its name on. Closing keeps the source's journal and transcript. A failure says what
 * is left as it was; calling again continues from there.
 */
export async function runNativeSessionRollover(
  rollover: NativeSessionRollover,
  io: NativeSessionRolloverIo,
): Promise<NativeSessionInfo> {
  const { source } = rollover;
  const successor = await startSuccessor(rollover, io);
  if (!rollover.briefSent)
    await step('The new session started, but its handover was not confirmed', () =>
      deliverBrief(rollover, successor, io),
    );
  if (!rollover.sourceClosed) {
    await step('The new session is ready, but this one could not be closed', () =>
      io.request(Methods.NATIVE_SESSION_CLOSE, {
        sessionId: source.id,
        executionNodeId: source.executionNodeId,
      }),
    );
    rollover.sourceClosed = true;
  }
  // Names are unique among open sessions, so the name moves once the source has closed.
  if (source.name)
    await step(`The new session is ready, but it could not take the name "${source.name}"`, () =>
      io.request(Methods.NATIVE_SESSION_RENAME, {
        sessionId: successor.id,
        executionNodeId: successor.executionNodeId,
        name: source.name,
      }),
    );
  return successor;
}

export interface NativeSessionRolloverSummary {
  title: string;
  /** Workspace, runner and model of the new session. */
  target: string;
  journal?: string;
  consequences: string[];
}

/** What the confirmation says, shared by Command Center and Companion. */
export function describeNativeSessionRollover(
  session: NativeSessionInfo,
  inventory: readonly InventorySession[],
): NativeSessionRolloverSummary {
  const lanes = activeNativeChildLanes(session, inventory).length;
  const model = rolloverModel(session) ?? 'default model';
  return {
    title: `Roll over "${session.name ?? session.id.slice(0, 8)}"?`,
    target: `${session.cwd} on ${session.executionNodeId} · ${session.runner} · ${model}`,
    ...(session.journalBytes !== undefined ? { journal: formatBytes(session.journalBytes) } : {}),
    consequences: [
      `A new session starts there with a short handover${session.name ? ' and takes over the name' : ''}.`,
      'This session closes. Its log and transcript are kept.',
      ...(session.state === 'running' || session.state === 'waiting'
        ? ['It is working now: its current turn and queued messages stop.']
        : []),
      'Its active watches end.',
      ...(lanes
        ? [
            `${lanes} open child ${lanes === 1 ? 'lane keeps' : 'lanes keep'} running, and the handover lists ${lanes === 1 ? 'it' : 'them'}.`,
          ]
        : []),
    ],
  };
}
