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
import { ownedRecord } from './process-liveness.js';
import { createSession } from './startup.js';
import { isEndedState, type ManagerState, type SessionRecord } from './types.js';

const IDLE_RECOVERY = 'Native host refreshed while idle. Resume to continue this session.';
const STOPPED_RECOVERY =
  'Native host stopped. Verify the old process group is stopped, then explicitly resume the saved native identity.';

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

/** Record that a session's runner ended with the previous host, so the session can be resumed. */
function settle(state: ManagerState, record: SessionRecord, idle: boolean): void {
  if (!idle)
    for (const command of record.commands.values())
      if (command.state === 'pending' && !command.queued) command.state = 'unknown';
  record.info.state = idle ? 'closed' : 'failed';
  record.info.recovery = idle ? IDLE_RECOVERY : STOPPED_RECOVERY;
  const event: NativeEventInput = { type: 'session.closed', text: record.info.recovery };
  appendSessionEvent(state, record, idle ? event : { ...event, status: 'failed' });
}

/**
 * Standalone sessions whose runner ended with the previous host. After a clean stop the new
 * host resumes each of them, under its own ID, so a host refresh doesn't end a conversation.
 * After a crash a session is resumed only when somebody sends it input, so that one session
 * can't keep bringing its host down. A worker's session belongs to its run, which resumes it.
 */
export class HostStoppedSessions {
  private readonly entries = new Map<
    string,
    { clean: boolean; idle: boolean; resuming?: Promise<NativeSessionInfo>; generation?: string }
  >();

  constructor(private readonly state: ManagerState) {}

  /** Take in a session the previous host was still running. */
  add(record: SessionRecord, retiredHostPid: number | undefined): void {
    const clean = stoppedCleanly(record, retiredHostPid);
    const idle = clean && hadNoInputInFlight(record);
    const resumable =
      !record.info.workerManaged &&
      record.info.state !== 'closing' &&
      !standaloneResumeKeepReason(record.info) &&
      // Only the digest of its environment was kept; whoever set the values must resume it.
      !record.context.sessionEnvDigest;
    if (resumable) this.entries.set(record.info.id, { clean, idle });
    // One that is about to be resumed stays live in its journal until then: if this host stops
    // first, the next one still finds it.
    if (!resumable || !clean) settle(this.state, record, idle);
  }

  /** Resolves once the session has a runner again; undefined when this host didn't lose it. */
  ready(owner: string, id: string): Promise<unknown> | undefined {
    const entry = this.entries.get(id);
    if (!entry || entry.generation || this.state.sessions.get(id)?.info.ownerPrincipalId !== owner)
      return undefined;
    return this.resume(id);
  }

  /** The resumed session for a caller that asks to resume it too, instead of a second runner. */
  join(owner: string, params: NativeSessionCreateParams): Promise<NativeSessionInfo> | undefined {
    if (!params.resumeSessionId) return undefined;
    for (const [id, entry] of this.entries) {
      const info = this.state.sessions.get(id)?.info;
      if (
        info?.ownerPrincipalId !== owner ||
        info.runner !== params.runner ||
        info.cwd !== params.cwd ||
        (info.nativeSessionId && info.nativeSessionId !== params.resumeSessionId)
      )
        continue;
      const changes = (['model', 'mode', 'effort', 'approvalMode', 'profileId', 'name'] as const)
        .filter((key) => params[key] !== undefined)
        .some((key) => params[key] !== info[key]);
      if (entry.generation)
        return !changes && info.generation === entry.generation && !isEndedState(info.state)
          ? Promise.resolve(info)
          : undefined;
      if (!info.nativeSessionId && !entry.resuming) continue;
      if (!changes) return this.resume(id);
      if (entry.resuming) return undefined;
      this.release(owner, id);
      return undefined;
    }
    return undefined;
  }

  /** Leave the session to its caller, who closes it or resumes it with other settings. */
  release(owner: string, id: string): void {
    const entry = this.entries.get(id);
    const record = this.state.sessions.get(id);
    if (!entry || record?.info.ownerPrincipalId !== owner) return;
    this.entries.delete(id);
    if (!entry.resuming && !isEndedState(record.info.state)) settle(this.state, record, entry.idle);
  }

  /** Resume every session that a clean stop ended, one after another. */
  async resumeAll(log: (message: string) => void): Promise<void> {
    const ids = [...this.entries].filter(([, entry]) => entry.clean).map(([id]) => id);
    if (!ids.length) return;
    // Held open for the whole list: a refresh between two of them would fence the rest out.
    await admit(this.state, async () => {
      for (const id of ids) {
        if (!this.entries.has(id)) continue;
        try {
          await this.resume(id);
          log(`Resumed session ${id} after its host stopped`);
        } catch (error) {
          // The session says how to resume it, and its next input tries again.
          log(`Session ${id} was not resumed: ${(error as Error).message}`);
        }
      }
    });
  }

  private resume(id: string): Promise<NativeSessionInfo> {
    const entry = this.entries.get(id)!;
    entry.resuming ??= this.start(id, entry.idle).then(
      (info) => {
        entry.generation = info.generation;
        return info;
      },
      (error: unknown) => {
        entry.resuming = undefined;
        throw error;
      },
    );
    return entry.resuming;
  }

  private async start(id: string, idle: boolean): Promise<NativeSessionInfo> {
    const owner = this.state.sessions.get(id)!.info.ownerPrincipalId;
    const record = ownedRecord(this.state, owner, id);
    const { params, requester, executable } = buildDrainRehydrateLaunch(record.info);
    if (!isEndedState(record.info.state)) settle(this.state, record, idle);
    return createSession(
      this.state,
      owner,
      params,
      undefined,
      requester,
      // A runner that updated itself since may have removed the version this session started on.
      executable && existsSync(executable) ? executable : undefined,
    );
  }
}
