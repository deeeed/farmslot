import { nativeImplementSession } from '../client-cache/native-history.js';
import { formatBytes } from '../format.js';
import { recordedApprovalMode } from '../rpc/native-approval-mode.js';
import type { NativeSessionEnsureParams, NativeSessionInfo } from '../rpc/native-session.js';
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

/**
 * One rollover and how far it got. A retry continues it under the same reserved session and
 * command IDs, so a lost answer or a second press never starts a second successor.
 */
export interface NativeSessionRollover {
  readonly source: NativeSessionInfo;
  readonly brief: string;
  readonly commandId: string;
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
      ...(source.hierarchy ? { hierarchy: source.hierarchy } : {}),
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

/**
 * Starts the successor, gives it the brief, and only then closes the source and passes its name
 * on. Closing keeps the source's journal and transcript. A failure says what is left as it was;
 * calling again continues from there.
 */
export async function runNativeSessionRollover(
  rollover: NativeSessionRollover,
  request: NativeSessionRolloverRequest,
  newId: () => string,
): Promise<NativeSessionInfo> {
  const { source } = rollover;
  if (!rollover.successor) {
    const { session } = await step(
      'The new session was not confirmed, and this one stays open. Retry continues the same start',
      () => request<{ session: NativeSessionInfo }>(Methods.NATIVE_SESSION_ENSURE, rollover.params),
    );
    if (session.state === 'closed' || session.state === 'failed') {
      // The host keeps a failed start under its ID, so the next try needs another.
      rollover.params = { ...rollover.params, sessionId: newId() };
      throw new Error(
        `The new session could not start, and this one stays open: ${session.error ?? session.state}`,
      );
    }
    rollover.successor = session;
  }
  const successor = rollover.successor;
  const target = { sessionId: successor.id, executionNodeId: successor.executionNodeId };
  if (!rollover.briefSent) {
    await step(
      'The new session started, but its handover was not confirmed. This one stays open',
      () =>
        request(Methods.NATIVE_SESSION_SEND, {
          ...target,
          commandId: rollover.commandId,
          text: rollover.brief,
        }),
    );
    rollover.briefSent = true;
  }
  if (!rollover.sourceClosed) {
    await step('The new session is ready, but this one could not be closed', () =>
      request(Methods.NATIVE_SESSION_CLOSE, {
        sessionId: source.id,
        executionNodeId: source.executionNodeId,
      }),
    );
    rollover.sourceClosed = true;
  }
  // Names are unique among open sessions, so the name moves once the source has closed.
  if (source.name)
    await step(`The new session is ready, but it could not take the name "${source.name}"`, () =>
      request(Methods.NATIVE_SESSION_RENAME, { ...target, name: source.name }),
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
  const model = session.observedModel ?? session.model ?? 'default model';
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
