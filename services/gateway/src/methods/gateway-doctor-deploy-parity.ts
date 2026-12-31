// Doctor-only node-parity checks about what is deployed: each node's build against the gateway's,
// and the recipe provider roots its pool env names.
import os from 'node:os';

import {
  type GatewayDoctorCheck,
  type MachineHealth,
  nodeDeployCommand,
  shortBuildSha,
} from '@farmslot/protocol';
import { farmInstanceForHome } from '@farmslot/protocol/node/farm-paths';

import { isLocal } from '../core/locality.js';
import { getMachineHealth } from '../fleet/node-health.js';
import { loadPoolConfigs } from '../fleet/state.js';
import {
  describeProviderRoot,
  providerRootBlocker,
  type ProviderRootProbe,
} from '../host-services/provider-roots.js';
import { nativeSessionManager } from '../runners/native/manager.js';

import type { NodeParityReport } from './gateway-doctor-parity.js';

function gatewayPort(url: string): string {
  const { port, protocol } = new URL(url);
  return port || (protocol === 'wss:' ? '443' : '80');
}

function ownDeployCommand(machine: string, home: string | undefined): string {
  const instance = farmInstanceForHome(home);
  return instance
    ? `bash scripts/deploy-node.sh ${machine} --instance ${instance}`
    : nodeDeployCommand(machine, home);
}

/** The deploy command for a node's own farm home, draining its runs first. */
export function nodeRedeployCommand(machine: string, home: string | undefined): string {
  return `${ownDeployCommand(machine, home)} --drain`;
}

/** Every connected node runs the gateway's build; a node behind, ahead or diverged fails. */
export function buildShaChecks(
  reports: readonly NodeParityReport[],
  gateway: { buildSha?: string },
): GatewayDoctorCheck[] {
  const id = 'build-sha';
  const label = 'Node build matches gateway';
  if (!gateway.buildSha)
    return [{ id, label, ok: true, warn: true, detail: 'the gateway reports no build SHA' }];
  const expected = shortBuildSha(gateway.buildSha);
  const off = reports.filter(({ build }) => build?.buildSha !== gateway.buildSha);
  if (!off.length)
    return [{ id, label, ok: true, detail: `${expected} on ${reports.length} node(s)` }];
  const fixes = off.map(({ machine, home, build }) => ({
    machine,
    detail: `${machine}: ${shortBuildSha(build?.buildSha) ?? 'no build SHA'}${build?.freshnessReason ? ` (${build.freshnessReason})` : ''}`,
    hint: nodeRedeployCommand(machine, home),
    manualReason: 'redeploying a node drains its runs',
  }));
  return [
    {
      id,
      label,
      ok: false,
      detail: `gateway ${expected}; ${fixes.map(({ detail }) => detail).join(', ')}`,
      hint: fixes.map(({ hint }) => hint).join('\n'),
      fixes,
    },
  ];
}

/** One passing check per node whose pool config has no slots: its slot setup is not compared. */
export function slotlessNodeChecks(reports: readonly NodeParityReport[]): GatewayDoctorCheck[] {
  return reports
    .filter(({ slotless }) => slotless)
    .map(({ machine }) => ({
      // The CLI reads the machine from the id. Not `probe:`, which means it could not be checked.
      id: `slotless:${machine}`,
      label: 'Node without slots',
      ok: true,
      detail: `${machine}: connected; no pool slots, so slot setup is not compared`,
    }));
}

/** One warning per node whose detached native/host.js outlived a deploy; it refreshes when idle. */
export function nativeHostSkewChecks(reports: readonly NodeParityReport[]): GatewayDoctorCheck[] {
  return reports
    .filter(({ build }) => build?.nativeHostSkew === true)
    .map(({ machine, build }) => ({
      // The CLI reads the machine from the id, as for `probe:<machine>`.
      id: `native-host-skew:${machine}`,
      label: 'Native host refresh pending',
      ok: true,
      warn: true,
      detail: `${machine}: native/host.js still runs runtime ${build?.nativeHostRuntimeVersion ?? 'of an older build'}`,
      hint: `let the native sessions on ${machine} go idle; the node's host then refreshes, and until then native eval trials it would run are refused`,
    }));
}

/**
 * The same for the host the gateway itself runs, which serves the slots on its machine: it goes
 * stale on its own, whatever the node service there reports.
 */
export async function gatewayNativeHostChecks(
  reports: readonly NodeParityReport[],
): Promise<GatewayDoctorCheck[]> {
  // Named as the node on this machine is, so `--machine` finds it; a pool can name it otherwise.
  const local = new Set(
    (await loadPoolConfigs())
      .filter((pool) => isLocal(pool.host, pool.machine))
      .map((pool) => pool.machine),
  );
  const machine =
    reports.find((report) => local.has(report.machine))?.machine ?? os.hostname().split('.')[0]!;
  // The CLI reads the machine from the id, as for `probe:<machine>`.
  const check = { id: `gateway-native-host:${machine}`, ok: true, warn: true };
  let host: ReturnType<typeof nativeSessionManager.metadata>;
  try {
    host = nativeSessionManager.metadata();
  } catch (error) {
    // Its files cannot be read while it starts or stops; the rest of the report still stands.
    if (!(error instanceof Error && 'code' in error && error.code === 'NATIVE_SOURCE_UNAVAILABLE'))
      throw error;
    return [
      {
        ...check,
        label: 'Gateway native host',
        detail: `${machine}: the gateway's native/host.js could not be checked: ${error.message}`,
        hint: 'run the doctor again; if this persists, check host.log in the native sessions directory',
      },
    ];
  }
  if (!host.hostUpdatePending) return [];
  return [
    {
      ...check,
      label: 'Gateway native host refresh pending',
      detail: `${machine}: the gateway's native/host.js still runs runtime ${host.hostRuntimeVersion ?? 'of an older build'}`,
      hint: `let the gateway's native sessions on ${machine} go idle; its host then refreshes, and until then native eval trials on slots local to the gateway are refused`,
    },
  ];
}

/**
 * Whether slot workers can reach the gateway with the node's `farmslot` CLI and stored login, as the
 * last deploy verified it from a worker shell. A node that published no result only warns.
 */
export function workerCliChecks(reports: readonly NodeParityReport[]): GatewayDoctorCheck[] {
  return reports.map(({ machine, home, gatewayUrl }) => {
    const health = getMachineHealth(machine)?.workerCliHealth;
    // The CLI reads the machine from the id, as for `probe:<machine>`.
    const check = { id: `worker-cli:${machine}`, label: 'Worker CLI gateway login' };
    if (health?.ok)
      return { ...check, ok: true, detail: `${machine}: verified ${health.checkedAt}` };
    // --cli-only never restarts the node service, so it is safe with live runs; a failure prints
    // the login command. The deploy refuses a port that is not the target instance's default.
    const port = gatewayUrl && gatewayPort(gatewayUrl);
    const hint = `${port ? `GATEWAY_PORT=${port} ` : ''}${ownDeployCommand(machine, home)} --cli-only`;
    if (!health)
      return {
        ...check,
        ok: true,
        warn: true,
        detail: `${machine}: no verified result reported`,
        hint,
      };
    const detail = `${machine}: ${health.reason ?? 'verification failed'} (checked ${health.checkedAt})`;
    const manualReason = 'a worker login needs a credential from a gateway admin';
    return { ...check, ok: false, detail, hint, fixes: [{ machine, detail, hint, manualReason }] };
  });
}

/**
 * What the node service itself found out about its captures when it connected: `partial` streams
 * mean it cannot crop simulators, such as without the macOS Accessibility grant.
 */
export function captureStreamLimit(health: MachineHealth | undefined): string | undefined {
  return health?.capabilities?.find(
    ({ capability, status }) => capability === 'capture.stream' && status === 'partial',
  )?.reason;
}

/** One warning per node whose streams are limited; recording and its other work still run. */
export function captureStreamChecks(reports: readonly NodeParityReport[]): GatewayDoctorCheck[] {
  return reports.flatMap(({ machine }) => {
    const limit = captureStreamLimit(getMachineHealth(machine));
    if (!limit) return [];
    // The CLI reads the machine from the id, as for `probe:<machine>`.
    const id = `capture-stream:${machine}`;
    const detail = `${machine}: ${limit}`;
    return [{ id, label: 'Simulator input', ok: true, warn: true, detail }];
  });
}

/** Whether a Mac whose pool allows computer use can take a lease (ADR-090). */
export function computerUseChecks(reports: readonly NodeParityReport[]): GatewayDoctorCheck[] {
  return reports.flatMap(({ machine }) => {
    const health = getMachineHealth(machine)?.computerUse;
    if (!health || health.policy === 'off') return [];
    const detail = health.blockers.length
      ? health.blockers.join(' ')
      : `cua-driver ${health.version}, ${health.policy}`;
    return [
      {
        // The CLI reads the machine from the id, as for `probe:<machine>`.
        id: `computer-use:${machine}`,
        label: 'Computer use',
        ok: true,
        ...(health.status === 'ready' ? {} : { warn: true }),
        detail: `${machine}: ${health.status}: ${detail}`,
      },
    ];
  });
}

/** Why this node's provider is not an installed, versioned package, or undefined when it is. */
function providerPinProblem(machine: string, probed: ProviderRootProbe): string | undefined {
  const { request, fact } = probed;
  const blocker = providerRootBlocker(probed, machine);
  if (blocker) return blocker;
  if (fact.sourceCheckout)
    return `${machine}: ${request.env}=${fact.root} is a source checkout (${describeProviderRoot(fact)}), not an installed versioned ${request.packages[0]}`;
  if (fact.binMismatch)
    return `${machine}: the provider binary ${request.bin} is ${fact.binMismatch}, not the one of ${request.env}=${fact.root}`;
  return undefined;
}

/** One failed check with a manual repair per node: a provider root is pool config. */
function providerFailure(
  check: Pick<GatewayDoctorCheck, 'id' | 'label' | 'detail'>,
  problems: { machine: string; detail: string; hint: string }[],
): GatewayDoctorCheck {
  return {
    ...check,
    ok: false,
    hint: [...new Set(problems.map(({ hint }) => hint))].join('\n'),
    fixes: problems.map((problem) => ({
      ...problem,
      manualReason: 'changing a provider root is a pool config change',
    })),
  };
}

/** Nodes whose provider roots could not be read at all: that hides no other fact about them. */
function providerErrorChecks(reports: readonly NodeParityReport[]): GatewayDoctorCheck[] {
  return reports.flatMap(({ machine, providerError }) => {
    if (providerError === undefined) return [];
    const detail = `${machine}: ${providerError}`;
    const hint = `correct the project or provider configuration of ${machine}, then run the doctor again`;
    return [
      providerFailure(
        { id: `provider-probe:${machine}`, label: `${machine} provider roots`, detail },
        [{ machine, detail, hint }],
      ),
    ];
  });
}

/**
 * Per provider root variable: the module loads on every node from an installed (versioned)
 * package, and every node loads the same `name@version`. A source checkout, a root the module does
 * not load from, a binary of another copy, or a version drift fails.
 */
export function providerRootChecks(reports: readonly NodeParityReport[]): GatewayDoctorCheck[] {
  const rows = reports.flatMap(({ machine, providers }) =>
    (providers ?? []).map((probed) => ({ machine, probed })),
  );
  const envs = [...new Set(rows.map(({ probed }) => probed.request.env))].sort();
  const checks = envs.flatMap((env) => {
    const problems = new Map<string, { machine: string; detail: string; hint: string }>();
    const healthy = new Set<string>();
    const versions = new Map<string, Set<string>>();
    for (const { machine, probed } of rows.filter((row) => row.probed.request.env === env)) {
      const { request, fact } = probed;
      const version = describeProviderRoot(fact);
      const detail = providerPinProblem(machine, probed);
      if (detail)
        problems.set(detail, {
          machine,
          detail,
          hint: `point ${env} in pool/${machine}.json at an installed versioned provider root`,
        });
      else
        healthy.add(
          `${machine}: ${version} at ${fact.root}${request.bin ? `, binary ${request.bin}` : ''}`,
        );
      if (fact.resolved) versions.set(version, (versions.get(version) ?? new Set()).add(machine));
    }
    const pin = {
      id: `provider-root:${env}`,
      label: `${env} provider root`,
      detail: [...problems.keys(), ...healthy].join(' | '),
    };
    const parity = { id: `provider-version:${env}`, label: `${env} provider version` };
    const listed = [...versions].map(
      ([version, machines]) => `${version} on ${[...machines].join(', ')}`,
    );
    return [
      problems.size ? providerFailure(pin, [...problems.values()]) : { ...pin, ok: true },
      versions.size > 1
        ? providerFailure(
            { ...parity, detail: `nodes differ: ${listed.join('; ')}` },
            [...versions].flatMap(([version, machines]) =>
              [...machines].map((machine) => ({
                machine,
                detail: `${machine}: ${version}`,
                hint: `pin ${env} to one version in every pool/<machine>.json`,
              })),
            ),
          )
        : { ...parity, ok: true, detail: listed[0] ?? 'no node resolves it' },
    ];
  });
  return [...providerErrorChecks(reports), ...checks];
}
