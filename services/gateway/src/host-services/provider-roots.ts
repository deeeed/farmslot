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
 * The pool variables that select a provider: its declared root and, beside it, its binary
 * (`<X>_BIN` for `<X>_PACKAGE_ROOT`).
 */
function providerEnvironmentNames(provider: ProjectRecipeProvider | undefined): {
  root?: string;
  bin?: string;
} {
  const root = provider?.root?.env;
  if (!root) return {};
  return PACKAGE_ROOT.test(root) ? { root, bin: root.replace(PACKAGE_ROOT, '_BIN') } : { root };
}

/**
 * The pool's values for the project's provider, and no other pool tool selection. None when `bound`
 * already sets the root: that is a frozen copy, and the pool's binary must not replace it.
 */
export function providerMachineEnvironment(
  provider: ProjectRecipeProvider | undefined,
  machineEnv: Record<string, string> | undefined,
  bound: Record<string, string> = {},
): Record<string, string> {
  const { root, bin } = providerEnvironmentNames(provider);
  if (root && Object.hasOwn(bound, root)) return {};
  return Object.fromEntries(
    Object.entries(machineEnv ?? {}).filter(([name]) => name === root || name === bin),
  );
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
    const { root: env, bin: binEnv } = providerEnvironmentNames(provider);
    if (!provider?.package || !env) continue;
    const root = machineEnv?.[env];
    const bin = binEnv && machineEnv?.[binEnv]?.trim();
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
