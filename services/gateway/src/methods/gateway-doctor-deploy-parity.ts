// Doctor-only node-parity checks about what is deployed: each node's build against the gateway's,
// and the recipe provider roots its pool env names.
import path from 'node:path';

import { type GatewayDoctorCheck, nodeDeployCommand, shortBuildSha } from '@farmslot/protocol';

import { describeProviderRoot, providerMissingReason } from '../host-services/provider-roots.js';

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

/**
 * Per provider root variable: the module resolves on every node from an installed (versioned)
 * package, and every node has the same `name@version`. A source checkout, a root the module does
 * not resolve from, or a version drift fails.
 */
export function providerRootChecks(reports: readonly NodeParityReport[]): GatewayDoctorCheck[] {
  const envs = [
    ...new Set(reports.flatMap(({ providers }) => providers?.map(({ request }) => request.env))),
  ]
    .filter((env): env is string => Boolean(env))
    .sort();
  return envs.flatMap((env) => {
    const rows = reports.flatMap(({ machine, providers }) =>
      (providers ?? [])
        .filter(({ request }) => request.env === env)
        .map((entry) => ({ machine, ...entry })),
    );
    const problems = rows.flatMap(({ machine, request, fact }) => {
      const missing = providerMissingReason(request, fact, machine);
      if (missing) return [{ machine, detail: missing }];
      if (fact?.sourceCheckout)
        return [
          {
            machine,
            detail: `${machine}: ${env}=${request.root} is a source checkout (${describeProviderRoot(fact)}), not an installed versioned ${request.packages[0]}`,
          },
        ];
      return [];
    });
    const versions = new Map<string, string[]>();
    for (const { machine, fact } of rows) {
      if (!fact?.resolved) continue;
      const value = describeProviderRoot(fact);
      versions.set(value, [...(versions.get(value) ?? []), machine]);
    }
    const pinHint = (machine: string) =>
      `point ${env} in pool/${machine}.json at an installed versioned provider root`;
    const pin: GatewayDoctorCheck = problems.length
      ? {
          id: `provider-root:${env}`,
          label: `${env} provider root`,
          ok: false,
          detail: problems.map(({ detail }) => detail).join(' | '),
          hint: problems.map(({ machine }) => pinHint(machine)).join('\n'),
          fixes: problems.map(({ machine, detail }) => ({
            machine,
            detail,
            hint: pinHint(machine),
            manualReason: 'changing a provider root is a pool config change',
          })),
        }
      : {
          id: `provider-root:${env}`,
          label: `${env} provider root`,
          ok: true,
          detail: `installed on ${rows.length} node(s)`,
        };
    const listed = [...versions].map(([value, machines]) => `${value} on ${machines.join(', ')}`);
    const version: GatewayDoctorCheck =
      versions.size > 1
        ? {
            id: `provider-version:${env}`,
            label: `${env} provider version`,
            ok: false,
            detail: `nodes differ: ${listed.join('; ')}`,
            hint: `pin ${env} to one version in every pool/<machine>.json`,
          }
        : {
            id: `provider-version:${env}`,
            label: `${env} provider version`,
            ok: true,
            detail: listed[0] ?? 'no node resolves it',
          };
    return [pin, version];
  });
}
