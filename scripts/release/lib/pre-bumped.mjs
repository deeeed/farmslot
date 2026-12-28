import { spawnSync } from 'node:child_process';

import { parseReleasedHeadings } from '../parse-changelog.mjs';

// Workspaces whose version can move before their cut. Companion's does, because main needs its own
// runtime version as soon as a native change lands.
const TAG_PREFIX = { 'apps/companion': 'companion-v' };

/**
 * The version before the pending one, when package.json was bumped ahead of the cut: its version
 * has no changelog section and no release tag. Otherwise null.
 */
export function versionBeforePreBump(root, dir, version, changelog) {
  const prefix = TAG_PREFIX[dir];
  const released = parseReleasedHeadings(changelog).map((heading) => heading.version);
  if (!prefix || released.length === 0 || released.includes(version)) return null;
  const tag = `${prefix}${version}`;
  const result = spawnSync('git', ['tag', '--list', tag], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`Cannot look up the ${tag} tag: ${result.stderr || result.error}`);
  }
  return result.stdout.trim() === tag ? null : released[0];
}
