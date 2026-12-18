// build-meta: provenance of a workspace package's dist/, recorded beside dist/.build-hash as
// dist/.build-meta.json = { gitSha, builtAt, dirty }. The gateway and node read it at startup
// (@farmslot/agent-runtime/build-provenance) so nodes.list can tell a node running older code
// than the gateway. Outside a git checkout (an npm install) no meta is written.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const BUILD_HASH_FILE = '.build-hash';
export const BUILD_META_FILE = '.build-meta.json';

/** { gitSha, builtAt, dirty } for a build made now in `repoRoot`, or null outside a git checkout. */
export function buildMeta(repoRoot, now = new Date()) {
  const git = (...args) => spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' });
  const gitSha = git('rev-parse', '--verify', 'HEAD').stdout?.trim() ?? '';
  if (!/^[0-9a-f]{40,64}$/.test(gitSha)) return null;
  const status = git('status', '--porcelain', '--untracked-files=no');
  return { gitSha, builtAt: now.toISOString(), dirty: status.status !== 0 || status.stdout !== '' };
}

/** Record `meta` in `distDir` in one rename, or remove a stale one when `meta` is null. */
export function writeBuildMeta(distDir, meta) {
  const file = path.join(distDir, BUILD_META_FILE);
  if (!meta) return fs.rmSync(file, { force: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(meta)}\n`);
  fs.renameSync(temp, file);
}

/** Write a build's input hash and meta into `distDir` (the staged build, or dist/ built in place). */
export function stampDist(repoRoot, distDir, hash) {
  fs.writeFileSync(path.join(distDir, BUILD_HASH_FILE), `${hash}\n`);
  writeBuildMeta(distDir, buildMeta(repoRoot));
}

/** The commit a dist/ was last stamped with, or undefined when it has no readable meta. */
function stampedSha(distDir) {
  const file = path.join(distDir, BUILD_META_FILE);
  if (!fs.existsSync(file)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).gitSha;
  } catch {
    // A torn or hand-edited meta is replaced below, like a missing one.
    return undefined;
  }
}

/**
 * Restamp a dist/ a run skipped (a built one carries its meta from stampDist) with `meta`, taken
 * when the run started, so a deploy names the commit it ships. Run under the publish lock: a dist/
 * that no longer records `hash` was replaced by a newer build meanwhile and keeps its own stamp.
 */
export function restampDist(dir, hash, meta) {
  const dist = path.join(dir, 'dist');
  const receipt = path.join(dist, BUILD_HASH_FILE);
  if (!meta || !fs.existsSync(receipt) || fs.readFileSync(receipt, 'utf8').trim() !== hash) return;
  if (stampedSha(dist) !== meta.gitSha) writeBuildMeta(dist, meta);
}
