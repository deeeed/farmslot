// The pinned recipe sources an episode names, copied from a task's binding and its receipt.
import { isRecord } from '@farmslot/protocol';

export interface RunEpisodeProvenance {
  /** Task-relative file the libraries were copied from. */
  source: typeof RECIPE_BINDING_FILE | typeof BINDING_RECEIPT_FILE;
  /** The recipe provider; null when it is not a versioned package or the task was repinned. */
  provider: { package: string; version: string } | null;
  /**
   * `revision` is the git commit of the library's source, or `<package>@<version>` for an
   * installed package; null for a plain directory, and for a pinned copy whose receipt predates
   * `librarySources`. `dirty` tells whether that source had uncommitted changes.
   */
  libraries: {
    name: string;
    revision: string | null;
    fingerprint: string | null;
    dirty: boolean;
  }[];
  /** When the receipt was written on the node; null when the libraries came from the binding. */
  recordedAt: string | null;
  /**
   * Whether the completion step captured the output, which refreshes the
   * receipt, and no agent attempt began after it. False otherwise (cancelled
   * while monitoring, even after a manual mirror refresh, or during a review fix
   * after completion): a repin after `recordedAt` is then not reflected.
   */
  mirrored: boolean;
}

interface BindingIdentity {
  libraries?: unknown;
}
/** The binding fields the episode copies; written by task init on the node. */
export interface RecipeBindingDocument {
  provider?: { package?: unknown; version?: unknown };
  identity?: BindingIdentity | null;
}
/** The node-verified receipt; release refreshes the gateway copy, also after a repin. */
export interface BindingReceiptDocument {
  bindingIdentity?: BindingIdentity | null;
  /** What each library was pinned from: a pinned copy has no Git history of its own. */
  librarySources?: unknown;
  recordedAt?: unknown;
}

export const RECIPE_BINDING_FILE = 'inputs/recipe-binding.json';
export const BINDING_RECEIPT_FILE = 'artifacts/harness-provenance.json';

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

function libraryList(identity: BindingIdentity | null | undefined) {
  const entries: unknown = identity?.libraries;
  if (!Array.isArray(entries)) return null;
  return entries
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
    .filter((library) => text(library.name))
    .map((library) => ({
      name: text(library.name)!,
      revision: text(library.head),
      fingerprint: text(library.sourceFingerprint),
      dirty: text(library.dirtyDigest) !== null,
    }));
}

function librarySources(receipt: BindingReceiptDocument | undefined) {
  const entries: unknown[] = Array.isArray(receipt?.librarySources) ? receipt.librarySources : [];
  const sources = new Map<string, { revision: string; dirty: boolean }>();
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const name = text(entry.name);
    const revision = text(entry.revision);
    if (name && revision) sources.set(name, { revision, dirty: entry.dirty === true });
  }
  return sources;
}

/**
 * Libraries come from the receipt when it holds them: a repin refreshes the
 * receipt on the gateway but not the binding. The provider is copied only while
 * both name the same libraries. An unbound task (`identity: null`) has none.
 */
export function episodeProvenance(
  binding: RecipeBindingDocument | undefined,
  receipt: BindingReceiptDocument | undefined,
  mirrored: boolean,
): RunEpisodeProvenance | null {
  const bound = libraryList(binding?.identity);
  const verified = libraryList(receipt?.bindingIdentity);
  const recorded = verified ?? bound;
  if (!recorded) return null;
  const sources = librarySources(receipt);
  const libraries = recorded.map((library) => ({ ...library, ...sources.get(library.name) }));
  const repinned = !!verified && !!bound && JSON.stringify(verified) !== JSON.stringify(bound);
  const name = text(binding?.provider?.package);
  const version = text(binding?.provider?.version);
  return {
    source: verified ? BINDING_RECEIPT_FILE : RECIPE_BINDING_FILE,
    provider: name && version && !repinned ? { package: name, version } : null,
    libraries,
    recordedAt: verified ? text(receipt?.recordedAt) : null,
    mirrored,
  };
}
