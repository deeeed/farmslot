// slo-tripwires.ts — live limits on RPC payloads, RPC latency, queue pressure and falling disk
// space. The fleet monitor calls this each poll. It reads the counters the gateway already
// keeps, starts no process, and holds a bounded window of samples.
import {
  DISK_GB,
  formatDiskBytes,
  type MachineHealth,
  type NodeDiskVolume,
} from '@farmslot/protocol';
import {
  HISTOGRAM_METRICS,
  type PerformanceHistogram,
  type PerformanceRecorder,
  type PerformanceSnapshot,
} from '@farmslot/protocol/performance';

const MINUTE_MS = 60_000;

/** Payload and latency limits must be histogram bounds: only those count exactly. */
export const TRIPWIRE_LIMITS = {
  /** How far back one evaluation looks. A breach clears once the window no longer holds it. */
  rpcWindowMs: 5 * MINUTE_MS,
  payloadBytes: 8 * 1024 * 1024,
  payloadResponses: 3,
  latencySeconds: 5,
  latencyCalls: 10,
  /** Share of a method's calls over `latencySeconds`. */
  latencyShare: 0.25,
  loopLagSeconds: 0.5,
  loopSamples: 30,
  /** Share of the one-second event-loop samples over `loopLagSeconds`. */
  loopShare: 0.2,
  /** Requests waiting for a node to reconnect, averaged over the window. */
  nodeWaiters: 4,
  diskWindowMs: 15 * MINUTE_MS,
  /** Smaller drops are ordinary churn; a small volume uses `diskDropRatio` of its size. */
  diskDropBytes: 5 * DISK_GB,
  diskDropRatio: 0.05,
  /** Alert when the window's rate would use up the rest of the volume this soon. */
  diskFullWithinMs: 60 * MINUTE_MS,
  /** A tripwire that cleared stays quiet this long after its last alert. */
  repeatAfterMs: 60 * MINUTE_MS,
} as const;

export type TripwireType = 'rpc.payload' | 'rpc.latency' | 'rpc.queue' | 'node.disk-trend';
export type ReportTripwire = (type: TripwireType, summary: string) => void;

interface Tally {
  total: number;
  over: number;
}

interface RpcSample {
  at: number;
  payload: Map<string, Tally>;
  latency: Map<string, Tally>;
  loop: Tally;
  nodeWaitSeconds: number;
}

/** Observations above `bound`, read from the cumulative bucket that ends there. */
function tally(histogram: PerformanceHistogram, bound: number): Tally {
  const index = HISTOGRAM_METRICS[histogram.name].findIndex((value) => value === bound);
  return { total: histogram.count, over: histogram.count - (histogram.buckets[index] ?? 0) };
}

function rpcSample(snapshot: PerformanceSnapshot, at: number): RpcSample {
  const sample: RpcSample = {
    at,
    payload: new Map(),
    latency: new Map(),
    loop: { total: 0, over: 0 },
    nodeWaitSeconds: 0,
  };
  for (const row of snapshot.histograms) {
    const { method, side, action_class: actionClass } = row.labels;
    // Clients report their own measurements of the same calls.
    if (side !== 'gateway') continue;
    if (row.name === 'farmslot_rpc_response_bytes' && method)
      sample.payload.set(method, tally(row, TRIPWIRE_LIMITS.payloadBytes));
    // Commands such as a slot release take minutes by design; reads do not.
    else if (
      row.name === 'farmslot_rpc_duration_seconds' &&
      method &&
      actionClass === 'interactive-read'
    )
      sample.latency.set(method, tally(row, TRIPWIRE_LIMITS.latencySeconds));
    // The series without a method is the sampler's own, one reading a second.
    else if (row.name === 'farmslot_event_loop_lag_seconds' && !method)
      sample.loop = tally(row, TRIPWIRE_LIMITS.loopLagSeconds);
  }
  for (const row of snapshot.counters)
    if (row.name === 'farmslot_node_wait_seconds_total' && row.labels.side === 'gateway')
      sample.nodeWaitSeconds += row.value;
  return sample;
}

const since = (now: Tally, before: Tally | undefined): Tally => ({
  total: now.total - (before?.total ?? 0),
  over: now.over - (before?.over ?? 0),
});

const percent = ({ total, over }: Tally) => Math.round((over / total) * 100);

interface DiskSample {
  at: number;
  freeBytes: number;
}

export class SloTripwires {
  private rpc: { startedAtMs: number; samples: RpcSample[] } | undefined;
  private readonly disks = new Map<string, DiskSample[]>();
  /** Tripped now, by tripwire key. */
  private readonly tripped = new Set<string>();
  private readonly alertedAt = new Map<string, number>();

  constructor(
    private readonly metrics: Pick<PerformanceRecorder, 'snapshot'>,
    private readonly report: ReportTripwire,
  ) {}

  checkRpc(now = Date.now()): void {
    const snapshot = this.metrics.snapshot();
    // A reset recorder counts from zero again, so earlier samples no longer compare.
    if (this.rpc?.startedAtMs !== snapshot.startedAtMs)
      this.rpc = { startedAtMs: snapshot.startedAtMs, samples: [] };
    const { samples } = this.rpc;
    const current = rpcSample(snapshot, now);
    samples.push(current);
    // Keep one sample at or beyond the window's edge as the baseline.
    while (samples.length > 2 && samples[1].at <= now - TRIPWIRE_LIMITS.rpcWindowMs)
      samples.shift();
    const base = samples[0];
    if (base === current) return;

    const payload = new Map<string, string>();
    for (const [method, counts] of current.payload) {
      const { over } = since(counts, base.payload.get(method));
      if (over >= TRIPWIRE_LIMITS.payloadResponses) payload.set(method, `${method} ${over} times`);
    }
    this.settle('rpc.payload', payload, now, (list) => {
      const limit = `${TRIPWIRE_LIMITS.payloadBytes / 1024 / 1024} MiB`;
      return `RPC responses over ${limit} in the last 5 minutes: ${list}`;
    });

    const latency = new Map<string, string>();
    for (const [method, counts] of current.latency) {
      const calls = since(counts, base.latency.get(method));
      if (
        calls.total >= TRIPWIRE_LIMITS.latencyCalls &&
        calls.over >= calls.total * TRIPWIRE_LIMITS.latencyShare
      )
        latency.set(method, `${method} ${percent(calls)}% of ${calls.total} calls`);
    }
    this.settle(
      'rpc.latency',
      latency,
      now,
      (list) =>
        `RPC reads slower than ${TRIPWIRE_LIMITS.latencySeconds}s in the last 5 minutes: ${list}`,
    );

    const queue = new Map<string, string>();
    const loop = since(current.loop, base.loop);
    if (
      loop.total >= TRIPWIRE_LIMITS.loopSamples &&
      loop.over >= loop.total * TRIPWIRE_LIMITS.loopShare
    )
      queue.set(
        'event-loop',
        `the event loop stalled over ${TRIPWIRE_LIMITS.loopLagSeconds}s in ${percent(loop)}% of seconds`,
      );
    // Spread over a whole window at least, and longer when polls came late.
    const spanMs = Math.max(TRIPWIRE_LIMITS.rpcWindowMs, now - base.at);
    const waiters = (current.nodeWaitSeconds - base.nodeWaitSeconds) / (spanMs / 1000);
    if (waiters >= TRIPWIRE_LIMITS.nodeWaiters)
      queue.set(
        'node-wait',
        `on average ${waiters.toFixed(1)} requests waited for a node to reconnect`,
      );
    this.settle(
      'rpc.queue',
      queue,
      now,
      (list) => `Gateway under queue pressure in the last 5 minutes: ${list}`,
    );
  }

  checkDisks(machines: readonly MachineHealth[] = [], now = Date.now()): void {
    const falling = new Map<string, string>();
    for (const { machine, online, system } of machines) {
      if (!online) continue;
      for (const volume of system?.diskVolumes ?? []) {
        const text = this.diskDrop(`${machine}:${volume.path}`, volume, now);
        if (text) falling.set(`${machine}:${volume.path}`, `${machine} ${volume.path} ${text}`);
      }
    }
    // A machine that went offline or left the pool keeps no samples past the window.
    for (const [key, samples] of this.disks)
      if (samples[samples.length - 1].at < now - TRIPWIRE_LIMITS.diskWindowMs)
        this.disks.delete(key);
    this.settle('node.disk-trend', falling, now, (list) => `Disk space is falling fast: ${list}`);
  }

  private diskDrop(key: string, volume: NodeDiskVolume, now: number): string | undefined {
    const { freeBytes, totalBytes } = volume;
    const samples = (this.disks.get(key) ?? []).filter(
      ({ at }) => at >= now - TRIPWIRE_LIMITS.diskWindowMs,
    );
    samples.push({ at: now, freeBytes });
    this.disks.set(key, samples);
    const dropped = Math.max(...samples.map((sample) => sample.freeBytes)) - freeBytes;
    const floor = Math.min(
      TRIPWIRE_LIMITS.diskDropBytes,
      totalBytes * TRIPWIRE_LIMITS.diskDropRatio,
    );
    // The rate always spreads over the whole window, so one short burst is not extrapolated.
    const fullInMs = (freeBytes / dropped) * TRIPWIRE_LIMITS.diskWindowMs;
    if (dropped < floor || fullInMs > TRIPWIRE_LIMITS.diskFullWithinMs) return undefined;
    return `lost ${formatDiskBytes(dropped)} in 15 minutes, ${formatDiskBytes(freeBytes)} left`;
  }

  /** One alert per type and poll, naming only what tripped since the last one. */
  private settle(
    type: TripwireType,
    breaches: ReadonlyMap<string, string>,
    now: number,
    summary: (list: string) => string,
  ): void {
    for (const [key, at] of this.alertedAt)
      if (now - at >= TRIPWIRE_LIMITS.repeatAfterMs) this.alertedAt.delete(key);
    const fresh: string[] = [];
    for (const [subject, text] of breaches) {
      const key = `${type}:${subject}`;
      if (this.tripped.has(key)) continue;
      // Still inside the quiet hour: not tripped yet, so a breach that lasts alerts after it.
      if (this.alertedAt.has(key)) continue;
      this.tripped.add(key);
      this.alertedAt.set(key, now);
      fresh.push(text);
    }
    for (const key of this.tripped) {
      if (!key.startsWith(`${type}:`) || breaches.has(key.slice(type.length + 1))) continue;
      this.tripped.delete(key);
      console.log(`[tripwire] cleared ${key}`);
    }
    if (fresh.length) this.report(type, summary(fresh.join(', ')));
  }
}
