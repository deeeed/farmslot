import { randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Claude Code names a project directory after its working directory, one dash per separator. */
export function claudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

async function canonicalOrResolved(directory: string): Promise<string> {
  return realpath(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return resolve(directory);
    throw error;
  });
}

async function assertNotSymlink(filePath: string, label: string): Promise<void> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing symlinked Claude ${label}: ${filePath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

async function atomicCopyPrivateFile(sourcePath: string, targetPath: string): Promise<void> {
  const sourceStat = await lstat(sourcePath);
  if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
    throw new Error(`Refusing non-regular Claude transcript file: ${sourcePath}`);
  }
  await assertNotSymlink(targetPath, 'transcript target');
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await copyFile(sourcePath, tmpPath);
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch((cleanupErr: unknown) => {
      console.warn(
        `[claude-transcript-bridge] temp file cleanup failed: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
      );
    });
    throw error;
  }
}

export interface BridgeClaudeTranscriptOptions {
  sourceConfigDir: string;
  targetConfigDir: string;
  cwd: string;
  nativeSessionId: string;
}

export interface BridgeClaudeTranscriptResult {
  bridged: boolean;
  targetPath?: string;
  subagentsCopied: number;
}

/**
 * Atomically copy a Claude Code session JSONL transcript (and its `subagents/` transcripts
 * when present) from one `CLAUDE_CONFIG_DIR` to another before `--resume --allow-account-switch`.
 * Never reads or writes credential files; enforces `0700` dirs and `0600` files, refusing symlinks.
 */
export async function bridgeClaudeTranscript(
  options: BridgeClaudeTranscriptOptions,
): Promise<BridgeClaudeTranscriptResult> {
  if (!SAFE_SESSION_ID.test(options.nativeSessionId)) {
    throw new Error('Invalid Claude native session id for transcript bridge');
  }
  const sourceRoot = await canonicalOrResolved(options.sourceConfigDir);
  const targetRoot = await canonicalOrResolved(options.targetConfigDir);
  if (sourceRoot === targetRoot) {
    return { bridged: false, subagentsCopied: 0 };
  }
  const resolvedCwd = await canonicalOrResolved(options.cwd);
  const candidateSlugs = [...new Set([options.cwd, resolvedCwd].map(claudeProjectDirName))];

  let matchedSlug: string | undefined;
  let sourceTranscript: string | undefined;
  for (const slug of candidateSlugs) {
    const candidate = join(sourceRoot, 'projects', slug, `${options.nativeSessionId}.jsonl`);
    try {
      const info = await lstat(candidate);
      if (info.isSymbolicLink()) {
        throw new Error(`Refusing symlinked Claude transcript source: ${candidate}`);
      }
      if (info.isFile()) {
        matchedSlug = slug;
        sourceTranscript = candidate;
        break;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }

  if (!matchedSlug || !sourceTranscript) {
    return { bridged: false, subagentsCopied: 0 };
  }

  const targetProjectDir = join(targetRoot, 'projects', matchedSlug);
  await mkdir(targetProjectDir, { recursive: true, mode: 0o700 });
  const targetTranscript = join(targetProjectDir, `${options.nativeSessionId}.jsonl`);
  await atomicCopyPrivateFile(sourceTranscript, targetTranscript);

  let subagentsCopied = 0;
  const sourceSubagentsDir = join(
    sourceRoot,
    'projects',
    matchedSlug,
    options.nativeSessionId,
    'subagents',
  );
  let subagentEntries: string[] = [];
  try {
    const dirStat = await lstat(sourceSubagentsDir);
    if (dirStat.isSymbolicLink()) {
      throw new Error(`Refusing symlinked Claude subagents directory: ${sourceSubagentsDir}`);
    }
    if (dirStat.isDirectory()) {
      subagentEntries = await readdir(sourceSubagentsDir);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  if (subagentEntries.length) {
    const targetSubagentsDir = join(targetProjectDir, options.nativeSessionId, 'subagents');
    await mkdir(targetSubagentsDir, { recursive: true, mode: 0o700 });
    for (const name of subagentEntries) {
      if (!name.endsWith('.jsonl')) continue;
      const srcFile = join(sourceSubagentsDir, name);
      const srcStat = await lstat(srcFile);
      if (srcStat.isSymbolicLink()) {
        throw new Error(`Refusing symlinked Claude subagent transcript: ${srcFile}`);
      }
      if (!srcStat.isFile()) continue;
      await atomicCopyPrivateFile(srcFile, join(targetSubagentsDir, name));
      subagentsCopied += 1;
    }
  }

  return { bridged: true, targetPath: targetTranscript, subagentsCopied };
}
