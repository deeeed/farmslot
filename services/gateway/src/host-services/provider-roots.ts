// The recipe provider roots a node's pool config names (`recipe.provider.root.env`), read on that
// node: what they hold and whether the provider module resolves from them.
import type { ProjectRecipeProvider } from '@farmslot/protocol';

import type {
  ProviderRootFact,
  ProviderRootRequest,
} from '../../../../scripts/lib/provider-root-probe.mjs';
import type { SlotVars } from '../core/config.js';

import { loadNodeProgram, runNodeProgram } from './node-program.js';

export type { ProviderRootFact, ProviderRootRequest };

const PROBE_TIMEOUT_MS = 30_000;
const probeProgram = loadNodeProgram(
  new URL('../../../../scripts/lib/provider-root-probe.mjs', import.meta.url),
);

/**
 * One request per provider root variable the pool env sets, for package providers only: a
 * project-path provider lives in the checkout and has no pool root. The first declaration of a
 * variable wins.
 */
export function providerRootRequests(
  providers: readonly (ProjectRecipeProvider | undefined)[],
  machineEnv: Record<string, string> | undefined,
): ProviderRootRequest[] {
  const requests = new Map<string, ProviderRootRequest>();
  for (const provider of providers) {
    const env = provider?.root?.env;
    const root = env ? machineEnv?.[env]?.trim() : undefined;
    if (!provider?.package || !env || !root || requests.has(env)) continue;
    requests.set(env, {
      env,
      root,
      module: provider.module,
      packages: [provider.package, ...(provider.packageAliases ?? [])],
    });
  }
  return [...requests.values()];
}

export async function probeProviderRoots(
  vars: SlotVars,
  providers: ProviderRootRequest[],
): Promise<Record<string, ProviderRootFact>> {
  if (!providers.length) return {};
  return runNodeProgram(vars, probeProgram, { providers }, { timeout: PROBE_TIMEOUT_MS });
}

/** `name@version`, or what is missing from the root. */
export function describeProviderRoot(fact: ProviderRootFact): string {
  if (!fact.name) return `no package at ${fact.root}`;
  return `${fact.name}@${fact.version ?? 'unversioned'}`;
}

/** Why a slot cannot load the provider, or undefined when the module resolves. */
export function providerMissingReason(
  request: ProviderRootRequest,
  fact: ProviderRootFact | undefined,
  machine: string,
): string | undefined {
  if (fact?.resolved) return undefined;
  const found = fact ? describeProviderRoot(fact) : 'nothing reported';
  return `PROVIDER_MISSING: ${request.module} does not resolve from ${request.env}=${request.root} on ${machine} (${found}). Point ${request.env} in pool/${machine}.json at an installed ${request.packages[0]} version, then start the run again.`;
}
