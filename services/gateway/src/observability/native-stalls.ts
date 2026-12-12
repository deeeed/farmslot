import {
  Methods,
  type NativeSessionListResult,
  type NativeSessionSummary,
} from '@farmslot/protocol';

import { routeNativeExecution } from '../runners/native/node.js';
import { nativeOwnerTargets } from '../security/native-standalone.js';

export type NativeStallKind = 'approval' | 'queued' | 'turn';

/** A native session waiting longer than an operator should leave it. */
export interface NativeStall {
  /** Stable for one stall; a later stall of the same kind gets a new id. */
  id: string;
  kind: NativeStallKind;
  executionNodeId: string;
  sessionId: string;
  name?: string;
  runner: string;
  since: string;
}

export const NATIVE_STALL_AFTER_MS: Record<NativeStallKind, number> = {
  approval: 5 * 60_000,
  queued: 10 * 60_000,
  turn: 30 * 60_000,
};

function sinceOf(session: NativeSessionSummary, kind: NativeStallKind): string | undefined {
  if (kind === 'approval') return session.pendingRequestSince;
  if (kind === 'queued') return session.queuedInputSince;
  return session.state === 'running' ? session.turnStartedAt : undefined;
}

export function nativeStalls(
  executionNodeId: string,
  sessions: readonly NativeSessionSummary[],
  now: number,
): NativeStall[] {
  const stalls: NativeStall[] = [];
  for (const session of sessions)
    for (const kind of ['approval', 'queued', 'turn'] as const) {
      const since = sinceOf(session, kind);
      const at = Date.parse(since ?? '');
      if (!since || !Number.isFinite(at) || now - at <= NATIVE_STALL_AFTER_MS[kind]) continue;
      stalls.push({
        id: `native-stall:${executionNodeId}:${session.id}:${kind}:${since}`,
        kind,
        executionNodeId,
        sessionId: session.id,
        ...(session.name ? { name: session.name } : {}),
        runner: session.runner,
        since,
      });
    }
  return stalls;
}

export function nativeStallMessage(stall: NativeStall, now: number): string {
  const minutes = Math.max(1, Math.floor((now - Date.parse(stall.since)) / 60_000));
  if (stall.kind === 'approval') return `An approval or question has waited ${minutes} min.`;
  if (stall.kind === 'queued') return `A queued message has waited ${minutes} min.`;
  return `One turn has been running for ${minutes} min.`;
}

type ListSessions = (owner: string, executionNodeId: string) => Promise<NativeSessionListResult>;

const listSessions: ListSessions = async (owner, executionNodeId) =>
  (await routeNativeExecution(owner, Methods.NATIVE_SESSION_LIST, {
    executionNodeId,
  })) as NativeSessionListResult;

/**
 * Polls every native host once a minute and keeps the sessions that are stuck. Deterministic:
 * timestamps from the hosts' own session rows, no model in the loop.
 */
export class NativeStallMonitor {
  private timer?: ReturnType<typeof setInterval>;
  private work?: Promise<void>;
  private stalls: NativeStall[] = [];

  constructor(
    private readonly changed: () => void,
    private readonly targets: () => Map<string, string> = nativeOwnerTargets,
    private readonly list: ListSessions = listSessions,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  current(): NativeStall[] {
    return this.stalls;
  }

  tick(now = Date.now()): Promise<void> {
    this.work ??= this.sweep(now).finally(() => {
      this.work = undefined;
    });
    return this.work;
  }

  private async sweep(now: number): Promise<void> {
    const targets = [...this.targets()];
    const pages = await Promise.allSettled(
      targets.map(([executionNodeId, owner]) => this.list(owner, executionNodeId)),
    );
    const stalls: NativeStall[] = [];
    for (const [index, page] of pages.entries()) {
      const executionNodeId = targets[index][0];
      stalls.push(
        ...(page.status === 'fulfilled'
          ? nativeStalls(executionNodeId, page.value.sessions, now)
          : // An unreachable host proves nothing about its sessions: keep what it last reported.
            this.stalls.filter((stall) => stall.executionNodeId === executionNodeId)),
      );
    }
    const before = JSON.stringify(this.stalls);
    this.stalls = stalls;
    if (JSON.stringify(stalls) !== before) this.changed();
  }
}
