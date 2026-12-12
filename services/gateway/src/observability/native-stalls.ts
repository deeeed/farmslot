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

/** The waits that are stalls now, and when the next of the others becomes one (or Infinity). */
export function classifyWaits(
  sessions: readonly NativeSessionWait[],
  now: number,
): { stalls: NativeStall[]; dueAt: number } {
  const stalls: NativeStall[] = [];
  let dueAt = Infinity;
  for (const session of sessions) {
    const { executionNodeId, id, name, runner } = session;
    for (const kind of ['approval', 'queued', 'turn'] as const) {
      const since = session[thresholds[kind].field];
      const at = stallsAt(session, kind);
      if (at > now) dueAt = Math.min(dueAt, at);
      if (!since || !(at <= now)) continue;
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
  return { stalls: stalls.sort((a, b) => a.id.localeCompare(b.id)), dueAt };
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

interface HostWaits {
  issuance: string;
  stalls: NativeStall[];
  /** When the next wait this host reported becomes a stall, or Infinity. */
  dueAt: number;
}

const SWEEP_MS = 60_000;

/**
 * Reads only the hosts' active standalone waits: every host once a minute, and one host again when
 * a wait it reported reaches its limit. Each host is published as soon as it answers, so a slow
 * host delays only its own stalls.
 */
export class NativeStallMonitor {
  private sweepTimer?: ReturnType<typeof setInterval>;
  private dueTimer?: ReturnType<typeof setTimeout>;
  /** The limit `dueTimer` waits for, or Infinity. */
  private nextDueAt = Infinity;
  private epoch = 0;
  private hosts = new Map<string, HostWaits>();
  private reads = new Map<string, { issuance: string; work: Promise<void> }>();
  /** The failure last logged for each host, so one is logged again only when it changes. */
  private unread = new Map<string, string>();

  constructor(
    private readonly changed: () => void,
    private readonly targets: () => ReadonlyMap<
      string,
      StandaloneWaitTarget
    > = standaloneWaitTargets,
    private readonly list: ListWaits = listWaits,
  ) {}

  start(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.poll(() => this.tick()), SWEEP_MS);
    this.sweepTimer.unref();
    this.poll(() => this.tick());
  }

  stop(): void {
    clearInterval(this.sweepTimer);
    clearTimeout(this.dueTimer);
    this.nextDueAt = Infinity;
    this.sweepTimer = undefined;
    this.epoch += 1;
    this.reads.clear();
  }

  current(): NativeStall[] {
    const hosts = [...this.hosts].filter(([, { stalls }]) => stalls.length);
    if (!hosts.length) return [];
    const targets = this.targets();
    return hosts
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([node, host]) =>
        targets.get(node)?.issuance === host.issuance ? host.stalls : [],
      );
  }

  /** Read every issued host; settles once each has answered or failed. */
  async tick(): Promise<void> {
    const targets = this.targets();
    let dropped = false;
    for (const [node, { issuance, stalls }] of this.hosts) {
      if (targets.get(node)?.issuance === issuance) continue;
      this.hosts.delete(node);
      dropped ||= stalls.length > 0;
    }
    for (const node of this.unread.keys()) if (!targets.has(node)) this.unread.delete(node);
    if (dropped) this.publish();
    await Promise.all([...targets].map(([node, target]) => this.read(node, target)));
  }

  private poll(work: () => Promise<void>): void {
    work().catch((error: unknown) => {
      // Credential reload and publication can fail. The next sweep retries.
      console.warn('Native stall sweep failed', error);
    });
  }

  /** Read only the hosts with a wait that has reached its limit. */
  private async readDue(): Promise<void> {
    const now = Date.now();
    const due = [...this.hosts].filter(([, { dueAt }]) => dueAt <= now);
    // One read per limit: if it fails, the next sweep reads this host again.
    for (const [, host] of due) host.dueAt = Infinity;
    this.nextDueAt = Infinity;
    this.armDue(Math.min(...[...this.hosts.values()].map(({ dueAt }) => dueAt)));
    if (!due.length) return;
    const targets = this.targets();
    await Promise.all(
      due.map(([node, { issuance }]) => {
        const target = targets.get(node);
        return target?.issuance === issuance ? this.read(node, target) : undefined;
      }),
    );
  }

  /** Wake for this limit unless an earlier one is armed. A wake whose wait has ended only re-arms. */
  private armDue(at: number): void {
    if (!this.sweepTimer || at >= this.nextDueAt) return;
    clearTimeout(this.dueTimer);
    this.nextDueAt = at;
    // A host clock far ahead can put a limit beyond what a timer holds, so wake within a sweep.
    const wait = Math.max(0, Math.min(SWEEP_MS, at - Date.now()));
    this.dueTimer = setTimeout(() => this.poll(() => this.readDue()), wait);
    this.dueTimer.unref();
  }

  /** A host is asked once at a time; a replaced credential starts its own read. */
  private read(node: string, target: StandaloneWaitTarget): Promise<void> {
    const pending = this.reads.get(node);
    if (pending?.issuance === target.issuance) return pending.work;
    const work = this.readHost(node, target, this.epoch).finally(() => {
      if (this.reads.get(node)?.work === work) this.reads.delete(node);
    });
    this.reads.set(node, { issuance: target.issuance, work });
    return work;
  }

  private async readHost(
    node: string,
    { owner, issuance }: StandaloneWaitTarget,
    epoch: number,
  ): Promise<void> {
    const [page] = await Promise.allSettled([
      (async () => decodeNativeSessionWaits(await this.list(owner, node), owner, node))(),
    ]);
    // A read that ran under a replaced credential says nothing about the node's new one.
    if (epoch !== this.epoch || this.targets().get(node)?.issuance !== issuance) return;
    if (page.status === 'rejected') {
      // A failed read proves nothing about this owner's sessions.
      this.recordFailure(node, issuance, page.reason);
      return;
    }
    this.unread.delete(node);
    const before = this.hosts.get(node)?.stalls ?? [];
    // Judged when this host answered, not when the read was asked for.
    const { stalls, dueAt } = classifyWaits(page.value, Date.now());
    this.hosts.set(node, { issuance, stalls, dueAt });
    this.armDue(dueAt);
    if (JSON.stringify(stalls) !== JSON.stringify(before)) this.publish();
  }

  private publish(): void {
    publishPRAutomationResources();
    this.changed();
  }

  /** Log a failed read unless this host last failed the same way. */
  private recordFailure(node: string, issuance: string, reason: unknown): void {
    const offline = isNodeTransportUnavailableError(reason);
    const failure = `${offline ? 'offline' : 'refused'} ${issuance}`;
    if (this.unread.get(node) === failure) return;
    this.unread.set(node, failure);
    console.warn(
      offline
        ? `Native stalls on ${node} cannot be read while it is unreachable.`
        : `${node} refused the native stall read. If it runs an older release, update it and restart its native host.`,
      reason,
    );
  }
}
