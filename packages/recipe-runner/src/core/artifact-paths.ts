import path from 'node:path';

import {
  isRecipeVisualCaptureAction,
  type RecipeArtifactManifestEntry,
  type RecipeEvidenceCaptureBinding,
} from '@farmslot/protocol';

import { normalizeRelativePath } from './json.js';
import type { ArtifactWriter } from './types.js';

function artifactKey(file: string): string | undefined {
  try {
    return normalizeRelativePath(file).split(path.sep).join('/');
  } catch {
    // An absolute or escaping authored path stays as written; resolved-node validation rejects it.
    return undefined;
  }
}

/**
 * One owning node per artifact path in a recipe run. A library recipe called several times
 * authors one capture path; each later caller gets a numbered sibling so no capture overwrites
 * another and the manifest attributes every file to the node that produced it.
 */
export class RecipeArtifactPaths {
  readonly #owners = new Map<string, string | undefined>();
  readonly #writer: Pick<ArtifactWriter, 'register' | 'entry'>;
  readonly #captures: ReadonlyMap<string, RecipeEvidenceCaptureBinding>;

  constructor(
    writer: Pick<ArtifactWriter, 'register' | 'entry'>,
    captures: ReadonlyMap<string, RecipeEvidenceCaptureBinding>,
  ) {
    this.#writer = writer;
    this.#captures = captures;
  }

  /** Give a visual capture its authored path unless another node owns it. Mutates `node.path`. */
  claim(nodeId: string, node: Record<string, unknown>): void {
    if (!isRecipeVisualCaptureAction(node.action) || typeof node.path !== 'string') return;
    const authored = node.path.trim() ? artifactKey(node.path) : undefined;
    if (!authored) return;
    const { dir, name, ext } = path.posix.parse(authored);
    let candidate = authored;
    for (let suffix = 2; this.#ownedByOther(candidate, nodeId); suffix += 1)
      candidate = path.posix.join(dir, `${name}-${suffix}${ext}`);
    if (candidate !== authored) node.path = candidate;
    this.#owners.set(candidate, nodeId);
  }

  /** Register a node artifact. Capture authority belongs to the engine, even when a provider supplies metadata. */
  register(entry: RecipeArtifactManifestEntry, nodeId?: string): void {
    const { capture: _providerBinding, ...artifact } = entry;
    this.#writer.register({
      ...artifact,
      ...((artifact.type === 'screenshot' || artifact.type === 'video') && nodeId
        ? { capture: this.#captures.get(nodeId), nodeId }
        : {}),
    });
    const key = artifactKey(artifact.path);
    if (key && !this.#owners.has(key)) this.#owners.set(key, nodeId ?? artifact.nodeId);
  }

  #ownedByOther(file: string, nodeId: string): boolean {
    if (this.#owners.has(file)) return this.#owners.get(file) !== nodeId;
    // Engine files (recipe.json, timing evidence) register outside this class, by exact path.
    const entry = this.#writer.entry(file);
    return entry !== undefined && entry.nodeId !== nodeId;
  }
}
