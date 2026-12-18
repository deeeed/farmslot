import {
  assertSourceEntry,
  canonicalSourceRepo,
  isContainedSourceEntry,
  selectEffectiveSource,
  type SourceConfiguration,
  type SourceDeclaration,
  type SourceLock,
  type SourceLockEntry,
  type SourcePin,
} from '@farmslot/protocol';

import { sourceDigest } from './git.js';

/** A lock entry still selects what its declaration and the current pins select. */
export function sourceLockEntryCurrent(
  entry: SourceLockEntry,
  declaration: SourceDeclaration,
  pins: readonly SourcePin[],
  context: SourceLock['context'],
): boolean {
  const effective = selectEffectiveSource(declaration, pins, context);
  return (
    effective.effectiveRef === entry.effectiveRef &&
    sourceDigest(effective.pin ?? null) === sourceDigest(entry.pin ?? null)
  );
}

/**
 * Why a persisted lock is no longer the authority's current selection, or undefined when it
 * still is. Resolution freshness and records stay the authority's own admission check.
 */
export function sourceLockSelectionChange(
  lock: SourceLock,
  configuration: SourceConfiguration,
  pins: readonly SourcePin[],
  pinRevision: number,
): string | undefined {
  if (lock.declarationRevision !== configuration.revision)
    return `declaration revision ${configuration.revision} replaced ${lock.declarationRevision}`;
  if (lock.pinRevision !== pinRevision)
    return `pin revision ${pinRevision} replaced ${lock.pinRevision}`;
  for (const entry of lock.entries) {
    const declaration = configuration.sources.find((source) => source.id === entry.sourceId);
    if (!declaration) return `source ${entry.sourceId} is no longer declared`;
    if (!sourceLockEntryCurrent(entry, declaration, pins, lock.context))
      return `source ${entry.sourceId} no longer selects ${entry.effectiveRef}`;
  }
  return undefined;
}

/**
 * Canonical digest of the complete lock content. Local patch entries carry `baseCommit` and
 * `patchSha256`, so a patched lock never shares a digest with its stock base.
 */
export function sourceLockDigest(lock: Omit<SourceLock, 'digest'>): string {
  return sourceDigest(lock);
}

/** Execution inputs stay identical when only ref, scope or ownership audit changes. */
export function sourceInputsDigest(lock: SourceLock): string {
  assertSourceLock(lock);
  return sourceDigest({
    schemaVersion: lock.schemaVersion,
    project: lock.context.project,
    packBindings: lock.packBindings,
    entries: lock.entries
      .map(
        ({
          sourceId,
          kind,
          repo,
          commit,
          objectFormat,
          treeDigest,
          dependencies,
          baseCommit,
          patchSha256,
        }) => ({
          sourceId,
          kind,
          repo,
          commit,
          objectFormat,
          treeDigest,
          dependencies,
          baseCommit,
          patchSha256,
        }),
      )
      .sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
  });
}

export function assertSourceLock(lock: SourceLock): void {
  const { digest, ...content } = lock;
  if (
    lock.schemaVersion !== 1 ||
    sourceLockDigest(content) !== digest ||
    !Number.isSafeInteger(lock.generation) ||
    lock.generation < 1 ||
    !Number.isSafeInteger(lock.declarationRevision) ||
    lock.declarationRevision < 1 ||
    !Number.isSafeInteger(lock.pinRevision) ||
    lock.pinRevision < 0 ||
    !lock.context?.project ||
    Object.keys(lock.context).some((key) => !['project', 'nodeId', 'runId'].includes(key)) ||
    !lock.packBindings ||
    !Number.isFinite(Date.parse(lock.resolvedAt)) ||
    !Array.isArray(lock.entries) ||
    !lock.entries.length ||
    !sourceLockShapeValid(lock)
  )
    throw new Error('Invalid or unsupported source lock');
  const ids = new Set<string>();
  for (const entry of lock.entries) {
    if (
      ids.has(entry.sourceId) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(entry.sourceId) ||
      canonicalSourceRepo(entry.repo) !== entry.repo ||
      !['pack', 'recipe-library', 'helper'].includes(entry.kind) ||
      !['sha1', 'sha256'].includes(entry.objectFormat) ||
      !(entry.objectFormat === 'sha1' ? /^[0-9a-f]{40}$/ : /^[0-9a-f]{64}$/).test(entry.commit) ||
      !/^[0-9a-f]{64}$/.test(entry.treeDigest) ||
      !Array.isArray(entry.dependencies) ||
      !entry.declaredRef ||
      !entry.effectiveRef ||
      !sourceLockEntryShapeValid(entry)
    )
      throw new Error('Invalid source lock entry');
    ids.add(entry.sourceId);
  }
  const visited = new Set<string>();
  const visit = (id: string, stack: string[]): void => {
    if (stack.includes(id)) throw new Error('Cyclic source closure');
    if (visited.has(id)) return;
    const entry = lock.entries.find((value) => value.sourceId === id);
    if (!entry) throw new Error(`Incomplete source closure: ${id}`);
    for (const dependency of entry.dependencies) {
      if (!isContainedSourceEntry(dependency.entry))
        throw new Error('Source dependency escapes its tree');
      visit(dependency.sourceId, [...stack, id]);
    }
    visited.add(id);
  };
  for (const id of ids) visit(id, []);
  for (const binding of Object.values(lock.packBindings)) {
    assertSourceEntry(binding);
    if (!lock.entries.some((entry) => entry.sourceId === binding.sourceId && entry.kind === 'pack'))
      throw new Error('Pack binding is not in the locked closure');
  }
  if (!lock.packBindings[lock.context.project])
    throw new Error('Admission context has no locked pack binding');
}

const LOCK_KEYS = [
  'schemaVersion',
  'context',
  'generation',
  'declarationRevision',
  'pinRevision',
  'resolvedAt',
  'entries',
  'packBindings',
  'containsLocalPatch',
  'digest',
];
const ENTRY_KEYS = [
  'sourceId',
  'kind',
  'repo',
  'declaredRef',
  'effectiveRef',
  'commit',
  'objectFormat',
  'treeDigest',
  'resolutionGeneration',
  'scope',
  'pin',
  'dependencies',
  'baseCommit',
  'patchSha256',
  'patchLabel',
];

/** Known fields only, and `containsLocalPatch` exactly when some entry applies a patch. */
function sourceLockShapeValid(lock: SourceLock): boolean {
  return (
    Object.keys(lock).every((key) => LOCK_KEYS.includes(key)) &&
    (lock.containsLocalPatch ?? false) === lock.entries.some((entry) => !!entry.patchSha256)
  );
}

function sourceLockEntryShapeValid(entry: SourceLockEntry): boolean {
  return Object.keys(entry).every((key) => ENTRY_KEYS.includes(key)) && sourceLockPatchValid(entry);
}

/** A local patch entry is run-scoped, based on its locked commit and pinned by the same digest. */
function sourceLockPatchValid(entry: SourceLockEntry): boolean {
  const pin = entry.pin;
  if (entry.patchSha256 === undefined)
    return (
      entry.baseCommit === undefined &&
      entry.patchLabel === undefined &&
      pin?.selection !== 'local-patch' &&
      (pin?.selection !== 'commit' || (pin.scope === 'run' && pin.ref === entry.commit))
    );
  return (
    /^[0-9a-f]{64}$/.test(entry.patchSha256) &&
    entry.baseCommit === entry.commit &&
    entry.scope === 'run' &&
    pin?.selection === 'local-patch' &&
    pin.scope === 'run' &&
    pin.patchSha256 === entry.patchSha256 &&
    pin.baseCommit === entry.commit &&
    pin.patchTreeDigest === entry.treeDigest &&
    pin.patchLabel === entry.patchLabel
  );
}
