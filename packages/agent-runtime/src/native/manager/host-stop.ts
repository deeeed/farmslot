// What a new host does with the sessions its predecessor left running.
import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { NativeSessionCreateParams, NativeSessionInfo } from '@farmslot/protocol';

import { buildDrainRehydrateLaunch, standaloneResumeKeepReason } from '../host-drain-rehydrate.js';
import { NATIVE_HOST_GRACEFUL_RETIRE_FILE } from '../host-runtime.js';
import { readJson } from '../storage.js';
import type { NativeEventInput } from '../types.js';

import { admit } from './admission.js';
import { appendSessionEvent } from './events.js';
import { persistRecord, sessionRecord } from './journal.js';
import {
  ownedRecord,
  reconcileMissingProcess,
  RESUMABLE_STOPPED_RECOVERY,
  STOPPED_RECOVERY,
} from './process-liveness.js';
import { createSession } from './startup.js';
import {
  isEndedState,
  type ManagerState,
  markClosed,
  markFailed,
  type SessionRecord,
} from './types.js';

const IDLE_RECOVERY = 'Native host refreshed while idle. Resume to continue this session.';
const CRASHED_IDLE_RECOVERY =
  'Native host stopped while this session was idle. Resume to continue this session.';
const CRASHED_IDLE_UNCONFIRMED =
  'Native host stopped while this session was idle. Verify its old process group is stopped, then resume to continue this session.';
/** Its process may only be confirmed stopped after this event, so the event claims neither. */
const STOPPED_MID_TURN = 'Native host stopped mid-turn.';

/** The host a client retired on purpose, from the marker it leaves; read once. */
export function readGracefulRetireHostPid(state: Pick<ManagerState, 'root'>): number | undefined {
  const marker = join(dirname(state.root), NATIVE_HOST_GRACEFUL_RETIRE_FILE);
  if (!existsSync(marker)) return undefined;
  try {
    const parsed = readJson<{ hostPid?: unknown }>(marker);
    return typeof parsed.hostPid === 'number' && Number.isSafeInteger(parsed.hostPid)
      ? parsed.hostPid
      : undefined;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT')
      return undefined;
    throw error;
  } finally {
    rmSync(marker, { force: true });
  }
}

function stoppedCleanly(record: SessionRecord, retiredHostPid: number | undefined): boolean {
  return (
    record.info.processStopped === true &&
    (record.gracefulHostStop === true ||
      (retiredHostPid !== undefined && record.info.hostPid === retiredHostPid))
  );
}

function hadNoInputInFlight(record: SessionRecord): boolean {
  if (record.info.state !== 'idle' || record.pendingRequests.size > 0) return false;
  return ![...record.commands.values()].some(
    (command) =>
      command.generation === record.info.generation &&
      (command.queued || ['pending', 'unknown', 'accepted'].includes(command.state)),
  );
}

/**
 * Record that a session's runner ended with the previous host. `resumes` is saved with it, so that
 * a later host still resumes it: the flag goes once a resume has started, or when it is closed.
 */
function settle(
  state: ManagerState,
  record: SessionRecord,
  { idle, clean = true, resumes }: { idle: boolean; clean?: boolean; resumes: boolean },
): void {
  if (!idle)
    for (const command of record.commands.values())
      if (command.state === 'pending' && !command.queued) command.state = 'unknown';
  if (idle) markClosed(record.info);
  else markFailed(record.info);
  if (idle) record.info.recovery = clean ? IDLE_RECOVERY : CRASHED_IDLE_RECOVERY;
  else
    record.info.recovery =
      resumes && record.info.processStopped ? RESUMABLE_STOPPED_RECOVERY : STOPPED_RECOVERY;
  // A host that also ends before the resume succeeds does not extend the time to resume.
  record.info.hostStoppedAt ??= new Date().toISOString();
  if (resumes) record.info.resumesOnInput = true;
  const event: NativeEventInput = {
    type: 'session.closed',
    text: !idle && resumes ? STOPPED_MID_TURN : record.info.recovery,
  };
  appendSessionEvent(state, record, idle ? event : { ...event, status: 'failed' });
  // After a kill nobody confirmed the runner's stop, and the next supervisor needs that recorded.
  // An idle runner lost nothing with it, so its missing process closes it without an error.
  reconcileMissingProcess(state, record, undefined, { idle });
  // A runner that may still be running needs its stop verified before a resume can start.
  if (idle && !clean && record.info.processPid && !record.info.processStopped) {
    record.info.recovery = CRASHED_IDLE_UNCONFIRMED;
    persistRecord(state, record);
  }
}

const settled = (work: Promise<unknown>): Promise<void> =>
  work.then(
    () => {},
    () => {}, // Whoever started the work gets its error; here only its end matters.
  );

interface Recovery {
  idle: boolean;
  /** Still live in its journal: if this host dies before its resume starts, the next one finds it. */
  unsettled: boolean;
  resuming?: Promise<NativeSessionInfo>;
  /** Settles when a caller's own resume, with other settings, has started or wholly failed. */
  changing?: Promise<void>;
  cancelled?: boolean;
  /** The generation this host resumed it as. */
  generation?: string;
}

/**
 * Standalone sessions whose runner ended with the previous host. After a clean stop the new
 * host resumes each of them, under its own ID, so a host refresh doesn't end a conversation.
 * After a crash a session is resumed only when somebody sends it input, so that one session
 * can't keep bringing its host down. A worker's session belongs to its run, which resumes it.
 */
export class HostStoppedSessions {
  private readonly recoveries = new Map<string, Recovery>();

  constructor(private readonly state: ManagerState) {}

  /** Take in a session the previous host was still running. */
  add(record: SessionRecord, retiredHostPid: number | undefined): void {
    const clean = stoppedCleanly(record, retiredHostPid);
    // A standalone session with no turn, request or input in flight lost nothing with its host,
    // crash or not. A crashed worker stays failed: its run decides what happens to it.
    const idle = (clean || !record.info.workerManaged) && hadNoInputInFlight(record);
    const resumes =
      !record.info.workerManaged &&
      record.info.state !== 'closing' &&
      !standaloneResumeKeepReason(record.info) &&
      // Only the digest of its environment was kept; whoever set the values must resume it.
      !record.context.sessionEnvDigest;
    if (resumes && clean) this.recoveries.set(record.info.id, { idle, unsettled: true });
    else settle(this.state, record, { idle, clean, resumes });
  }

  private waiting(id: string): boolean {
    const info = this.state.sessions.get(id)?.info;
    return (
      this.recoveries.get(id)?.unsettled === true ||
      (info?.resumesOnInput === true && isEndedState(info.state))
    );
  }

  /** Resolves once the session has a runner again; undefined when this host didn't lose it. */
  ready(owner: string, id: string): Promise<unknown> | undefined {
    if (this.state.sessions.get(id)?.info.ownerPrincipalId !== owner) return undefined;
    const recovery = this.recoveries.get(id);
    // Its state says `failed` before its failure is recorded, so the state alone can't tell.
    if (recovery?.changing) return recovery.changing.then(() => this.ready(owner, id));
    return recovery?.resuming ?? (this.waiting(id) ? this.resume(id) : undefined);
  }

  /**
   * The resumed session for a caller that asks to resume it too, instead of a second runner.
   * `create` is the caller's own resume, used when it changes the settings: one resume at a time,
   * or the failure of an earlier one is recorded over the one that took the input.
   */
  join(
    owner: string,
    params: NativeSessionCreateParams,
    create: () => Promise<NativeSessionInfo>,
  ): Promise<NativeSessionInfo> | undefined {
    if (!params.resumeSessionId) return undefined;
    for (const [id, { info }] of this.state.sessions) {
      const recovery = this.recoveries.get(id);
      if (
        (!recovery && !this.waiting(id)) ||
        info.ownerPrincipalId !== owner ||
        info.runner !== params.runner ||
        info.cwd !== params.cwd ||
        info.nativeSessionId !== params.resumeSessionId
      )
        continue;
      const changes = (['model', 'mode', 'effort', 'approvalMode', 'profileId', 'name'] as const)
        .filter((key) => params[key] !== undefined)
        .some((key) => params[key] !== info[key]);
      const other = recovery?.changing ?? (changes ? recovery?.resuming : undefined);
      if (other) return settled(other).then(() => this.join(owner, params, create) ?? create());
      // The caller's own resume takes it from here; if that fails, the next message resumes it.
      if (changes) return this.waiting(id) ? this.change(id, create) : undefined;
      if (recovery?.resuming || this.waiting(id)) return this.resume(id);
      return info.generation === recovery?.generation && !isEndedState(info.state)
        ? Promise.resolve(info)
        : undefined;
    }
    return undefined;
  }

  /**
   * The session is being closed: it isn't resumed any more, now or by a later host. A resume
   * still being checked can't start its runner after this; one that started it is closed like
   * any other starting session.
   */
  cancel(owner: string, id: string, options?: { ifIdle?: boolean }): void {
    const recovery = this.recoveries.get(id);
    if (!recovery && !this.state.sessions.get(id)?.info.resumesOnInput) return;
    const record = sessionRecord(this.state, owner, id);
    // A guarded close refuses a session that is starting, so its resume goes on.
    if (options?.ifIdle && !recovery?.unsettled && !isEndedState(record.info.state)) return;
    if (recovery) recovery.cancelled = true;
    this.recoveries.delete(id);
    if (recovery?.unsettled) settle(this.state, record, { idle: recovery.idle, resumes: false });
    else if (record.info.resumesOnInput) {
      delete record.info.resumesOnInput;
      if (record.info.recovery === RESUMABLE_STOPPED_RECOVERY)
        record.info.recovery = STOPPED_RECOVERY;
      persistRecord(this.state, record);
    }
  }

  /** Resume every session that a clean stop ended, one after another. */
  async resumeAll(log: (message: string) => void): Promise<void> {
    const ids = [...this.recoveries.keys()];
    if (!ids.length) return;
    // Held open for the whole list: a refresh between two of them would fence the rest out.
    await admit(this.state, async () => {
      for (const id of ids) {
        const session = this.state.sessions.get(id);
        const resumed = session && this.ready(session.info.ownerPrincipalId, id);
        if (!resumed) continue;
        try {
          await resumed;
          log(`Resumed session ${id} after its host stopped`);
        } catch (error) {
          // The session says how to resume it, and its next input tries again.
          log(`Session ${id} was not resumed: ${(error as Error).message}`);
        }
      }
    });
  }

  private settle(id: string, recovery: Recovery): void {
    recovery.unsettled = false;
    settle(this.state, this.state.sessions.get(id)!, { idle: recovery.idle, resumes: true });
  }

  private recovery(id: string): Recovery {
    const recovery = this.recoveries.get(id) ?? { idle: false, unsettled: false };
    this.recoveries.set(id, recovery);
    return recovery;
  }

  private change(id: string, create: () => Promise<NativeSessionInfo>): Promise<NativeSessionInfo> {
    const recovery = this.recovery(id);
    if (recovery.unsettled) this.settle(id, recovery);
    const created = create();
    recovery.changing = settled(created).then(() => {
      recovery.changing = undefined;
    });
    return created;
  }

  private resume(id: string): Promise<NativeSessionInfo> {
    const recovery = this.recovery(id);
    recovery.resuming ??= this.start(id, recovery).then(
      (info) => {
        recovery.resuming = undefined;
        recovery.generation = info.generation;
        return info;
      },
      (error: unknown) => {
        recovery.resuming = undefined;
        throw error;
      },
    );
    return recovery.resuming;
  }

  private async start(id: string, recovery: Recovery): Promise<NativeSessionInfo> {
    if (recovery.unsettled) this.settle(id, recovery);
    const owner = this.state.sessions.get(id)!.info.ownerPrincipalId;
    const record = ownedRecord(this.state, owner, id);
    const { params, requester, executable } = buildDrainRehydrateLaunch(record.info);
    return createSession(
      this.state,
      owner,
      params,
      undefined,
      requester,
      // A runner that updated itself since may have removed the version this session started on.
      executable && existsSync(executable) ? executable : undefined,
      () => {
        if (recovery.cancelled) throw new Error('Native session was closed before it was resumed');
      },
    );
  }
}
