import { existsSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

import type { Run } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import { isLocal } from '../core/index.js';
import { slotFileExists } from '../core/slot-io.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';

const DIRECT_ARTIFACT_CHECK_LIMIT = 8;

async function localCanonicalRegularFileExists(
  repoRoot: string,
  relPath: string,
): Promise<boolean> {
  const base = await realpath(repoRoot);
  let cur = base;
  const parts = relPath.split('/').filter((part) => part && part !== '.');
  if (!parts.length || parts.some((part) => part === '..')) return false;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]!);
    try {
      const info = await lstat(cur);
      if (info.isSymbolicLink()) return false;
      if (i < parts.length - 1 ? !info.isDirectory() : !info.isFile()) return false;
    } catch {
      // Missing or inaccessible file triggers staging restoration.
      return false;
    }
  }
  const canonicalParent = await realpath(path.dirname(cur));
  return canonicalParent === base || canonicalParent.startsWith(base + path.sep);
}

function artifactBundlesMatch(
  runBundle: Run['artifactBundle'],
  outputBundle: NonNullable<Run['output']>['artifactBundle'],
): boolean {
  if (!runBundle) return true;
  if (!outputBundle) return false;
  return (
    runBundle.bundleDigest === outputBundle.bundleDigest &&
    runBundle.manifestDigest === outputBundle.manifestDigest
  );
}

/**
 * Determine whether native review must copy task files or missing artifacts to the slot.
 *
 * Normal output capture sets both `artifactBundle` and `output.artifactBundle`. When the
 * run is still on the same slot and both refs match:
 * - On remote node-link slots, delegate to `copyTaskFilesToSlot({ artifactsOnly: true })`
 *   which performs a single hardened bulk inventory (canonical ancestors + regular files)
 *   and skips all already-present files with zero redundant uploads.
 * - On local slots, verify every expected manifest file (up to a small cap) is a canonical
 *   regular file (never a directory or symlink) inside the slot checkout.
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
  if (!artifactBundlesMatch(original.artifactBundle, original.output.artifactBundle)) return true;
  if (usesNodeLink(vars.machine)) return true;
  const expected = original.output.artifactManifest
    .map((entry) => entry.path.replace(/^\/+/, ''))
    .filter(Boolean);
  if (expected.length > DIRECT_ARTIFACT_CHECK_LIMIT) return true;
  const pathsToCheck = expected.length ? expected : ['artifacts/harness-provenance.json'];
  const localRepoExists = isLocal(vars.host, vars.machine) && existsSync(vars.remoteRepo);
  for (const rel of pathsToCheck) {
    const normalized = rel.startsWith('artifacts/') ? rel : `artifacts/${rel}`;
    const ok = localRepoExists
      ? await localCanonicalRegularFileExists(vars.remoteRepo, `${taskDir}/${normalized}`)
      : await slotFileExists(vars, `${vars.remoteRepo}/${taskDir}/${normalized}`);
    if (!ok) return true;
  }
  return false;
}
