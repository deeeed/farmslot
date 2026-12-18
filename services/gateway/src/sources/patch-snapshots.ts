import path from 'node:path';

import {
  SOURCE_PATCH_AGGREGATE_MAX_BYTES,
  type SourceConfiguration,
  type SourceDeclaration,
  type SourceLock,
  type SourceLockEntry,
  type SourceMaterialization,
  sourcePatchEncodedBytes,
  type SourcePatchFacts,
  type SourcePin,
  type SourcePinTarget,
  type SourceSelection,
  sourceSelectionRequiresRunScope,
  stripSourcePatchContent,
  validateSourcePatchAggregate,
  validateSourcePatchPayload,
  validateSourceSelections,
} from '@farmslot/protocol';
import {
  type FetchedSource,
  SourceGitStore,
  SourceMaterializer,
  sourcePatchChanges,
  sourcePatchedTreeDigest,
  SourcePatchSnapshots,
  sourceTreeIdentity,
} from '@farmslot/slot-config/sources';

import { noteSourceMaterialized } from './change-signal.js';

/** Gateway-sealed facts recorded on a local patch pin; content stays in the snapshot. */
export type SealedSourcePatch = SourcePatchFacts & { patchTreeDigest: string };

export function sourcePatchSnapshots(sourcesRoot: string): SourcePatchSnapshots {
  return new SourcePatchSnapshots(path.join(sourcesRoot, 'patch-snapshots'));
}

/** Queued requests persist, so they refuse local patches and their bytes before any planning. */
export function assertQueuedSourceSelections(selections: unknown): void {
  if (selections === undefined) return;
  const errors = validateSourceSelections(selections);
  if (errors.length) throw new Error(errors.join(' '));
}

/** The resolution ref of a selection: the exact commit or patch base for run-only selections. */
export function sourceSelectionRef(selection: SourceSelection): string {
  if (selection.selection === 'main') return 'main';
  if (selection.selection === 'local-patch') return selection.baseCommit!;
  return selection.ref!.replace(/^refs\/heads\//, '');
}

/**
 * Run-creation ingress. Refuses non-run scopes and invalid payloads, seals new patch content
 * into the content-addressed snapshot store and returns durable selections without content.
 * A selection without content must name a snapshot this gateway already sealed.
 */
export async function sealSourceSelections(
  sourcesRoot: string,
  selections: readonly SourceSelection[],
  scope: SourcePin['scope'] = 'run',
): Promise<SourceSelection[]> {
  const snapshots = sourcePatchSnapshots(sourcesRoot);
  // Each payload is checked on its own first (bounds, text, hunks), then the per-run total.
  const errors = [
    ...validateSourceSelections(selections, undefined, { scope, allowLocalPatch: true }),
    ...selections.flatMap((selection) =>
      typeof selection.patchContent === 'string'
        ? validateSourcePatchPayload(selection.patchContent)
        : [],
    ),
  ];
  if (errors.length) throw new Error(errors.join(' '));
  const contents: string[] = [];
  for (const selection of selections.filter((value) => value.selection === 'local-patch'))
    contents.push(selection.patchContent ?? (await snapshots.read(selection.patchSha256!)));
  // Sealed snapshots without content count too, so a replan cannot exceed one node frame.
  if (sourcePatchEncodedBytes(contents) > SOURCE_PATCH_AGGREGATE_MAX_BYTES)
    throw new Error(
      validateSourcePatchAggregate(contents.map((patchContent) => ({ patchContent }))).join(' '),
    );
  for (const selection of selections)
    if (selection.patchContent !== undefined)
      await snapshots.seal(selection.patchContent, selection.patchSha256!);
  return selections.map(stripSourcePatchContent);
}

/**
 * The authority derives a source's dependency closure and required entries from its base commit
 * (`farm-sources.json`, pack `project.json` files and entry existence). A local patch therefore
 * cannot change those declarations or delete, rename or retype paths (new files are fine); such
 * patches belong upstream.
 */
export async function assertPatchPreservesClosure(
  git: SourceGitStore,
  content: string,
): Promise<void> {
  // Paths come from Git's own parser, so header decorations cannot hide a protected file.
  const { paths, operations } = await sourcePatchChanges(git, content);
  if (!paths.length) throw new Error('Local patch names no file Git can apply');
  const declaration = paths.find(
    (file) => file === 'farm-sources.json' || path.posix.basename(file) === 'project.json',
  );
  if (declaration)
    throw new Error(`Local patches cannot change source dependency declarations: ${declaration}`);
  if (operations.some((operation) => /^(?:delete mode|rename|copy|mode change) /.test(operation)))
    throw new Error('Local patches cannot delete, rename or change the mode of source files');
}

/** Patched tree identity over the upstream base the authority just resolved. */
export async function sealedSourcePatch(
  sourcesRoot: string,
  git: SourceGitStore,
  declaration: SourceDeclaration,
  selection: SourceSelection,
  base: FetchedSource | undefined,
): Promise<SealedSourcePatch> {
  if (!base || base.refKind !== 'commit' || base.commit !== selection.baseCommit)
    throw new Error(`Local patch base is not an upstream commit: ${selection.sourceId}`);
  const content = await sourcePatchSnapshots(sourcesRoot).read(selection.patchSha256!);
  await assertPatchPreservesClosure(git, content);
  return {
    baseCommit: base.commit,
    patchSha256: selection.patchSha256!,
    ...(selection.label ? { patchLabel: selection.label } : {}),
    patchTreeDigest: await sourcePatchedTreeDigest(
      git,
      declaration.repo,
      base.commit,
      base.objectFormat,
      content,
      sourceTreeIdentity,
    ),
  };
}

/** Seal every local patch selection of one run creation, keyed by source ID. */
export async function sealedSourcePatches(
  sourcesRoot: string,
  git: SourceGitStore,
  configuration: Pick<SourceConfiguration, 'sources'>,
  selections: readonly SourceSelection[],
  base: (selection: SourceSelection) => FetchedSource | undefined,
): Promise<Map<string, SealedSourcePatch>> {
  const patches = new Map<string, SealedSourcePatch>();
  for (const selection of selections.filter((value) => value.selection === 'local-patch')) {
    const declaration = configuration.sources.find((source) => source.id === selection.sourceId);
    if (!declaration) throw new Error(`Undeclared source: ${selection.sourceId}`);
    patches.set(
      selection.sourceId,
      await sealedSourcePatch(sourcesRoot, git, declaration, selection, base(selection)),
    );
  }
  return patches;
}

interface PinResolutionRecord {
  resolution: { status: string };
  tree?: FetchedSource;
}

interface PinResolution {
  selected?: PinResolutionRecord;
  main?: PinResolutionRecord;
}

/** Pin facts shared by scoped branch pins and run-only exact commit and patch selections. */
export function sourcePinForSelection(
  selection: SourceSelection,
  target: SourcePinTarget,
  audit: Pick<SourcePin, 'actor' | 'declarationRevision' | 'revision' | 'createdAt'>,
  resolution: PinResolution,
  patch?: SealedSourcePatch,
): SourcePin {
  const exact = sourceSelectionRequiresRunScope(selection);
  if (exact && target.scope !== 'run')
    throw new Error('Exact commits and local patches can only be selected for one run');
  const { selected, main } = resolution;
  if (
    selected?.resolution.status !== 'resolved' ||
    selected.tree?.refKind !== (exact ? 'commit' : 'branch') ||
    main?.resolution.status !== 'resolved' ||
    main.tree?.refKind !== 'branch'
  )
    throw new Error('Pins require a pushed branch or upstream commit and a resolved main branch');
  if (selection.selection === 'local-patch' && patch?.patchSha256 !== selection.patchSha256)
    throw new Error(`Local patch was not sealed: ${selection.sourceId}`);
  return {
    sourceId: selection.sourceId,
    ...target,
    selection: selection.selection,
    ref: sourceSelectionRef(selection),
    ...audit,
    baseMainCommit: main.tree.commit,
    ...(selection.selection === 'local-patch' ? patch : {}),
  };
}

/** Lock entry facts for a patched selection: base commit plus the sealed patched tree. */
export function sourceLockPatchFields(
  pin: SourcePin | undefined,
  tree: FetchedSource,
): Pick<SourceLockEntry, 'treeDigest' | 'baseCommit' | 'patchSha256' | 'patchLabel'> {
  if (pin?.selection !== 'local-patch') return { treeDigest: tree.treeDigest };
  if (pin.baseCommit !== tree.commit || !pin.patchSha256 || !pin.patchTreeDigest)
    throw new Error(`Local patch pin does not match its resolved base: ${pin.sourceId}`);
  return {
    treeDigest: pin.patchTreeDigest,
    baseCommit: pin.baseCommit,
    patchSha256: pin.patchSha256,
    ...(pin.patchLabel ? { patchLabel: pin.patchLabel } : {}),
  };
}

/** Node materialization carries the verified bytes of each sealed patch the lock applies. */
export async function sourceMaterializeParams(
  sourcesRoot: string,
  lock: SourceLock,
): Promise<{ lock: SourceLock; patches?: Record<string, string> }> {
  const snapshots = sourcePatchSnapshots(sourcesRoot);
  const patches: Record<string, string> = {};
  for (const entry of lock.entries)
    if (entry.patchSha256) patches[entry.patchSha256] = await snapshots.read(entry.patchSha256);
  // Fail with a source error before sending, never by overflowing the node-link frame.
  if (sourcePatchEncodedBytes(Object.values(patches)) > SOURCE_PATCH_AGGREGATE_MAX_BYTES)
    throw new Error('Local patches of this lock exceed one node materialization request');
  return Object.keys(patches).length ? { lock, patches } : { lock };
}

/** Gateway receipts become readable through `sources.status` when materialization returns. */
export class GatewaySourceMaterializer extends SourceMaterializer {
  constructor(sourcesRoot: string) {
    const root = path.join(sourcesRoot, 'gateway');
    super('gateway', root, new SourceGitStore(root), undefined, sourcePatchSnapshots(sourcesRoot));
  }

  override async materialize(lock: SourceLock): Promise<SourceMaterialization> {
    const result = await super.materialize(lock);
    noteSourceMaterialized(this.nodeId, lock.digest);
    return result;
  }
}
