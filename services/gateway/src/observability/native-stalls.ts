import {
  decodeNativeSessionWaits,
  NATIVE_SESSION_LIST_WAITS,
  type NativeSessionWait,
} from '@farmslot/agent-runtime/native/supervision';

import { getNode } from '../fleet/machine-registry.js';
import { isNodeTransportUnavailableError } from '../fleet/node-rpc.js';
import { publishPRAutomationResources } from '../resources/pr-automation-changes.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { type StandaloneWaitTarget, standaloneWaitTargets } from '../security/native-standalone.js';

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

const thresholds = {
  approval: {
    field: 'pendingRequestSince',
    minutes: 5,
    message: 'An approval or question has waited',
  },
  queued: { field: 'queuedInputSince', minutes: 10, message: 'A queued message has waited' },
  turn: { field: 'turnStartedAt', minutes: 30, message: 'One turn has been running for' },
} as const;

/** A wait becomes a stall once it has lasted this long; NaN when there is no wait. */
const stallsAt = (session: NativeSessionWait, kind: NativeStallKind) =>
  Date.parse(session[thresholds[kind].field] ?? '') + thresholds[kind].minutes * 60_000;

/** When the next of these waits becomes a stall, or Infinity. */
export function nextStallAt(sessions: readonly NativeSessionWait[], now: number): number {
  let next = Infinity;
  for (const session of sessions)
    for (const kind of ['approval', 'queued', 'turn'] as const) {
      const at = stallsAt(session, kind);
      if (at > now && at < next) next = at;
    }
  return next;
}

export function nativeStalls(sessions: readonly NativeSessionWait[], now: number): NativeStall[] {
  const stalls: NativeStall[] = [];
  for (const session of sessions) {
    const { executionNodeId, id, name, runner } = session;
    for (const kind of ['approval', 'queued', 'turn'] as const) {
      const since = session[thresholds[kind].field];
      if (!since || !(stallsAt(session, kind) <= now)) continue;
      stalls.push({
        id: `native-stall:${executionNodeId}:${id}:${kind}:${since}`,
        kind,
        executionNodeId,
        sessionId: id,
        name,
        runner,
        since,
      });
    }
  }
  return stalls;
}

export function nativeStallMessage(stall: NativeStall): string {
  const { message, minutes } = thresholds[stall.kind];
  return `${message} at least ${minutes} min.`;
}

type ListWaits = (owner: string, executionNodeId: string) => Promise<unknown>;

const listWaits: ListWaits = (owner, executionNodeId) => {
  const node = executionNodeId === 'local' ? undefined : getNode(executionNodeId);
  if (node && !node.nativeSessions?.supportsStandaloneDelegation) return Promise.resolve([]);
  return routeNativeExecution(owner, NATIVE_SESSION_LIST_WAITS, { executionNodeId });
};

interface HostStalls {
  issuance: string;
  stalls: NativeStall[];
}

const SWEEP_MS = 60_000;

/**
 * Reads only the hosts' active standalone waits: once a minute, and at the moment a wait seen by
 * the last sweep reaches its threshold.
 */
export class NativeStallMonitor {
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private nextStallAt = Infinity;
  private work?: Promise<void>;
  private epoch = 0;
  private hosts = new Map<string, HostStalls>();
  /** The failure last logged for each host, so one is logged again only when it changes. */
  private unread = new Map<string, string>();

  constructor(
    private readonly changed: () => void,
    private readonly targets: () => Map<string, StandaloneWaitTarget> = standaloneWaitTargets,
    private readonly list: ListWaits = listWaits,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.poll(this.epoch);
  }

  private poll(epoch: number): void {
    void this.tick()
      .catch((error: unknown) => {
        // Credential reload and publication can fail. The next sweep retries.
        console.warn('Native stall sweep failed', error);
      })
      .then(() => {
        if (epoch !== this.epoch) return;
        const wait = Math.max(0, Math.min(SWEEP_MS, this.nextStallAt - Date.now()));
        this.timer = setTimeout(() => this.poll(epoch), wait);
        this.timer.unref();
      });
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.running = false;
    this.epoch += 1;
  }

  current(): NativeStall[] {
    if (!this.hosts.size) return [];
    const targets = this.targets();
    return [...this.hosts].flatMap(([node, host]) =>
      targets.get(node)?.issuance === host.issuance ? host.stalls : [],
    );
  }

  tick(now = Date.now()): Promise<void> {
    this.work ??= this.sweep(now, this.epoch).finally(() => {
      this.work = undefined;
    });
    return this.work;
  }

  /** Log a failed read unless this host last failed the same way; returns that failure. */
  private recordFailure(node: string, issuance: string, reason: unknown): string {
    const offline = isNodeTransportUnavailableError(reason);
    const failure = `${offline ? 'offline' : 'refused'} ${issuance}`;
    if (this.unread.get(node) !== failure)
      console.warn(
        offline
          ? `Native stalls on ${node} cannot be read while it is unreachable.`
          : `${node} refused the native stall read. If it runs an older release, update it and restart its native host.`,
        reason,
      );
    return failure;
  }

  private async sweep(now: number, epoch: number): Promise<void> {
    this.nextStallAt = Infinity;
    const targets = [...this.targets()].sort(([a], [b]) => a.localeCompare(b));
    const pages = await Promise.allSettled(
      targets.map(async ([node, { owner }]) =>
        decodeNativeSessionWaits(await this.list(owner, node), owner, node),
      ),
    );
    if (epoch !== this.epoch) return;
    const current = this.targets();
    const hosts = new Map<string, HostStalls>();
    const unread = new Map<string, string>();
    for (const [index, page] of pages.entries()) {
      const [node, { issuance }] = targets[index];
      // A read that ran under a replaced credential says nothing about the node's new one.
      if (current.get(node)?.issuance !== issuance) continue;
      // A failed read proves nothing about this owner's sessions.
      const previous = this.hosts.get(node);
      if (page.status === 'rejected')
        unread.set(node, this.recordFailure(node, issuance, page.reason));
      if (page.status === 'fulfilled') {
        this.nextStallAt = Math.min(this.nextStallAt, nextStallAt(page.value, now));
        const stalls = nativeStalls(page.value, now).sort((a, b) => a.id.localeCompare(b.id));
        if (stalls.length) hosts.set(node, { issuance, stalls });
      } else if (previous?.issuance === issuance) hosts.set(node, previous);
    }
    this.unread = unread;
    const before = JSON.stringify([...this.hosts]);
    this.hosts = hosts;
    if (JSON.stringify([...hosts]) !== before) {
      publishPRAutomationResources();
      this.changed();
    }
  }
}
