import { randomUUID } from 'node:crypto';

import {
  FLEET_HEALTH_INCIDENT_LIMIT,
  type FleetHealthCheck,
  type FleetHealthCheckStatus,
  type FleetHealthIncident,
  type FleetHealthSeverity,
  type FleetNodeFacts,
} from '@farmslot/protocol';

const CHECK_SEVERITY: Record<FleetHealthCheckStatus, FleetHealthSeverity> = {
  ok: 'healthy',
  warn: 'warning',
  fail: 'degraded',
};

/** What happened to the fleet since this gateway started: a short list, newest first. */
export class FleetHealthIncidents {
  private entries: FleetHealthIncident[] = [];
  private readonly prefix = randomUUID().slice(0, 8);
  private sequence = 0;
  /** Machines that were connected once: their next connection is a reconnect. */
  private readonly seen = new Set<string>();
  /** The build pair last reported as drifted, per machine. */
  private readonly drifted = new Map<string, string>();
  private readonly statuses = new Map<string, FleetHealthCheckStatus>();

  constructor(private readonly now: () => number) {}

  list(): FleetHealthIncident[] {
    return [...this.entries];
  }

  connected(machine: string): void {
    if (this.seen.has(machine))
      this.add('node-reconnected', 'healthy', `${machine} reconnected`, machine);
    this.seen.add(machine);
  }

  disconnected(machine: string): void {
    this.seen.add(machine);
    this.add('node-disconnected', 'offline', `${machine} disconnected`, machine);
  }

  /** Reports a drifted build once per node and gateway build, however often the node reconnects. */
  build(
    machine: string,
    { behind, buildSha, freshness, freshnessReason }: FleetNodeFacts['build'],
  ) {
    // An offline node, or an order git has not settled yet, neither confirms nor clears a drift.
    if (freshness === undefined || freshness === 'unknown') return;
    if (!behind) {
      this.drifted.delete(machine);
      return;
    }
    const build = `${freshness}:${buildSha ?? freshnessReason}`;
    if (this.drifted.get(machine) === build) return;
    this.drifted.set(machine, build);
    this.add(
      'build-drift',
      freshness === 'incompatible' ? 'degraded' : 'warning',
      `${machine}: ${freshnessReason ?? 'build is behind the gateway'}`,
      machine,
    );
  }

  /** The first status of a check is its baseline; only a later change is an incident. */
  check(check: Pick<FleetHealthCheck, 'id' | 'label' | 'status'>, machine?: string): void {
    const key = JSON.stringify([machine ?? null, check.id]);
    const before = this.statuses.get(key);
    this.statuses.set(key, check.status);
    if (before === undefined || before === check.status) return;
    this.add(
      'check-transition',
      CHECK_SEVERITY[check.status],
      `${machine ?? 'Gateway'}: ${check.label} ${before} → ${check.status}`,
      machine,
    );
  }

  private add(
    kind: FleetHealthIncident['kind'],
    severity: FleetHealthSeverity,
    summary: string,
    machine?: string,
  ): void {
    this.sequence += 1;
    const incident: FleetHealthIncident = {
      id: `${this.prefix}-${this.sequence}`,
      at: new Date(this.now()).toISOString(),
      kind,
      severity,
      ...(machine === undefined ? {} : { machine }),
      summary,
    };
    this.entries = [incident, ...this.entries].slice(0, FLEET_HEALTH_INCIDENT_LIMIT);
  }
}
