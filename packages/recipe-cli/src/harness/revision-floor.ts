import { spawnSync } from 'node:child_process';

import { ProjectBindingError } from './context-state.js';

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
  const ancestor = spawnSync(
    'git',
    ['-C', sourceRoot, 'merge-base', '--is-ancestor', expected, actual],
    { stdio: 'ignore' },
  );
  if (ancestor.status !== 0) {
    throw new ProjectBindingError(
      'SOURCE_REVISION_MISMATCH',
      `Configured ${label} revision ${expected} is not an ancestor of ${actual}.`,
      'advance the source to a descendant of the configured revision or update the configuration',
    );
  }
}
