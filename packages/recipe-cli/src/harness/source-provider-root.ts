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
