/**
 * Non-destructive dirty-tree WIP snapshot capture and restore for `free-slot`
 * machine parking (ADR-075).
 *
 * Captures uncommitted tracked edits, tracked deletions, and non-ignored
 * untracked files into a pinned commit under `refs/farmslot/parked-wip/<runId>`
 * using a temporary `GIT_INDEX_FILE` — never touching the user's branch tip or
 * stash stack, and strictly respecting `.gitignore` and snapshot size limits.
 */
import type { MachineParkWorkspace } from '@farmslot/protocol';

import { withFarmGitConfig } from '../core/farm-git.js';
import { shellQuote } from '../core/tmux.js';

export const PARKED_WIP_REF_PREFIX = 'refs/farmslot/parked-wip/';
/** Default maximum aggregate size of dirty/untracked files captured in a WIP snapshot (50 MiB). */
export const MAX_PARKED_WIP_SNAPSHOT_BYTES = 50 * 1024 * 1024;
/** Default maximum number of dirty/untracked files captured in a WIP snapshot. */
export const MAX_PARKED_WIP_FILES = 10_000;

export interface WipExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type WipShellExec = (
  command: string,
  options?: { timeout?: number },
) => Promise<WipExecResult>;

export interface WipSnapshotLimits {
  maxBytes?: number;
  maxFiles?: number;
}

export interface DirtyWorkspaceBudget {
  dirtyPaths: string[];
  dirtyBytes: number;
  fileCount: number;
  refusalReason?: string;
}

export interface CapturedParkedWip {
  wipRef: string;
  wipSha: string;
  baseSha: string;
}

/** Deterministic ref name pinning a parked run's WIP snapshot commit. */
export function parkedWipRefName(runId: string): string {
  const sanitized = runId
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!sanitized || sanitized.includes('..')) {
    throw new Error(`Invalid runId for parked WIP ref: '${runId}'`);
  }
  return `${PARKED_WIP_REF_PREFIX}${sanitized}`;
}

/**
 * Parse NUL-delimited `git status --porcelain -z -uall` output into
 * `{ statusLine, path, deleted }` entries. Handles renames/copies (`R`/`C`)
 * where git emits two NUL-terminated paths per record.
 */
export function parsePorcelainZ(stdout: string): Array<{
  xy: string;
  path: string;
  deleted: boolean;
}> {
  const tokens = stdout.split('\0');
  const entries: Array<{ xy: string; path: string; deleted: boolean }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    const filePath = token.slice(3);
    // Renames/copies emit `XY newpath\0oldpath\0`; skip the oldpath token.
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      i += 1;
    }
    const deleted = xy[1] === 'D' || (xy[0] === 'D' && xy[1] === ' ');
    entries.push({ xy, path: filePath, deleted });
  }
  return entries;
}

/**
 * Measure the aggregate size and count of uncommitted tracked + non-ignored
 * untracked files in `repoDir`. Refuses cleanly when the dirty tree exceeds
 * safe snapshot limits so parking never bloats `.git` with huge binaries.
 */
export async function inspectDirtyWorkspaceBudget(
  exec: WipShellExec,
  repoDir: string,
  limits: WipSnapshotLimits = {},
): Promise<DirtyWorkspaceBudget> {
  const maxBytes = limits.maxBytes ?? MAX_PARKED_WIP_SNAPSHOT_BYTES;
  const maxFiles = limits.maxFiles ?? MAX_PARKED_WIP_FILES;
  const repo = shellQuote(repoDir);
  const status = await exec(`cd ${repo} && git status --porcelain -z -uall`, { timeout: 30_000 });
  if (status.exitCode !== 0) {
    throw new Error(
      `git status failed in ${repoDir}: ${(status.stderr || status.stdout).slice(-200) || 'no detail'}`,
    );
  }
  const entries = parsePorcelainZ(status.stdout);
  const dirtyPaths = entries.map((entry) => `${entry.xy} ${entry.path}`);
  if (entries.length === 0) {
    return { dirtyPaths: [], dirtyBytes: 0, fileCount: 0 };
  }
  if (entries.length > maxFiles) {
    return {
      dirtyPaths,
      dirtyBytes: 0,
      fileCount: entries.length,
      refusalReason: `working tree has ${entries.length} uncommitted files (limit ${maxFiles}); refusing WIP snapshot to protect .git`,
    };
  }
  const existingPaths = entries.filter((entry) => !entry.deleted).map((entry) => entry.path);
  if (existingPaths.length === 0) {
    return { dirtyPaths, dirtyBytes: 0, fileCount: entries.length };
  }
  // Measure file sizes in O(1) via stat (BSD/macOS then GNU/Linux, wc -c fallback).
  // Pass paths safely via shellQuote in chunks to stay well below ARG_MAX.
  let totalBytes = 0;
  let countedFiles = 0;
  const CHUNK_SIZE = 200;
  for (let i = 0; i < existingPaths.length; i += CHUNK_SIZE) {
    const chunk = existingPaths.slice(i, i + CHUNK_SIZE);
    const quotedArgs = chunk.map(shellQuote).join(' ');
    const script = [
      `cd ${repo}`,
      'total=0; count=0; oversized=""',
      `limit=${Math.floor(maxBytes - totalBytes)}`,
      `for p in ${quotedArgs}; do`,
      '  if [ -f "$p" ] && [ ! -L "$p" ]; then',
      '    sz=$(stat -f%z "$p" 2>/dev/null || stat -c%s "$p" 2>/dev/null || wc -c < "$p" 2>/dev/null || echo 0)',
      '    sz=$(printf "%s" "$sz" | tr -dc "0-9")',
      '    [ -z "$sz" ] && sz=0',
      '    total=$((total + sz))',
      '    count=$((count + 1))',
      '    if [ "$total" -gt "$limit" ]; then oversized="$p"; break; fi',
      '  elif [ -L "$p" ]; then',
      '    count=$((count + 1))',
      '  fi',
      'done',
      'printf "%s\\t%s\\t%s\\n" "$total" "$count" "$oversized"',
    ].join('\n');
    const measured = await exec(script, { timeout: 30_000 });
    if (measured.exitCode !== 0) {
      throw new Error(
        `failed measuring dirty workspace size in ${repoDir}: ${(measured.stderr || measured.stdout).slice(-200) || 'no detail'}`,
      );
    }
    const [bytesRaw = '0', countRaw = '0', oversizedPath = ''] = measured.stdout
      .trimEnd()
      .split('\t');
    totalBytes += Number(bytesRaw) || 0;
    countedFiles += Number(countRaw) || 0;
    if (oversizedPath || totalBytes > maxBytes) {
      const limitMb = (maxBytes / (1024 * 1024)).toFixed(1);
      const observedMb = (totalBytes / (1024 * 1024)).toFixed(1);
      return {
        dirtyPaths,
        dirtyBytes: totalBytes,
        fileCount: entries.length,
        refusalReason: `working tree uncommitted changes exceed WIP snapshot limit (${observedMb} MiB > ${limitMb} MiB${oversizedPath ? `, tripped at '${oversizedPath}'` : ''}); clean or ignore large files before parking`,
      };
    }
  }
  return {
    dirtyPaths,
    dirtyBytes: totalBytes,
    fileCount: Math.max(countedFiles, entries.length),
  };
}

/**
 * Capture uncommitted working-tree changes into a pinned commit under
 * `refs/farmslot/parked-wip/<runId>` using a temporary `GIT_INDEX_FILE`, then
 * reset/clean non-ignored files and detach HEAD at `baseSha`.
 */
export async function captureParkedWipSnapshot(
  exec: WipShellExec,
  repoDir: string,
  params: {
    runId: string;
    branch: string;
    baseSha: string;
    limits?: WipSnapshotLimits;
  },
): Promise<CapturedParkedWip> {
  const budget = await inspectDirtyWorkspaceBudget(exec, repoDir, params.limits);
  if (budget.refusalReason) {
    throw new Error(budget.refusalReason);
  }
  const wipRef = parkedWipRefName(params.runId);
  const repo = shellQuote(repoDir);
  const baseSha = shellQuote(params.baseSha);
  const quotedRef = shellQuote(wipRef);
  const message = shellQuote(`farmslot parked WIP snapshot for run ${params.runId}`);

  // Verify branch & HEAD still match expected before mutating anything.
  const verify = await exec(
    `cd ${repo} && printf '%s\\n%s\\n' "$(git rev-parse --abbrev-ref HEAD)" "$(git rev-parse HEAD)"`,
    { timeout: 15_000 },
  );
  if (verify.exitCode !== 0) {
    throw new Error(
      `git identity unreadable before WIP snapshot in ${repoDir}: ${(verify.stderr || verify.stdout).slice(-200)}`,
    );
  }
  const [currentBranch = '', currentSha = ''] = verify.stdout.trim().split('\n');
  if (currentBranch !== params.branch || currentSha !== params.baseSha) {
    throw new Error(
      `working tree moved to ${currentBranch}@${currentSha} before WIP snapshot (expected ${params.branch}@${params.baseSha})`,
    );
  }

  // Create a non-destructive snapshot commit using a private temporary index,
  // pin it under refs/farmslot/parked-wip/<runId>, then reset/clean and detach.
  const script = withFarmGitConfig(
    [
      'set -eu',
      `cd ${repo}`,
      'TMP_IDX=$(mktemp "${TMPDIR:-/tmp}/farmslot-wip-index.XXXXXX")',
      'trap \'rm -f "$TMP_IDX"\' EXIT',
      // git rejects an existing 0-byte index file; remove it so read-tree initializes it cleanly.
      'rm -f "$TMP_IDX"',
      'GIT_INDEX_FILE="$TMP_IDX" git read-tree HEAD',
      'GIT_INDEX_FILE="$TMP_IDX" git add -A',
      'TREE_SHA=$(GIT_INDEX_FILE="$TMP_IDX" git write-tree)',
      `WIP_SHA=$(GIT_AUTHOR_NAME='Farmslot' GIT_AUTHOR_EMAIL='farmslot@local' GIT_COMMITTER_NAME='Farmslot' GIT_COMMITTER_EMAIL='farmslot@local' git commit-tree "$TREE_SHA" -p ${baseSha} -m ${message})`,
      `git update-ref ${quotedRef} "$WIP_SHA"`,
      `git reset --hard ${baseSha} >/dev/null`,
      'git clean -fd >/dev/null',
      `git checkout --detach ${baseSha} >/dev/null 2>&1`,
      'printf "%s\\n" "$WIP_SHA"',
    ].join('\n'),
  );
  const result = await exec(script, { timeout: 90_000 });
  if (result.exitCode !== 0) {
    throw new Error(
      `failed to capture parked WIP snapshot in ${repoDir}: ${(result.stderr || result.stdout).slice(-300) || 'no detail'}`,
    );
  }
  const wipSha = result.stdout.trim().split('\n').at(-1)?.trim() ?? '';
  if (!/^[a-f0-9]{40}$/.test(wipSha)) {
    throw new Error(`parked WIP snapshot returned invalid commit SHA: '${wipSha}'`);
  }
  return { wipRef, wipSha, baseSha: params.baseSha };
}

/**
 * Verify that `workspace.branch` is still at `workspace.baseSha ?? workspace.headSha`
 * (fail closed on external divergence), check out the branch, restore the exact
 * WIP snapshot tree into the working tree without creating a stray commit on
 * the branch, and delete the temporary WIP ref only after restore succeeds.
 */
export async function restoreParkedWipSnapshot(
  exec: WipShellExec,
  repoDir: string,
  workspace: MachineParkWorkspace,
): Promise<void> {
  const expectedBaseSha = workspace.baseSha ?? workspace.headSha;
  const repo = shellQuote(repoDir);
  const quotedBranch = shellQuote(workspace.branch);
  const quotedBaseSha = shellQuote(expectedBaseSha);

  // 1. Fail closed if the branch tip diverged externally.
  const tipResult = await exec(`cd ${repo} && git rev-parse ${quotedBranch}`, { timeout: 15_000 });
  const tip = tipResult.exitCode === 0 ? tipResult.stdout.trim() : null;
  if (tip !== expectedBaseSha) {
    throw new Error(
      `conflict restoring parked WIP: branch '${workspace.branch}' tip is ${tip ?? 'missing'}, expected base ${expectedBaseSha}`,
    );
  }

  // 2. Verify WIP commit exists before touching the working tree.
  if (workspace.wipSha) {
    if (!/^[a-f0-9]{40}$/.test(workspace.wipSha)) {
      throw new Error(`invalid parked WIP commit SHA: '${workspace.wipSha}'`);
    }
    const quotedWipSha = shellQuote(workspace.wipSha);
    const wipCheck = await exec(
      `cd ${repo} && git rev-parse --verify ${shellQuote(`${workspace.wipSha}^{commit}`)}`,
      { timeout: 15_000 },
    );
    if (wipCheck.exitCode !== 0 || wipCheck.stdout.trim() !== workspace.wipSha) {
      throw new Error(
        `parked WIP snapshot commit ${workspace.wipSha} is missing or unreadable in ${repoDir}`,
      );
    }
    if (workspace.wipRef) {
      const refCheck = await exec(
        `cd ${repo} && git rev-parse --verify ${shellQuote(workspace.wipRef)}`,
        { timeout: 15_000 },
      );
      if (refCheck.exitCode !== 0 || refCheck.stdout.trim() !== workspace.wipSha) {
        throw new Error(
          `parked WIP ref '${workspace.wipRef}' points to ${refCheck.stdout.trim() || 'missing'}, expected ${workspace.wipSha}`,
        );
      }
    }

    // 3. Checkout branch, verify HEAD === baseSha, apply exact WIP tree into
    // working tree (tracked edits + added files + deleted files) and reset
    // index back to baseSha so zero stray commits are created on the branch.
    const restoreScript = withFarmGitConfig(
      [
        'set -eu',
        `cd ${repo}`,
        `git checkout ${quotedBranch} >/dev/null 2>&1`,
        'ACTUAL_HEAD=$(git rev-parse HEAD)',
        `if [ "$ACTUAL_HEAD" != ${quotedBaseSha} ]; then`,
        '  echo "HEAD $ACTUAL_HEAD diverged from expected base" >&2',
        '  exit 2',
        'fi',
        `git read-tree --reset -u ${quotedWipSha}`,
        `git reset --mixed ${quotedBaseSha} >/dev/null`,
      ].join('\n'),
    );
    const restored = await exec(restoreScript, { timeout: 90_000 });
    if (restored.exitCode !== 0) {
      throw new Error(
        `failed to restore parked WIP snapshot ${workspace.wipSha} onto ${workspace.branch}: ${(restored.stderr || restored.stdout).slice(-300) || 'no detail'}`,
      );
    }

    // 4. Delete temporary WIP ref ONLY after restore succeeded.
    if (workspace.wipRef) {
      await exec(
        withFarmGitConfig(
          `cd ${repo} && git update-ref -d ${shellQuote(workspace.wipRef)} ${quotedWipSha}`,
        ),
        { timeout: 15_000 },
      );
    }
    return;
  }

  // No WIP snapshot — plain branch checkout at verified tip.
  const checkout = await exec(withFarmGitConfig(`cd ${repo} && git checkout ${quotedBranch}`), {
    timeout: 60_000,
  });
  if (checkout.exitCode !== 0) {
    throw new Error(
      `git checkout ${workspace.branch} failed in ${repoDir}: ${(checkout.stderr || checkout.stdout).slice(-200)}`,
    );
  }
}
