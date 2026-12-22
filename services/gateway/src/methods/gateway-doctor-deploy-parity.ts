// Doctor-only node-parity checks about what is deployed: each node's build against the gateway's,
// and the recipe provider roots its pool env names.
import path from 'node:path';

import { type GatewayDoctorCheck, nodeDeployCommand, shortBuildSha } from '@farmslot/protocol';

import {
  describeProviderRoot,
  providerRootBlocker,
  type ProviderRootProbe,
} from '../host-services/provider-roots.js';

import type { NodeParityReport } from './gateway-doctor-parity.js';

const INSTANCES: Record<string, 'dev' | 'prod'> = { '.farmslot': 'prod', '.farmslot-dev': 'dev' };

/** The deploy command for a node's own farm home, draining its runs first. */
export function nodeRedeployCommand(machine: string, home: string | undefined): string {
  const instance = home ? INSTANCES[path.basename(home)] : undefined;
  if (instance) return `bash scripts/deploy-node.sh ${machine} --instance ${instance} --drain`;
  return `${nodeDeployCommand(machine, home)} --drain`;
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

const PACKAGE_ROOT = /_PACKAGE_ROOT$/;

interface ProviderRow {
  machine: string;
  probed: ProviderRootProbe;
  /** The binary the pool names beside the root: `<X>_BIN` for `<X>_PACKAGE_ROOT`. */
  bin?: { env: string; file: string };
}

/** Why this node's provider is not an installed, versioned package, or undefined when it is. */
function providerPinProblem({ machine, probed, bin }: ProviderRow): string | undefined {
  const { request, fact } = probed;
  const blocker = providerRootBlocker(probed, machine);
  if (blocker) return blocker;
  if (fact.sourceCheckout)
    return `${machine}: ${request.env}=${fact.root} is a source checkout (${describeProviderRoot(fact)}), not an installed versioned ${request.packages[0]}`;
  if (bin && !bin.file.startsWith(`${fact.root.replace(/\/+$/, '')}/`))
    return `${machine}: ${bin.env}=${bin.file} is outside ${request.env}=${fact.root}`;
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

/**
 * Per provider root variable: the module loads on every node from an installed (versioned)
 * package, and every node loads the same `name@version`. A source checkout, a root the module does
 * not load from, a binary outside the root, or a version drift fails.
 */
export function providerRootChecks(reports: readonly NodeParityReport[]): GatewayDoctorCheck[] {
  const rows = reports.flatMap(({ machine, providers, poolEnv }) =>
    (providers ?? []).map((probed): ProviderRow => {
      const { env } = probed.request;
      const binEnv = PACKAGE_ROOT.test(env) ? env.replace(PACKAGE_ROOT, '_BIN') : undefined;
      const file = binEnv && poolEnv?.[binEnv]?.trim();
      return { machine, probed, ...(binEnv && file ? { bin: { env: binEnv, file } } : {}) };
    }),
  );
  const envs = [...new Set(rows.map(({ probed }) => probed.request.env))].sort();
  return envs.flatMap((env) => {
    const own = rows.filter(({ probed }) => probed.request.env === env);
    const problems = new Map<string, { machine: string; detail: string; hint: string }>();
    const roots = new Set<string>();
    const versions = new Map<string, Set<string>>();
    for (const row of own) {
      const { machine, probed, bin } = row;
      const version = describeProviderRoot(probed.fact);
      roots.add(
        `${machine}: ${version} at ${probed.fact.root}${bin ? `, ${bin.env}=${bin.file}` : ''}`,
      );
      const detail = providerPinProblem(row);
      if (detail)
        problems.set(detail, {
          machine,
          detail,
          hint: `point ${env} in pool/${machine}.json at an installed versioned provider root`,
        });
      if (probed.fact.resolved)
        versions.set(version, (versions.get(version) ?? new Set()).add(machine));
    }
    const pin = { id: `provider-root:${env}`, label: `${env} provider root` };
    const parity = { id: `provider-version:${env}`, label: `${env} provider version` };
    const listed = [...versions].map(
      ([version, machines]) => `${version} on ${[...machines].join(', ')}`,
    );
    return [
      problems.size
        ? providerFailure({ ...pin, detail: [...problems.keys()].join(' | ') }, [
            ...problems.values(),
          ])
        : { ...pin, ok: true, detail: [...roots].join('; ') },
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
}
