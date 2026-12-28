import { spawnSync } from 'node:child_process';

import { bumpSemver, compareSemver, parseReleasedHeadings } from '../parse-changelog.mjs';

// Workspaces whose version can move before their cut. Companion's does, because main needs its own
// runtime version as soon as a native change lands.
const TAG_PREFIX = { 'apps/companion': 'companion-v' };

/**
 * The version a cut gives a workspace whose package.json was bumped ahead of it, or null when it
 * was not. Bumped ahead means the version has no changelog section and no release tag. The bump
 * counts from the last released version and never goes below the one in package.json.
 */
export function preBumpedCutVersion(root, dir, version, changelog, bump) {
  const prefix = TAG_PREFIX[dir];
  const released = parseReleasedHeadings(changelog).map((heading) => heading.version);
  if (!prefix || released.includes(version)) return null;
  const tag = `${prefix}${version}`;
  const result = spawnSync('git', ['tag', '--list', tag], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`Cannot look up the ${tag} tag: ${result.stderr || result.error}`);
  }
  if (result.stdout.trim() === tag) return null;
  const requested = bumpSemver(released[0] ?? '0.0.0', bump);
  return compareSemver(version, requested) > 0 ? version : requested;
}
