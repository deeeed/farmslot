import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

/**
 * The logical staging namespace gateways name in transfer requests. The node decides where it
 * lives, so a gateway of any version gets the hidden location without a protocol change.
 */
const STAGING_NAMESPACE = '.node-link-staging';
const GIT_DIR_STAGING = 'node-link-staging';
const ABANDONED_TRANSFER_MS = 24 * 60 * 60_000;

/** Throws once the command lost its grant or was cancelled; runs right before every effect. */
export type AssertAdmitted = () => void;

export interface TransferPlace {
  root: string;
  relPath: string;
}

const missing = (error: unknown): boolean =>
  error instanceof Error &&
  'code' in error &&
  (error.code === 'ENOENT' || error.code === 'ENOTDIR');

async function orMissing<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    // Absence is an answer here: the caller picks another location.
    if (missing(error)) return undefined;
    throw error;
  }
}

/** The private git directory of the checkout at `root`, only when git itself ties the two. */
async function ownedGitDir(root: string): Promise<string | undefined> {
  const dotGit = path.join(root, '.git');
  const entry = await orMissing(lstat(dotGit));
  let gitDir: string | undefined;
  if (entry?.isDirectory()) gitDir = dotGit;
  else if (entry?.isFile()) {
    const target = /^gitdir: (.+)$/mu.exec(await readFile(dotGit, 'utf8'))?.[1];
    gitDir = target && (await orMissing(realpath(path.resolve(root, target))));
    // A linked worktree's directory points back at it; a stale or forged pointer does not.
    const back = gitDir && (await orMissing(readFile(path.join(gitDir, 'gitdir'), 'utf8')));
    if (!gitDir || !back || !(await orMissing(lstat(path.join(gitDir, 'commondir')))))
      return undefined;
    if ((await orMissing(realpath(path.resolve(gitDir, back.trim())))) !== dotGit) return undefined;
  }
  if (!gitDir || !(await orMissing(lstat(path.join(gitDir, 'HEAD'))))) return undefined;
  // Publishing is a rename or hard link, so staging must share the checkout's filesystem.
  return (await stat(gitDir)).dev === (await stat(root)).dev ? gitDir : undefined;
}

/**
 * Where a transfer path lives. Paths outside the staging namespace are returned unchanged. Staged
 * paths go under the checkout's git directory, which `git status`, `git clean` and a tidying worker
 * never touch; elsewhere they stay under `root`, in a directory that ignores itself.
 * `continued` finishes a transfer that an older node began inside the checkout.
 */
export async function placeTransferPath(
  root: string,
  relPath: string,
  continued = false,
): Promise<TransferPlace> {
  const normalized = path.posix.normalize(relPath);
  if (!normalized.startsWith(`${STAGING_NAMESPACE}/`)) return { root, relPath };
  const gitDir = await ownedGitDir(root);
  if (!gitDir) return { root, relPath: normalized };
  const place = {
    root: gitDir,
    relPath: path.posix.join(GIT_DIR_STAGING, normalized.slice(STAGING_NAMESPACE.length + 1)),
  };
  if (
    continued &&
    !(await orMissing(lstat(path.join(place.root, place.relPath)))) &&
    (await orMissing(lstat(path.join(root, normalized))))
  )
    return { root, relPath: normalized };
  return place;
}

/**
 * Creates one transfer's directory, or marks an existing one active so it does not expire. Its
 * path was checked for symlinks.
 */
export async function openTransferDirectory(
  place: TransferPlace,
  assertAdmitted: AssertAdmitted,
): Promise<void> {
  const directory = path.join(place.root, place.relPath);
  assertAdmitted();
  await mkdir(directory, { recursive: true });
  const now = new Date();
  assertAdmitted();
  await utimes(directory, now, now);
  const [namespace] = place.relPath.split('/');
  const base = path.join(place.root, namespace);
  if (namespace === STAGING_NAMESPACE) {
    assertAdmitted();
    try {
      await writeFile(path.join(base, '.gitignore'), '*\n', { flag: 'wx' });
    } catch (error) {
      // An earlier transfer already hid this directory.
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
  }
}

/** Slot cleanup cannot see the git directory, so transfers that never finished expire here. */
export async function removeAbandonedTransfers(
  place: TransferPlace,
  assertAdmitted: AssertAdmitted,
): Promise<void> {
  const [namespace] = place.relPath.split('/');
  const base = path.join(place.root, namespace);
  for (const entry of (await orMissing(readdir(base, { withFileTypes: true }))) ?? []) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(base, entry.name);
    const info = await orMissing(stat(directory));
    if (!info || Date.now() - info.mtimeMs <= ABANDONED_TRANSFER_MS) continue;
    assertAdmitted();
    await rm(directory, { recursive: true, force: true });
  }
}

/** Drops a published file's transfer directory unless another file still uses it. */
export async function closeTransferDirectory(root: string, staged: TransferPlace): Promise<void> {
  if (!isStagedPlace(root, staged)) return;
  try {
    await rmdir(path.dirname(path.join(staged.root, staged.relPath)));
  } catch (error) {
    if (
      !missing(error) &&
      !(error instanceof Error && 'code' in error && error.code === 'ENOTEMPTY')
    )
      throw error;
  }
}

export const isStagedPlace = (root: string, place: TransferPlace): boolean =>
  place.root !== root || place.relPath.startsWith(`${STAGING_NAMESPACE}/`);

export const stagedFile = (transfer: string, name: string): string =>
  path.posix.join(STAGING_NAMESPACE, transfer, name);
