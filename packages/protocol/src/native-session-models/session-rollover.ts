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
  type NativeSessionHandoverMessage,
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

/** The plan no longer fits the session: drop it, and the next try makes one from what it is now. */
export class StaleNativeSessionRolloverError extends Error {}

function assertApprovalConfirmed(session: Pick<NativeSessionInfo, 'approvalModePending'>): void {
  if (session.approvalModePending)
    throw new StaleNativeSessionRolloverError(
      'Tool approvals are unconfirmed. Set them again before replacing this session.',
    );
}

/**
 * Where a chat continues when not on its own runner. It replaces the whole selection: what it leaves
 * out is the target runner's default, never the source's setting.
 */
export interface NativeSessionRolloverTarget {
  runner: string;
  model?: string;
  effort?: string;
  /** Absent is the node's own account. */
  profile?: { profileId: string; accountContextId: string };
  /** The interaction modes of the target runner, from the catalog. */
  modes?: readonly NativeSessionInfo['mode'][];
}

/** The source's mode, or the target runner's first one where it has no such mode. */
const rolloverMode = (
  session: Pick<NativeSessionInfo, 'mode'>,
  target: NativeSessionRolloverTarget | undefined,
): NativeSessionInfo['mode'] =>
  !target?.modes?.length || target.modes.includes(session.mode) ? session.mode : target.modes[0]!;

/** The runner, model, effort and account the successor starts with. */
function rolloverSelection(
  source: NativeSessionInfo,
  target: NativeSessionRolloverTarget | undefined,
): Omit<NativeSessionEnsureParams, 'sessionId'> {
  if (!target) {
    const model = rolloverModel(source);
    return { ...nativeImplementSession(source), ...(model ? { model } : {}) };
  }
  return {
    executionNodeId: source.executionNodeId,
    cwd: source.cwd,
    runner: target.runner,
    ...(target.model ? { model: target.model } : {}),
    ...(target.effort ? { effort: target.effort } : {}),
    ...target.profile,
    continuesSessionId: source.id,
  };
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
  /** Where it continues, when not on the source's own runner; a retry keeps it. */
  readonly target?: NativeSessionRolloverTarget;
  readonly brief: string;
  commandId: string;
  params: NativeSessionEnsureParams;
  successor?: NativeSessionInfo;
  briefSent?: true;
  /** The successor was restarted, so an accepted brief may be of a turn that died with its run. */
  restarted?: true;
  sourceClosed?: true;
}

export function planNativeSessionRollover(
  source: NativeSessionInfo,
  inventory: readonly InventorySession[],
  newId: () => string,
  now: number,
  {
    target,
    messages,
  }: {
    target?: NativeSessionRolloverTarget;
    /** The end of the conversation, for the brief. */
    messages?: readonly NativeSessionHandoverMessage[];
  } = {},
): NativeSessionRollover {
  assertApprovalConfirmed(source);
  // The parent link is the gateway's: a session read from its host does not carry it.
  const hierarchy = listedNativeSession(source, inventory)?.hierarchy ?? source.hierarchy;
  return {
    source,
    ...(target ? { target } : {}),
    brief: buildNativeSessionHandoverBrief(
      source,
      evaluateNativeSessionInfoHealth(source, undefined, now),
      { lanes: activeNativeChildLanes(source, inventory), messages },
    ),
    commandId: newId(),
    params: {
      ...rolloverSelection(source, target),
      mode: rolloverMode(source, target),
      approvalMode: recordedApprovalMode(source),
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

const hasCode = (cause: unknown, code: string) =>
  cause instanceof Error && 'code' in cause && cause.code === code;

async function step<T>(failed: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    if (cause instanceof StaleNativeSessionRolloverError)
      throw new StaleNativeSessionRolloverError(
        `The new session was refused, and this one stays open: ${errorText(cause)}`,
        { cause },
      );
    throw new Error(`${failed}: ${errorText(cause)}`, { cause });
  }
}

export interface NativeSessionRolloverIo {
  request: NativeSessionRolloverRequest;
  newId: () => string;
  wait: (ms: number) => Promise<void>;
  /** The source as the gateway has it now; absent once the client stopped following it. */
  current: () => NativeSessionInfo | undefined;
}

/**
 * Closing goes by ID alone, so a session restarted or changed since the plan must stop here. One
 * already closed, as after a close whose answer was lost, is not closed again.
 */
function checkSource(
  rollover: NativeSessionRollover,
  current: NativeSessionInfo | undefined,
): void {
  const { source, params, successor, sourceClosed } = rollover;
  if (sourceClosed) return;
  if (!current)
    throw new Error(
      'The replacement paused, because this session is no longer followed here. It stays open. Retry continues.',
    );
  if (current.generation === source.generation && current.state === 'closed') {
    rollover.sourceClosed = true;
    return;
  }
  assertApprovalConfirmed(current);
  const changed =
    current.generation !== source.generation
      ? 'This session was restarted'
      : recordedApprovalMode(current) !== params.approvalMode
        ? 'Tool approvals changed'
        : undefined;
  if (changed)
    throw new StaleNativeSessionRolloverError(
      `${changed} since the replacement began. Replace the session again to use what it is now.${successor ? ' The new session that already started stays open.' : ''}`,
    );
}

const BRIEF_CHECK_MS = 1_000;
const BRIEF_CHECKS = 30;

/**
 * Whether a failed first start leaves no session behind, so the next try may choose another target.
 * Closing the reserved session tells: it was never there, or is not any more. A host that cannot
 * tell keeps the plan, because the session may still be starting.
 */
async function leftNothing(
  { params, target }: NativeSessionRollover,
  cause: unknown,
  request: NativeSessionRolloverRequest,
): Promise<boolean> {
  if (hasCode(cause, 'INVALID_PARAMS')) return true;
  if (!target || !hasCode(cause, 'NATIVE_SESSION_ERROR')) return false;
  const { sessionId, executionNodeId } = params;
  try {
    await request(Methods.NATIVE_SESSION_CLOSE, { sessionId, executionNodeId });
    return true;
  } catch (missing) {
    // Any other failure says nothing about the start, whose own error the reader sees.
    return hasCode(missing, 'NOT_FOUND');
  }
}

/** Confirms the successor, again on a retry: it may have ended since the last attempt. */
async function startSuccessor(
  rollover: NativeSessionRollover,
  { request, newId }: NativeSessionRolloverIo,
): Promise<NativeSessionInfo> {
  const { session } = await step(
    `The new session was not confirmed${rollover.sourceClosed ? '' : ', and this one stays open'}. Retry continues the same start`,
    () =>
      request<{ session: NativeSessionInfo }>(Methods.NATIVE_SESSION_ENSURE, rollover.params).catch(
        async (cause: unknown) => {
          if (!rollover.successor && (await leftNothing(rollover, cause, request)))
            throw new StaleNativeSessionRolloverError(errorText(cause), { cause });
          throw cause;
        },
      ),
  );
  if (session.state === 'closed' || session.state === 'closing' || session.state === 'failed') {
    const failure = `The new session could not start${rollover.sourceClosed ? '' : ', and this one stays open'}: ${session.error ?? session.state}`;
    // Nothing went to it yet, so the next try may choose another target.
    if (rollover.target && !rollover.successor) throw new StaleNativeSessionRolloverError(failure);
    // The host keeps an ended session under its ID, so the next try needs another.
    rollover.params = { ...rollover.params, sessionId: newId() };
    rollover.commandId = newId();
    delete rollover.successor;
    delete rollover.briefSent;
    delete rollover.restarted;
    throw new Error(failure);
  }
  if (rollover.successor && rollover.successor.generation !== session.generation) {
    // The host moves a queued command to the new run, so the same ID never delivers it twice.
    delete rollover.briefSent;
    rollover.restarted = true;
  }
  rollover.successor = session;
  return session;
}

/**
 * Sends the brief and waits until the runner took it: a send alone may only be queued, or written
 * to a runner that never answers. Sending the same command again only reads its receipt, so a
 * retry also learns of a turn that failed since. Returns whether it had to wait.
 */
async function deliverBrief(
  rollover: NativeSessionRollover,
  successor: NativeSessionInfo,
  { request, newId, wait }: NativeSessionRolloverIo,
): Promise<boolean> {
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
      delete rollover.briefSent;
      throw new Error('the runner did not complete it');
    }
    if (rollover.restarted ? receipt.state === 'completed' : receipt.accepted) {
      rollover.briefSent = true;
      return check > 0;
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
  checkSource(rollover, io.current());
  const successor = await startSuccessor(rollover, io);
  // Checked before each step that acts on it: the last answer may have taken a while.
  checkSource(rollover, io.current());
  if (!rollover.sourceClosed || !rollover.briefSent) {
    const unconfirmed = `The new session started, but its handover was not confirmed${rollover.sourceClosed ? '' : '. This one stays open'}`;
    const waited = await step(unconfirmed, () => deliverBrief(rollover, successor, io));
    if (waited) await startSuccessor(rollover, io);
    if (!rollover.briefSent) throw new Error(`${unconfirmed}: the new session was restarted`);
  }
  checkSource(rollover, io.current());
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
  target?: NativeSessionRolloverTarget,
): NativeSessionRolloverSummary {
  const lanes = activeNativeChildLanes(session, inventory).length;
  const runner = target?.runner ?? session.runner;
  const model = (target ? target.model : rolloverModel(session)) ?? 'default model';
  const mode = rolloverMode(session, target);
  const name = session.name ?? session.id.slice(0, 8);
  return {
    title: target ? `Continue "${name}" on ${runner}?` : `Replace session "${name}"?`,
    target: `${session.cwd} on ${session.executionNodeId} · ${runner} · ${model}${target?.profile ? ` · account ${target.profile.profileId}` : ''}`,
    ...(session.journalBytes !== undefined ? { journal: formatBytes(session.journalBytes) } : {}),
    consequences: [
      `A new session starts there with a short handover${session.name ? ' and takes over the name' : ''}.`,
      ...(target
        ? [
            'The handover quotes the last messages of this chat, which the account you choose reads.',
          ]
        : []),
      ...(mode !== session.mode
        ? [`${runner} has no ${session.mode} mode, so the new session starts in ${mode} mode.`]
        : []),
      'This session closes. Its log and transcript are kept.',
      ...(session.state === 'running' || session.state === 'waiting'
        ? ['It is working now: its current turn and queued messages stop.']
        : []),
      'Its active watches end.',
      ...(session.customEnvironment
        ? ['It was started with its own environment values, which the new session does not get.']
        : []),
      ...(lanes
        ? [
            `${lanes} open child ${lanes === 1 ? 'lane keeps' : 'lanes keep'} running, and the handover lists ${lanes === 1 ? 'it' : 'them'}.`,
          ]
        : []),
    ],
  };
}
