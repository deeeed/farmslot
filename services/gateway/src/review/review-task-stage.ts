import type { Run } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import { slotFileExists } from '../core/slot-io.js';

const DIRECT_ARTIFACT_CHECK_LIMIT = 8;

/**
 * Determine whether native review must copy task files or missing artifacts to the slot.
 *
 * Normal output capture sets both `artifactBundle` and `output.artifactBundle`. When the
 * run is still on the same slot with `output.artifactBundle`, verify every expected file
 * from `output.artifactManifest` (up to a small direct-probe cap; larger manifests fall
 * through to `copyTaskFilesToSlot({ artifactsOnly: true })`, where node-link performs a
 * single bulk read-only inventory and skips already-present regular files).
 */
export async function needsReviewTaskCopy(
  original: Pick<Run, 'artifactBundle' | 'output' | 'slotId'>,
  vars: SlotVars,
  taskDir: string,
  markerExists: boolean,
): Promise<boolean> {
  if (!markerExists) return true;
  if (!original.artifactBundle && !original.output?.artifactBundle) return false;
  if (!original.output?.artifactBundle || original.slotId !== vars.slotId) return true;
  const expected = original.output.artifactManifest
    .map((entry) => entry.path.replace(/^\/+/, ''))
    .filter(Boolean);
  if (expected.length > DIRECT_ARTIFACT_CHECK_LIMIT) return true;
  const pathsToCheck = expected.length ? expected : ['artifacts/harness-provenance.json'];
  for (const rel of pathsToCheck) {
    const normalized = rel.startsWith('artifacts/') ? rel : `artifacts/${rel}`;
    if (!(await slotFileExists(vars, `${vars.remoteRepo}/${taskDir}/${normalized}`))) return true;
  }
  return false;
}
