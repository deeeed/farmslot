import {
  type AcceptanceEvidenceLink,
  type ArtifactRef,
  type EvidenceManifest,
  normalizeRecipeClaimId,
  type Run,
  type RunArtifactBundleRef,
} from '@farmslot/protocol';

import {
  normalizeEvidenceManifestArtifactPath,
  validateEvidenceManifest,
} from '../../run-completion/evidence-manifest.js';
import { readRetainedRunText } from '../../run-completion/retained-artifacts.js';

const MANIFEST_PATH = 'artifacts/evidence-manifest.json';

/** The manifest, or null when its bytes are not one: such a file links nothing. */
function parseManifest(text: string): EvidenceManifest | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    // The worker writes this file. Unreadable links leave captures unassigned, as with no file.
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  return validateEvidenceManifest(value).length === 0 ? (value as EvidenceManifest) : null;
}

/**
 * The selected package's media that the run's evidence manifest says covers a criterion, as
 * package-relative paths. Display only: a worker's `covers` places a capture beside its
 * criterion and proves nothing. Pairs are left out, since a link carries no Before/After role.
 */
export async function evidenceCaptureLinks(
  run: Run,
  ref: RunArtifactBundleRef | undefined,
  inventory: readonly ArtifactRef[],
  packagePath: string | undefined,
): Promise<AcceptanceEvidenceLink[] | undefined> {
  if (!packagePath) return undefined;
  const retained = new Set(
    inventory.filter(({ availability }) => availability === 'available').map(({ path }) => path),
  );
  if (!retained.has(MANIFEST_PATH)) return undefined;
  const manifest = parseManifest(await readRetainedRunText(run, MANIFEST_PATH, ref));
  const root = packagePath === '.' ? 'artifacts/' : `artifacts/${packagePath}/`;
  const links = new Map<string, Set<string>>();
  for (const entry of manifest?.standalone ?? []) {
    const file = normalizeEvidenceManifestArtifactPath(entry.file);
    if (!file?.startsWith(root) || !retained.has(file)) continue;
    for (const cover of entry.covers ?? []) {
      const id = normalizeRecipeClaimId(cover.trim());
      const evidence = links.get(id) ?? new Set();
      links.set(id, evidence.add(file.slice(root.length)));
    }
  }
  return links.size
    ? [...links].map(([id, evidence]) => ({ id, evidence: [...evidence] }))
    : undefined;
}
