import fs from 'node:fs';
import path from 'node:path';

import type { SourceEntryRef } from '@farmslot/protocol';

import { ProjectBindingError } from './context-state.js';
import type { ProviderDeclaration } from './provider-root.js';

export interface VerifiedSourceBinding {
  root: string;
  commit: string;
  lockDigest: string;
}

export type SourceBindingResolver = (selection: SourceEntryRef) => VerifiedSourceBinding;

/** An invocation that inherits an admitted receipt or lock digest is bound to that source lock. */
function inheritsSourceLock(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.FARMSLOT_SOURCE_RECEIPT || env.FARMSLOT_SOURCE_LOCK_DIGEST);
}

function within(root: string, relative: string): boolean {
  const offset = path.relative(root, path.resolve(root, relative));
  return offset !== '..' && !offset.startsWith(`..${path.sep}`) && !path.isAbsolute(offset);
}

function lockRequired(): ProjectBindingError {
  return new ProjectBindingError(
    'SOURCE_LOCK_REQUIRED',
    'This execution has no verified source materialization for its provider.',
    'execute through a source-admitted Farmslot invocation',
  );
}

/**
 * The environment a provider resolves with. A locked execution (verified resolver or inherited
 * lock) is refused before any provider import unless its provider resolves from a declared source
 * or inside the locked pack, and never sees a pool or ambient `*_PACKAGE_ROOT`.
 */
export function lockedProviderEnvironment(
  provider: ProviderDeclaration,
  packRoot: string,
  poolEnv: Record<string, string> | undefined,
  env: NodeJS.ProcessEnv,
  { resolveSourceBinding }: { resolveSourceBinding?: SourceBindingResolver },
): NodeJS.ProcessEnv {
  const merged = { ...poolEnv, ...env };
  if (!resolveSourceBinding) {
    if (inheritsSourceLock(env)) throw lockRequired();
    return merged;
  }
  const root = provider.root;
  const declared =
    !!root?.sourceId ||
    (!!root?.projectPath && within(packRoot, root.projectPath)) ||
    (!root && !provider.package && within(packRoot, provider.module));
  if (!declared)
    throw new ProjectBindingError(
      'SOURCE_UNDECLARED',
      'A locked provider must resolve from a declared source or inside the locked pack.',
      'declare recipe.provider.root as a sourceId and contained entry',
    );
  return Object.fromEntries(
    Object.entries(merged).filter(([name]) => !name.endsWith('_PACKAGE_ROOT')),
  );
}

/** A declared source binds only through the verified resolver and the inherited lock digest. */
export function lockedSourceBinding(
  resolver: SourceBindingResolver | undefined,
  selection: SourceEntryRef,
  env: NodeJS.ProcessEnv,
): VerifiedSourceBinding {
  if (!resolver) throw lockRequired();
  const binding = resolver({ sourceId: selection.sourceId, entry: selection.entry });
  const expected = env.FARMSLOT_SOURCE_LOCK_DIGEST;
  if (expected && binding.lockDigest !== expected)
    throw new ProjectBindingError(
      'SOURCE_DRIFT',
      `Source ${selection.sourceId} is bound to lock ${binding.lockDigest}, not the admitted ${expected}.`,
      'rerun from the admitted source lock',
    );
  return binding;
}

/**
 * The provider root a retained task reopens. Inside a locked run a declared source provider
 * rebinds through the verified resolver instead of a loose retained path, and the task's recorded
 * provider root must be exactly that binding, so a task bound to other inputs is refused as drift.
 * Otherwise the task keeps its retained copy.
 */
export function retainedProviderRoot(
  { resolveSourceBinding: resolver }: { resolveSourceBinding?: SourceBindingResolver },
  recipe: { provider: ProviderDeclaration },
  recorded: { root: string },
  retained: (file: string) => string,
): SourceEntryRef | { projectPath: string } {
  const root = recipe.provider.root;
  const recordedRoot = recorded.root;
  if (!resolver || !root?.sourceId || !root.entry) return { projectPath: retained(recordedRoot) };
  const binding = resolver({ sourceId: root.sourceId, entry: root.entry });
  if (fs.realpathSync(binding.root) !== fs.realpathSync(recordedRoot))
    throw new ProjectBindingError(
      'SOURCE_DRIFT',
      `The task recorded provider ${recordedRoot}, not the admitted source ${root.sourceId}.`,
      'initialize the task again from the admitted source lock',
    );
  return { sourceId: root.sourceId, entry: root.entry };
}

/** The package identity fields a retained provider declaration keeps. */
export const providerPackageFields = ({ package: name, packageAliases }: ProviderDeclaration) =>
  packageAliases ? { package: name, packageAliases } : { package: name };

/**
 * A retained task refuses selectors that change its binding. Inside a locked run a `--library`
 * that is not the task's own recorded library is a loose override and is refused as undeclared.
 */
export function taskBindingRefusal(
  { resolveSourceBinding }: { resolveSourceBinding?: SourceBindingResolver },
  flag: string,
): ProjectBindingError {
  if (resolveSourceBinding && flag === '--library')
    return new ProjectBindingError(
      'SOURCE_UNDECLARED',
      'Locked execution cannot override libraries with loose checkout paths.',
      "use the task's recorded library or a pushed branch source pin",
    );
  return new ProjectBindingError(
    'TASK_BINDING_CHANGED',
    `${flag} changes the retained task binding.`,
    'use the recorded selection or initialize a separate task',
  );
}
