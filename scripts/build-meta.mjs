// build-meta: provenance of a workspace package's dist/, recorded beside dist/.build-hash as
// dist/.build-meta.json = { gitSha, builtAt, dirty }. The gateway and node read it at startup
// (@farmslot/agent-runtime/build-provenance) so nodes.list can tell a node running older code
// than the gateway. Outside a git checkout (an npm install) no meta is written.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const BUILD_HASH_FILE = '.build-hash';
export const BUILD_META_FILE = '.build-meta.json';

const git = (repoRoot, ...args) =>
  spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' });

/** The checkout's HEAD commit, or undefined outside a git checkout. */
function headSha(repoRoot) {
  const sha = git(repoRoot, 'rev-parse', '--verify', 'HEAD').stdout?.trim() ?? '';
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
}

/** { gitSha, builtAt, dirty } for a build made now in `repoRoot`, or null outside a git checkout. */
export function buildMeta(repoRoot, now = new Date()) {
  const gitSha = headSha(repoRoot);
  if (!gitSha) return null;
  const status = git(repoRoot, 'status', '--porcelain', '--untracked-files=no');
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
 * Restamp a dist/ a run skipped (a built one carries its meta from stampDist) with HEAD, so a
 * deploy names the commit it ships. Run under the publish lock, with `inputsCurrent` telling
 * whether the checkout still hashes to `hash`: HEAD is read then, so the commit and the receipt
 * describe the same moment, and a dist/ that no longer records `hash` was replaced meanwhile.
 */
export function restampDist(repoRoot, dir, hash, inputsCurrent) {
  const dist = path.join(dir, 'dist');
  const receipt = path.join(dist, BUILD_HASH_FILE);
  if (!inputsCurrent || !fs.existsSync(receipt)) return;
  if (fs.readFileSync(receipt, 'utf8').trim() !== hash) return;
  // `git status` (for dirty) only when the stamp moves: a skip-only run reads HEAD alone.
  const head = headSha(repoRoot);
  if (head && stampedSha(dist) !== head) writeBuildMeta(dist, buildMeta(repoRoot));
}
