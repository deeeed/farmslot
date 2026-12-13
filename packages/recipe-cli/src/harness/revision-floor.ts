import { ProjectBindingError } from './context-state.js';
import { gitAncestry } from './git-read.js';

const COMMIT_ID = /^[0-9a-f]{7,64}$/u;

/**
 * A configured provider/library `revision` is a floor: the source head must be that commit or a
 * descendant of it. `exactRevision: true` or `RECIPE_EXACT_REVISION=1` restores exact pinning.
 */
export function checkRevision(
  pin: { revision?: string; exactRevision?: boolean },
  actual: string | null,
  sourceRoot: string,
  label: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const expected = pin.revision;
  if (!expected || expected === actual) return;
  const exact = pin.exactRevision === true || env.RECIPE_EXACT_REVISION === '1';
  if (actual === null || exact) {
    throw new ProjectBindingError(
      'SOURCE_REVISION_MISMATCH',
      `Configured ${label} revision ${expected} differs from ${actual ?? 'an unversioned source'}.`,
      'use the pinned source revision or update the operator configuration',
    );
  }
  if (!COMMIT_ID.test(expected) || !COMMIT_ID.test(actual)) {
    throw new ProjectBindingError(
      'SOURCE_REVISION_MISMATCH',
      `Configured ${label} revision ${expected} is not a commit id, so it cannot act as a minimum commit for ${actual}.`,
      'configure the full lowercase commit SHA',
    );
  }
  const ancestry = gitAncestry(sourceRoot, expected, actual);
  if (ancestry.ancestor) return;
  if (ancestry.status === 1 && ancestry.shallow) {
    throw new ProjectBindingError(
      'SOURCE_REVISION_MISMATCH',
      `Shallow history could not establish that configured ${label} revision ${expected} is an ancestor of ${actual}.`,
      'deepen or unshallow the source (git fetch --unshallow, or --deepen) so its history reaches the configured revision, or configure the exact commit',
    );
  }
  if (ancestry.status === 1) {
    throw new ProjectBindingError(
      'SOURCE_REVISION_MISMATCH',
      `Configured ${label} revision ${expected} is not an ancestor of ${actual}.`,
      'advance the source to a descendant of the configured revision or update the configuration',
    );
  }
  throw new ProjectBindingError(
    'SOURCE_REVISION_MISMATCH',
    `Could not verify that configured ${label} revision ${expected} is an ancestor of ${actual}: ${ancestry.detail || `git exited with ${ancestry.status ?? 'no status'}`}.`,
    'fetch the configured revision into the source (it may be shallow or have no Git history), or configure the exact attested commit',
  );
}
