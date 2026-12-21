// The gateway's background view of fleet health: two tiers of checks on their own cadence, one
// cached snapshot, and an event when it changes in a way an operator would notice.
import { randomUUID } from 'node:crypto';

import {
  type DrainState,
  type FleetHealthCheck,
  type FleetHealthGateway,
  type FleetHealthRefreshParams,
  type FleetHealthSnapshot,
  type FleetHealthTier,
  type FleetNodeHealth,
  type FleetNodeLoad,
  type GatewayDoctorSection,
  type MachineHealth,
  nodeHealthReasons,
  type NodeInfo,
  worstFleetHealthSeverity,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import type { NodeParityReport } from '../methods/gateway-doctor-parity.js';

import {
  healthCheck,
  nodeFacts,
  type NodeParityState,
  parityByMachine,
} from './fleet-health-facts.js';
import { FleetHealthIncidents } from './fleet-health-incidents.js';
import { SerialRuns } from './serial-runs.js';

export type MonitoredSection = 'gateway' | 'capture' | 'workspace';

export interface FleetHealthMonitorDeps {
  build: Pick<FleetHealthGateway, 'protocolVersion' | 'buildSha' | 'builtAt'>;
  version(): Promise<string>;
  uptimeSec(): number;
  drain(): DrainState;
  isDraining(machine: string): boolean;
  /** Connected nodes, straight from the registry. */
  nodes(): NodeInfo[];
  /** Pool machines and the last health each machine reported. */
  fleet(): Promise<{ configured: string[]; machines: MachineHealth[] }>;
  section(id: MonitoredSection): Promise<GatewayDoctorSection>;
  probeParity(machines?: readonly string[]): Promise<NodeParityReport[]>;
  publish(snapshot: FleetHealthSnapshot): void;
  /** The gateway is stopping: closing its nodes is not an incident. */
  isStopping(): boolean;
  now?(): number;
}

export const FLEET_HEALTH_TIMING = {
  firstFastMs: 1_000,
  fastMs: 60_000,
  /** Leaves the nodes time to reconnect after a gateway restart. */
  firstParityMs: 20_000,
  parityMs: 5 * 60_000,
  fastTimeoutMs: 15_000,
  /** Above the 30 s limit of one node's parity probe, below the client's refresh timeout. */
  parityTimeoutMs: 60_000,
} as const;

/** A parity result belongs to one connection: after a restart it describes the earlier daemon. */
interface ProbedNode {
  report: NodeParityReport;
  checkedAt: string;
  connectedAt: string;
}

/** A load change smaller than this is not worth an event. */
const LOAD_STEP_PERCENT = 10;
const SECTION_ORDER: readonly MonitoredSection[] = ['gateway', 'capture', 'workspace'];

export class FleetHealthMonitor {
  private readonly epoch = randomUUID();
  private revision = 0;
  private readonly now: () => number;
  private readonly incidents: FleetHealthIncidents;
  private readonly fast = new SerialRuns(() => this.runFast());
  private readonly parity = new SerialRuns((machines) => this.runParity(machines));
  /**
   * capture-helper's doctor holds the host's only capture slot while it runs, so on a timer it
   * could refuse someone's recording. It runs when an operator asks for a full recheck.
   */
  private readonly capture = new SerialRuns(async () => {
    await this.evaluateSection('capture', FLEET_HEALTH_TIMING.parityTimeoutMs);
    this.captureAt = this.now();
    this.settle();
  });
  private captureAt = 0;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;

  private version = 'unknown';
  private configured: string[] = [];
  private machines = new Map<string, MachineHealth>();
  private readonly sections = new Map<MonitoredSection, FleetHealthCheck[]>();
  private readonly probed = new Map<string, ProbedNode>();
  /** The node connections the latest parity run started with. */
  private probing: ReadonlyMap<string, string> | undefined;
  private parityCache: { key: string; states: Map<string, NodeParityState> } | undefined;
  private readonly checkedAt: FleetHealthSnapshot['checkedAt'] = { fast: null, parity: null };
  private readonly errors = new Map<string, string>();
  /** Evaluators that have not settled, including ones whose time ran out. */
  private readonly pending = new Set<string>();
  private published: { signature: string; load: Map<string, FleetNodeLoad> } | undefined;

  constructor(private readonly deps: FleetHealthMonitorDeps) {
    this.now = deps.now ?? Date.now;
    this.incidents = new FleetHealthIncidents(this.now);
  }

  start(): void {
    this.schedule(
      () => this.fast.tick(),
      FLEET_HEALTH_TIMING.firstFastMs,
      FLEET_HEALTH_TIMING.fastMs,
    );
    this.schedule(
      () => this.parity.tick(),
      FLEET_HEALTH_TIMING.firstParityMs,
      FLEET_HEALTH_TIMING.parityMs,
    );
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  /** The cached results; only uptimes and the time are read now. */
  snapshot(): FleetHealthSnapshot {
    const connected = new Map(this.deps.nodes().map((node) => [node.machine, node]));
    const nodes = this.nodes(connected);
    return {
      epoch: this.epoch,
      revision: this.revision,
      generatedAt: this.time(),
      checkedAt: { ...this.checkedAt },
      errors: [...this.errors].map(([name, error]) => `${name}: ${error}`),
      gateway: this.gateway(connected.size, nodes.length),
      nodes,
      incidents: this.incidents.list(),
    };
  }

  nodeConnected(machine: string): void {
    if (this.stopping()) return;
    this.incidents.connected(machine);
    void this.fast.request(undefined, true);
  }

  nodeDisconnected(machine: string): void {
    if (this.stopping()) return;
    this.incidents.disconnected(machine);
    void this.fast.request(undefined, true);
  }

  async refresh({ tier = 'fast', machine }: FleetHealthRefreshParams = {}) {
    if (tier !== 'fast' && tier !== 'parity')
      throw new GatewayMethodError('INVALID_PARAMS', 'tier must be fast or parity');
    if (machine !== undefined && !this.snapshot().nodes.some((node) => node.machine === machine))
      throw new GatewayMethodError('INVALID_PARAMS', 'machine is not a known fleet node');
    // A run that started before a node reconnected probed the daemon it replaced.
    const connections = this.connections();
    const reconnected = (machine === undefined ? [...connections.keys()] : [machine]).some(
      (name) => this.probing?.get(name) !== connections.get(name),
    );
    await Promise.all([
      this.fast.request(),
      ...(tier === 'parity' ? [this.parity.request(machine, reconnected)] : []),
      ...(tier === 'parity' && machine === undefined ? [this.capture.request()] : []),
    ]);
    this.commit(true);
    return this.snapshot();
  }

  private stopping(): boolean {
    return this.disposed || this.deps.isStopping();
  }

  private time(): string {
    return new Date(this.now()).toISOString();
  }

  /** "In use by another capture" says little after a while, and nothing scheduled rechecks it. */
  private forgetBusyCapture(): void {
    const busy = this.sections.get('capture')?.some(({ status }) => status === 'warn');
    if (busy && this.now() - this.captureAt >= FLEET_HEALTH_TIMING.parityMs)
      this.sections.delete('capture');
  }

  private schedule(tick: () => void, firstMs: number, everyMs: number): void {
    const first = setTimeout(() => {
      this.timers.delete(first);
      tick();
      const repeat = setInterval(tick, everyMs);
      repeat.unref();
      this.timers.add(repeat);
    }, firstMs);
    first.unref();
    this.timers.add(first);
  }

  private async runFast(): Promise<void> {
    const { fastTimeoutMs } = FLEET_HEALTH_TIMING;
    this.forgetBusyCapture();
    await Promise.all([
      this.evaluate('fleet', fastTimeoutMs, this.deps.fleet, ({ configured, machines }) => {
        this.configured = configured;
        this.machines = new Map(machines.map((health) => [health.machine, { ...health }]));
      }),
      this.evaluate('version', fastTimeoutMs, this.deps.version, (version) => {
        this.version = version;
      }),
      this.evaluateSection('gateway', fastTimeoutMs),
    ]);
    this.settle('fast');
  }

  /** A run for some machines probes those nodes only; the gateway host's own section waits. */
  private async runParity(machines?: readonly string[]): Promise<void> {
    const { parityTimeoutMs } = FLEET_HEALTH_TIMING;
    const probedConnections = this.connections();
    this.probing = probedConnections;
    await Promise.all([
      this.evaluate(
        'node-parity',
        parityTimeoutMs,
        () => this.deps.probeParity(machines),
        (reports) => {
          if (machines === undefined) this.probed.clear();
          this.parityCache = undefined;
          const checkedAt = this.time();
          for (const report of reports) {
            const connectedAt = probedConnections.get(report.machine);
            if (connectedAt) this.probed.set(report.machine, { report, checkedAt, connectedAt });
          }
        },
      ),
      ...(machines === undefined ? [this.evaluateSection('workspace', parityTimeoutMs)] : []),
    ]);
    // One node's probe is not a completed tier: that node carries its own check time.
    this.settle(machines === undefined ? 'parity' : undefined);
  }

  private evaluateSection(id: MonitoredSection, timeoutMs: number): Promise<void> {
    return this.evaluate(
      id,
      timeoutMs,
      () => this.deps.section(id),
      ({ checks }) => {
        this.sections.set(id, checks.map(healthCheck));
      },
    );
  }

  /**
   * Runs one evaluator within its time and never throws: a failure is reported in the snapshot
   * next to what that evaluator last said. One that outlived its time is not started again until
   * it settles, so a hung command cannot pile up.
   */
  private async evaluate<T>(
    name: string,
    timeoutMs: number,
    read: () => Promise<T>,
    apply: (value: T) => void,
  ): Promise<void> {
    if (this.stopping()) return;
    if (this.pending.has(name)) {
      this.errors.set(name, 'the previous check is still running');
      return;
    }
    this.pending.add(name);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`no answer within ${timeoutMs / 1000}s`));
      }, timeoutMs);
      timer.unref();
      this.timers.add(timer);
    });
    try {
      const value = await Promise.race([
        (async () => read())().finally(() => this.pending.delete(name)),
        timeout,
      ]);
      if (this.stopping()) return;
      apply(value);
      this.errors.delete(name);
    } catch (error) {
      this.errors.set(name, error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
      if (timer) this.timers.delete(timer);
    }
  }

  private settle(tier?: FleetHealthTier): void {
    if (this.stopping()) return;
    if (tier) this.checkedAt[tier] = this.time();
    this.recordIncidents();
    this.commit(false);
  }

  private recordIncidents(): void {
    for (const id of SECTION_ORDER)
      for (const check of this.sections.get(id) ?? [])
        // Node connections have their own incidents.
        if (check.id !== 'nodes') this.incidents.check(check);
    const parity = this.parityStates();
    for (const node of this.snapshot().nodes) {
      const { machine } = node;
      this.incidents.build(machine, node.build);
      for (const check of node.cli) this.incidents.check(check, machine);
      const state = parity.get(machine);
      if (!state) continue;
      const probe = state.error === undefined ? 'ok' : 'fail';
      this.incidents.check({ id: 'probe', label: 'Parity probe', status: probe }, machine);
      for (const check of state.checks) this.incidents.check(check, machine);
      const { status } = state.captureHelper;
      if (status !== 'unknown')
        this.incidents.check({ id: 'capture-helper', label: 'capture-helper', status }, machine);
    }
  }

  /** Advances the snapshot and publishes it when it changed, or always when `force`. */
  private commit(force: boolean): void {
    if (this.stopping()) return;
    this.revision += 1;
    const snapshot = this.snapshot();
    const signature = changeSignature(snapshot);
    const load = new Map(
      snapshot.nodes.flatMap((node) => (node.load ? [[node.machine, node.load] as const] : [])),
    );
    if (!force && this.published?.signature === signature && !loadMoved(this.published.load, load))
      return;
    this.published = { signature, load };
    this.deps.publish(snapshot);
  }

  private gateway(connectedNodes: number, totalNodes: number): FleetHealthGateway {
    const drain = this.deps.drain();
    const checks = SECTION_ORDER.flatMap((id) => this.sections.get(id) ?? []);
    return {
      severity: worstFleetHealthSeverity([
        // An unfinished check leaves the health unknown, which must not read as healthy.
        drain.draining || this.errors.size > 0 ? 'warning' : 'healthy',
        ...checks.map(({ status }) =>
          status === 'fail' ? 'degraded' : status === 'warn' ? 'warning' : 'healthy',
        ),
      ]),
      version: this.version,
      ...this.deps.build,
      uptimeSec: this.deps.uptimeSec(),
      drain,
      connectedNodes,
      totalNodes,
      checks,
    };
  }

  private connections(): Map<string, string> {
    return new Map(this.deps.nodes().map(({ machine, connectedAt }) => [machine, connectedAt]));
  }

  /** Parity compares the nodes that are connected now, each by the latest probe of its connection. */
  private parityStates(): Map<string, NodeParityState> {
    const connections = this.connections();
    const current = [...this.probed.values()].filter(
      ({ report, connectedAt }) => connections.get(report.machine) === connectedAt,
    );
    const key = JSON.stringify(current.map(({ report }) => report.machine));
    if (this.parityCache?.key !== key) {
      const reports = current
        .map(({ report }) => report)
        .sort((a, b) => a.machine.localeCompare(b.machine));
      this.parityCache = { key, states: parityByMachine(reports) };
    }
    return this.parityCache.states;
  }

  private nodes(connected: ReadonlyMap<string, NodeInfo>): FleetNodeHealth[] {
    const parity = this.parityStates();
    const machines = new Set([...this.configured, ...connected.keys(), ...this.machines.keys()]);
    return [...machines]
      .sort((a, b) => a.localeCompare(b))
      .map((machine) => {
        const state = parity.get(machine);
        const checkedAt = this.probed.get(machine)?.checkedAt;
        const facts = nodeFacts({
          machine,
          node: connected.get(machine),
          health: this.machines.get(machine),
          draining: this.deps.isDraining(machine),
          ...(state && checkedAt ? { parity: { ...state, checkedAt } } : {}),
        });
        const reasons = nodeHealthReasons(facts);
        const severity = worstFleetHealthSeverity(reasons.map((reason) => reason.severity));
        return { ...facts, severity, reasons };
      });
  }
}

const statuses = (checks: readonly FleetHealthCheck[]) =>
  checks.map(({ id, status }) => [id, status]);

/** Everything an operator acts on; times, load figures and check wording are left out. */
function changeSignature({ checkedAt, errors, gateway, nodes, incidents }: FleetHealthSnapshot) {
  return JSON.stringify([
    checkedAt.fast !== null,
    checkedAt.parity !== null,
    errors,
    [
      gateway.severity,
      gateway.version,
      gateway.drain,
      gateway.totalNodes,
      statuses(gateway.checks),
    ],
    nodes.map((node) => [
      node.machine,
      node.severity,
      node.connectedAt,
      node.online,
      node.draining,
      node.build,
      node.load && [node.load.headroom, node.load.diskLevel, node.load.tcpSeverity],
      node.captureHelper,
      node.parityError,
      statuses(node.cli),
      statuses(node.parity),
    ]),
    incidents[0]?.id,
  ]);
}

function loadMoved(
  before: ReadonlyMap<string, FleetNodeLoad>,
  after: ReadonlyMap<string, FleetNodeLoad>,
): boolean {
  return [...after].some(([machine, next]) => {
    const held = before.get(machine);
    return (
      !held ||
      (['cpuPercent', 'memoryPercent', 'diskPercent'] as const).some(
        (key) => Math.abs(next[key] - held[key]) >= LOAD_STEP_PERCENT,
      )
    );
  });
}
