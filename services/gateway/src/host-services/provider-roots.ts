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
const PACKAGE_ROOT = /_PACKAGE_ROOT$/;
const probeProgram = loadNodeProgram(
  new URL('../../../../scripts/lib/provider-root-probe.mjs', import.meta.url),
);

/** A provider root as a node answered for it. */
export interface ProviderRootProbe {
  request: ProviderRootRequest;
  fact: ProviderRootFact;
}

/**
 * One request per distinct package provider with a root variable. A project-path provider lives in
 * the checkout and has no such root. A variable the pool does not set is still asked about: the
 * recipe CLI then reads the node's own environment, and refuses the project without a value there.
 */
export function providerRootRequests(
  providers: readonly (ProjectRecipeProvider | undefined)[],
  machineEnv: Record<string, string> | undefined,
): ProviderRootRequest[] {
  const requests = new Map<string, ProviderRootRequest>();
  for (const provider of providers) {
    const env = provider?.root?.env;
    if (!provider?.package || !env) continue;
    const root = machineEnv?.[env];
    // The pool names the provider's binary beside its root: `<X>_BIN` for `<X>_PACKAGE_ROOT`.
    const bin = PACKAGE_ROOT.test(env) && machineEnv?.[env.replace(PACKAGE_ROOT, '_BIN')]?.trim();
    const request = {
      env,
      ...(root === undefined ? {} : { root }),
      ...(bin ? { bin } : {}),
      module: provider.module,
      packages: [provider.package, ...(provider.packageAliases ?? [])],
    };
    requests.set(JSON.stringify(request), request);
  }
  return [...requests.values()];
}

export async function probeProviderRoots(
  vars: SlotVars,
  requests: ProviderRootRequest[],
): Promise<ProviderRootProbe[]> {
  if (!requests.length) return [];
  const { facts } = await runNodeProgram<{ facts: ProviderRootFact[] }>(
    vars,
    probeProgram,
    { providers: requests },
    { timeout: PROBE_TIMEOUT_MS },
  );
  return requests.map((request, index) => ({ request, fact: facts[index]! }));
}

/** `name@version`, or what is missing from the root. */
export function describeProviderRoot(fact: ProviderRootFact): string {
  if (!fact.name) return `no package at ${fact.root}`;
  return `${fact.name}@${fact.version ?? 'unversioned'}`;
}

/**
 * Why a slot cannot load the provider, with the recipe CLI's code for it, or undefined when the
 * module resolves to an allowed package.
 */
export function providerRootBlocker(
  { request, fact }: ProviderRootProbe,
  machine: string,
): string | undefined {
  const { env, module, packages } = request;
  const next = `Point ${env} in pool/${machine}.json at an installed ${packages[0]} version, then start the run again.`;
  if (!fact.root.trim())
    return `SOURCE_ROOT_MISSING: ${env} names no provider root on ${machine}. ${next}`;
  if (!fact.resolved)
    return `PROVIDER_MISSING: ${module} does not resolve from ${env}=${fact.root} on ${machine} (${describeProviderRoot(fact)}). ${next}`;
  if (!fact.name || !packages.includes(fact.name))
    return `PROVIDER_SOURCE_MISMATCH: ${module} resolves from ${env}=${fact.root} on ${machine} to ${describeProviderRoot(fact)}, not ${packages.join(' or ')}. ${next}`;
  return undefined;
}
