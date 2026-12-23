// Turns what the gateway holds about its nodes (registry, metrics, doctor sections, parity probes)
// into the per-node facts of a fleet health snapshot. Pure.
import {
  type FleetHealthCheck,
  type FleetNodeCaptureHelper,
  type FleetNodeFacts,
  type FleetNodeLoad,
  type GatewayDoctorCheck,
  machineDiskStatus,
  type MachineHealth,
  nodeDeployCommand,
  type NodeInfo,
  type ProviderCliHealth,
} from '@farmslot/protocol';

import { nodeParityChecks, type NodeParityReport } from '../methods/gateway-doctor-parity.js';

const CAPTURE_HELPER = 'capture-helper';

export function healthCheck({ id, label, ok, warn, detail, hint }: GatewayDoctorCheck) {
  const check: FleetHealthCheck = {
    id,
    label,
    status: ok ? (warn ? 'warn' : 'ok') : 'fail',
    detail,
    ...(hint ? { hint } : {}),
  };
  return check;
}

export interface NodeParityState {
  captureHelper: FleetNodeCaptureHelper;
  /** Every parity check that compared this node, passing ones included. */
  checks: FleetHealthCheck[];
  error?: string;
}

/** Splits the doctor's fleet-wide parity checks into one state per probed node. */
export function parityByMachine(
  reports: readonly NodeParityReport[],
): Map<string, NodeParityState> {
  const compared = nodeParityChecks([...reports]).filter(({ id }) => !id.startsWith('probe:'));
  return new Map(
    reports.map(({ machine, facts, error }): [string, NodeParityState] => {
      if (!facts) return [machine, { captureHelper: { status: 'unknown' }, checks: [], error }];
      const own = compared.map((check): FleetHealthCheck => {
        const fix = check.fixes?.find((entry) => entry.machine === machine);
        if (fix) return healthCheck({ ...check, detail: fix.detail, hint: fix.hint });
        // Another node fails it, or no node has it: neither is a difference of this one.
        return { id: check.id, label: check.label, status: 'ok', detail: check.detail };
      });
      return [
        machine,
        {
          captureHelper: captureHelper(facts.captureHelper, own),
          checks: own.filter(({ id }) => id !== CAPTURE_HELPER),
        },
      ];
    }),
  );
}

/** Always a warning at most: Linux nodes never have it, and other nodes still run their work. */
function captureHelper(
  version: string | null,
  checks: readonly FleetHealthCheck[],
): FleetNodeCaptureHelper {
  if (!version) return { status: 'warn', detail: 'not found' };
  const own = checks.find(({ id }) => id === CAPTURE_HELPER);
  return own?.status === 'fail'
    ? { status: 'warn', version, detail: own.detail }
    : { status: 'ok', version };
}

/**
 * What the node service itself found out about its captures when it connected: `partial` streams
 * mean it cannot crop simulators. The parity probe only compares versions.
 */
function withStreamLimit(
  helper: FleetNodeCaptureHelper,
  health: MachineHealth | undefined,
): FleetNodeCaptureHelper {
  const limit = health?.capabilities?.find(
    ({ capability, status }) => capability === 'capture.stream' && status === 'partial',
  )?.reason;
  if (!limit) return helper;
  return { ...helper, status: 'warn', detail: [helper.detail, limit].filter(Boolean).join('; ') };
}

function providerCliCheck(entry: ProviderCliHealth): FleetHealthCheck {
  const verified = entry.ok && (entry.status === undefined || entry.status === 'verified');
  // A probe that timed out on a busy host says nothing about the CLI itself.
  const undecided = entry.status === 'probe-timeout' && !entry.confirmedMismatch;
  return {
    id: `cli:${entry.root}:${entry.packageName}`,
    label: entry.packageName,
    status: verified ? 'ok' : undecided ? 'warn' : 'fail',
    detail: entry.reason ?? `expected ${entry.expectedVersion}`,
  };
}

function cliChecks(health: MachineHealth | undefined): FleetHealthCheck[] {
  const worker = health?.workerCliHealth;
  return [
    ...(health?.providerCliHealth ?? []).map(providerCliCheck),
    ...(worker
      ? [
          {
            id: 'worker-cli',
            label: 'Worker CLI',
            status: worker.ok ? ('ok' as const) : ('fail' as const),
            detail: worker.reason ?? 'usable',
          },
        ]
      : []),
  ];
}

function nodeLoad(health: MachineHealth | undefined): FleetNodeLoad | undefined {
  const system = health?.online ? health.system : undefined;
  if (!system) return undefined;
  return {
    cpuPercent: system.cpuPercent,
    memoryPercent: system.memoryPercent,
    diskPercent: system.diskUsedPercent ?? system.diskPercent,
    ...(system.diskFreeBytes === undefined ? {} : { diskFreeBytes: system.diskFreeBytes }),
    ...(system.diskTotalBytes === undefined ? {} : { diskTotalBytes: system.diskTotalBytes }),
    headroom: health!.headroom,
    diskLevel: machineDiskStatus(health)?.level ?? 'ok',
    ...(system.tcp ? { tcpSeverity: system.tcp.severity } : {}),
    collectedAt: system.collectedAt,
  };
}

function nodeBuild(machine: string, node: NodeInfo | undefined): FleetNodeFacts['build'] {
  const behind = node?.freshness === 'behind' || node?.freshness === 'incompatible';
  return {
    buildSha: node?.buildSha,
    builtAt: node?.builtAt,
    protocolVersion: node?.protocolVersion,
    runtimeVersion: node?.runtimeVersion,
    freshness: node?.freshness,
    freshnessReason: node?.freshnessReason,
    behind,
    ...(behind ? { updateCommand: nodeDeployCommand(machine, node?.farmPaths?.home) } : {}),
  };
}

export interface NodeFactsInput {
  machine: string;
  node?: NodeInfo;
  health?: MachineHealth;
  draining: boolean;
  parity?: NodeParityState & { checkedAt: string };
}

export function nodeFacts({
  machine,
  node,
  health: reported,
  draining,
  parity,
}: NodeFactsInput): FleetNodeFacts {
  // Until its next sample, a reconnected node still has the headroom its disconnect was given and
  // the CLI results of the daemon it replaced.
  const sampledAt = reported?.system?.collectedAt;
  const current = !node || (sampledAt && Date.parse(sampledAt) >= Date.parse(node.connectedAt));
  const health = current ? reported : undefined;
  const load = nodeLoad(health);
  return {
    machine,
    online: node !== undefined || reported?.online === true,
    connected: node !== undefined,
    ...(node ? { connectedAt: node.connectedAt, uptimeSec: node.uptime } : {}),
    draining,
    build: nodeBuild(machine, node),
    ...(load ? { load } : {}),
    captureHelper: withStreamLimit(parity?.captureHelper ?? { status: 'unknown' }, reported),
    cli: cliChecks(health),
    parity: (parity?.checks ?? []).filter(({ status }) => status !== 'ok'),
    ...(parity ? { parityCheckedAt: parity.checkedAt } : {}),
    ...(parity?.error === undefined ? {} : { parityError: parity.error }),
  };
}
