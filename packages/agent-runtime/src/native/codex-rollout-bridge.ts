import { randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/;

async function sessionsRoot(codexHome: string): Promise<string | undefined> {
  try {
    return await realpath(join(codexHome, 'sessions'));
  } catch (error) {
    // A home that has never saved a conversation has no sessions directory.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Codex files a conversation as `sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`. */
async function findRollout(root: string, threadId: string): Promise<string | undefined> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const matches = entries.filter(
    (entry) => entry.name.startsWith('rollout-') && entry.name.endsWith(`-${threadId}.jsonl`),
  );
  if (matches.length > 1) throw new Error('Codex conversation has more than one saved rollout');
  const [match] = matches;
  if (!match) return undefined;
  if (!match.isFile()) throw new Error('Refusing a Codex rollout that is not a regular file');
  return join(match.parentPath, match.name);
}

/**
 * Makes a saved Codex conversation readable from another `CODEX_HOME`, so `thread/resume` finds
 * it there. Homes sharing one sessions directory need no copy. Never reads a credential file.
 */
export async function bridgeCodexRollout(options: {
  sourceHome: string;
  targetHome: string;
  threadId: string;
}): Promise<{ available: boolean; bridged: boolean }> {
  if (!THREAD_ID.test(options.threadId)) throw new Error('Invalid Codex thread id for bridging');
  const targetRoot = await sessionsRoot(options.targetHome);
  if (!targetRoot) throw new Error('Codex profile has no shared sessions directory');
  const sourceRoot = await sessionsRoot(options.sourceHome);
  const source = sourceRoot && (await findRollout(sourceRoot, options.threadId));
  if (!sourceRoot || !source) return { available: false, bridged: false };
  if (sourceRoot === targetRoot) return { available: true, bridged: false };
  // An earlier switch may have left an older copy, so the source's is always the current one.
  const target = join(targetRoot, relative(sourceRoot, source));
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (existing && !existing.isFile())
    throw new Error('Refusing to replace a Codex rollout that is not a regular file');
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await copyFile(source, temporary);
    await chmod(temporary, 0o600);
    await rename(temporary, target);
  } finally {
    // Already gone after a successful rename.
    await rm(temporary, { force: true });
  }
  return { available: true, bridged: true };
}
