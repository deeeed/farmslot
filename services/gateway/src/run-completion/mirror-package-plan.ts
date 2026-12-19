// run-completion/mirror-package-plan.ts: measure what one artifact mirror refresh copies from the
// worker, before the gateway's copy is touched.
import path from 'node:path';

import { parseLearnings } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import { slotFileExists, slotReadFile, slotRealpath, slotStat } from '../core/slot-io.js';

import { normalizeEvidenceManifestArtifactPath } from './evidence-manifest.js';
import {
  assertPublishPackageWithinCaps,
  promotedSnapshotLinkEntries,
  publishPackageWithinCaps,
  scanPublishPackage,
  selectPublishPackageEntries,
} from './publish-package-scope.js';

// realpath codes for a link with no target: dangling, looping, or through a file.
const UNRESOLVABLE_LINK_CODES = new Set(['ENOENT', 'ELOOP', 'ENOTDIR']);

/** The `recipe-runs/<id>` packages the given artifact paths belong to. */
export function referencedRecipeRunRoots(paths: readonly string[]): string[] {
  return [
    ...new Set(
      paths.flatMap((value) => {
        const normalized = normalizeEvidenceManifestArtifactPath(value, { mediaOnly: false });
        if (!normalized?.startsWith('artifacts/recipe-runs/')) return [];
        return [normalized.split('/').slice(1, 3).join('/')];
      }),
    ),
  ];
}

/** The recipe runs that back a lesson: each Learnings v1 `failed:` receipt's package. */
export function failedRunRootsFromLearnings(text: string): string[] {
  const learnings = parseLearnings(text);
  if (learnings.version !== 1) return [];
  return referencedRecipeRunRoots(
    learnings.entries.flatMap(({ failed }) => (failed ? [failed.replace(/:\d+$/, '')] : [])),
  );
}

interface MirrorPackageRequest {
  namedPaths: readonly string[];
  /** Media the PR body cites: a symlink among them is copied as its target. */
  citedPaths: readonly string[];
  snapshotRoot: string | null;
  /** False when the worker has no artifacts/ yet: nothing to scan. */
  exists: boolean;
}

async function measureMirrorPackage(
  vars: SlotVars,
  workerArtifactsDir: string,
  { namedPaths, citedPaths, snapshotRoot, exists }: MirrorPackageRequest,
) {
  const scan = exists
    ? await scanPublishPackage(vars, workerArtifactsDir, { namedPaths, snapshotRoot })
    : { entries: [], links: [], truncated: false };
  const inSnapshot = (entryPath: string) =>
    snapshotRoot !== null && entryPath.startsWith(`${snapshotRoot}/`);
  // A link that dangles or loops has no real path and is skipped, as
  // slotCopyDir skips it; any other failure (a broken transport to the slot)
  // means the count is unknown, so the refresh fails.
  const workerRealpath = (relativePath: string) =>
    slotRealpath(vars, path.join(workerArtifactsDir, relativePath)).catch((error: unknown) => {
      if (UNRESOLVABLE_LINK_CODES.has((error as NodeJS.ErrnoException).code ?? '')) return null;
      throw error;
    });
  const packaged = selectPublishPackageEntries(
    scan.entries.filter((entry) => !inSnapshot(entry.path)),
    namedPaths,
  );
  // A cited media symlink is copied as its target, like a manifest-named one,
  // when the target stays inside artifacts/.
  const citedLinks = scan.links.filter((link) => citedPaths.includes(link));
  const artifactsRealPath =
    citedLinks.length > 0 ? await slotRealpath(vars, workerArtifactsDir) : '';
  for (const link of citedLinks) {
    const target = await workerRealpath(link);
    if (!target?.startsWith(`${artifactsRealPath}${path.sep}`)) continue;
    const info = await slotStat(vars, target);
    if (info.isFile) packaged.entries.push({ path: link, bytes: info.size, sourcePath: target });
  }
  const snapshotEntries = snapshotRoot
    ? [
        ...scan.entries.filter((entry) => inSnapshot(entry.path)),
        ...(await promotedSnapshotLinkEntries(scan, snapshotRoot, workerRealpath)),
      ]
    : [];
  return { scan, inSnapshot, packaged, snapshotEntries };
}

/**
 * The package to mirror, refused when it exceeds the publish caps. The failed recipe runs the
 * worker's learnings cite join it whole, unless they are what would push it over: a citation
 * never fails a completion, so they are then left out with a warning.
 */
export async function planMirrorPackage(
  vars: SlotVars,
  workerArtifactsDir: string,
  request: MirrorPackageRequest,
) {
  const learningsPath = path.join(workerArtifactsDir, 'learnings.md');
  const failedRuns =
    request.exists && (await slotFileExists(vars, learningsPath))
      ? failedRunRootsFromLearnings(await slotReadFile(vars, learningsPath)).filter(
          (root) => root !== request.snapshotRoot && !request.namedPaths.includes(root),
        )
      : [];
  if (failedRuns.length > 0) {
    const namedPaths = [...request.namedPaths, ...failedRuns];
    const plan = await measureMirrorPackage(vars, workerArtifactsDir, { ...request, namedPaths });
    if (publishPackageWithinCaps([...plan.packaged.entries, ...plan.snapshotEntries], plan.scan))
      return { ...plan, namedPaths, failedRuns };
    console.warn(
      `[run-completion] left out the failed recipe runs learnings.md cites (${failedRuns.join(', ')}): the mirror would exceed its size caps`,
    );
  }
  const plan = await measureMirrorPackage(vars, workerArtifactsDir, request);
  assertPublishPackageWithinCaps(
    [...plan.packaged.entries, ...plan.snapshotEntries],
    workerArtifactsDir,
    { truncated: plan.scan.truncated },
  );
  return { ...plan, namedPaths: request.namedPaths, failedRuns: [] };
}
