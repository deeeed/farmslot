// methods/filesystem/run-artifact-live-view.ts — Safe live view snapshot fallback and operator-facing errors for serveRunArtifact.

import { constants } from 'node:fs';
import { type FileHandle, open, realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

import { isTerminalRunStatus, type Run } from '@farmslot/protocol';

import { mimeForPath, serveLocalFileWithRange } from './range-serving.js';

export interface LiveReviewArtifactHandle {
  handle: FileHandle;
  bytes: number;
  artifactPath: string;
}

export function isPathWithinBase(targetPath: string, basePath: string): boolean {
  const relativePath = path.relative(path.resolve(basePath), path.resolve(targetPath));
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath));
}

export function isResolvedPathWithinBase(targetPath: string, basePath: string): boolean {
  const normalizedTarget = targetPath.replaceAll('\\', '/');
  const normalizedBase = basePath.replaceAll('\\', '/');
  return normalizedTarget === normalizedBase || normalizedTarget.startsWith(`${normalizedBase}/`);
}

function makeAccessError(message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code: 'EACCES' });
}

export async function assertResolvedPathWithinBase(
  targetPath: string,
  basePath: string,
  resolvePath: (inputPath: string) => Promise<string>,
): Promise<void> {
  const [resolvedTargetPath, resolvedBasePath] = await Promise.all([
    resolvePath(targetPath),
    resolvePath(basePath),
  ]);
  if (!isResolvedPathWithinBase(resolvedTargetPath, resolvedBasePath)) {
    throw makeAccessError('Path traversal not allowed');
  }
}

export function assertArtifactPathSafe(requested: string): void {
  if (
    !requested ||
    path.isAbsolute(requested) ||
    requested.split(/[\\/]/u).some((part) => part === '..' || part === '.')
  ) {
    throw makeAccessError('Path traversal not allowed');
  }
}

export async function openLocalReadHandle(
  targetPath: string,
  relPath: string,
): Promise<FileHandle> {
  try {
    return await open(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw makeAccessError(`Refusing final-component symlink: ${relPath}`);
    }
    throw error;
  }
}

async function taskDirMatchesViewRoot(taskDir: string, expectedViewRoot: string): Promise<boolean> {
  if (taskDir === expectedViewRoot) return true;
  try {
    const [resolvedTaskDir, resolvedViewRoot] = await Promise.all([
      realpath(taskDir),
      realpath(expectedViewRoot),
    ]);
    return resolvedTaskDir === resolvedViewRoot;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Safely open an unpinned artifact inside a review-workspace run's gateway task view snapshot
 * (`<runsDir>/review-workspace-tasks/<runId>/view`), with full lexical + realpath + O_NOFOLLOW
 * containment. Returns `null` when the run has no matching view snapshot or the file is absent.
 */
export async function resolveReviewWorkspaceViewArtifact(
  run: Run,
  requested: string,
  runsDir: string,
): Promise<LiveReviewArtifactHandle | null> {
  if (!run.reviewWorkspace || !run.taskFile || !/^[A-Za-z0-9_-]+$/u.test(run.id)) return null;
  assertArtifactPathSafe(requested);

  const snapshotBase = path.resolve(runsDir, 'review-workspace-tasks');
  const expectedViewRoot = path.resolve(snapshotBase, run.id, 'view');
  const taskDir = path.resolve(path.dirname(run.taskFile));
  if (!(await taskDirMatchesViewRoot(taskDir, expectedViewRoot))) return null;

  const targetPath = path.resolve(expectedViewRoot, requested);
  if (!isPathWithinBase(targetPath, expectedViewRoot) || targetPath === expectedViewRoot) {
    throw makeAccessError('Path traversal not allowed');
  }

  let resolvedSnapshotBase: string;
  let resolvedViewRoot: string;
  try {
    [resolvedSnapshotBase, resolvedViewRoot] = await Promise.all([
      realpath(snapshotBase),
      realpath(expectedViewRoot),
    ]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!isResolvedPathWithinBase(resolvedViewRoot, resolvedSnapshotBase)) {
    throw makeAccessError('Path traversal not allowed');
  }

  let resolvedTarget: string;
  try {
    resolvedTarget = await realpath(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (
    !isResolvedPathWithinBase(resolvedTarget, resolvedViewRoot) ||
    resolvedTarget === resolvedViewRoot
  ) {
    throw makeAccessError('Path traversal not allowed');
  }

  const handle = await openLocalReadHandle(targetPath, requested);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      await handle.close();
      return null;
    }
    return { handle, bytes: stats.size, artifactPath: requested };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function tryServeReviewWorkspaceViewArtifact(
  req: IncomingMessage,
  res: ServerResponse,
  run: Run,
  requested: string,
  runsDir: string,
): Promise<boolean> {
  const resolved = await resolveReviewWorkspaceViewArtifact(run, requested, runsDir);
  if (!resolved) return false;
  try {
    if (res.destroyed) {
      await resolved.handle.close();
      return true;
    }
    serveLocalFileWithRange(
      req,
      res,
      resolved.handle,
      mimeForPath(resolved.artifactPath),
      resolved.bytes,
    );
    return true;
  } catch (error) {
    await resolved.handle.close();
    throw error;
  }
}

function shouldFallbackToReviewWorkspaceView(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error)) return false;
  const code = String((error as { code?: unknown }).code);
  return code === 'RUN_ARTIFACTS_NOT_RETAINED' || code === 'ENOENT';
}

export async function resolveOrServeReviewWorkspaceArtifact<T>(options: {
  req: IncomingMessage;
  res: ServerResponse;
  run: Run;
  requested: string;
  selectors: URLSearchParams;
  media?: 'issue' | { sha256: string };
  runsDir?: string;
  resolveRetained: () => Promise<T>;
}): Promise<T | null> {
  const recipeRunId = options.selectors.get('recipeRunId');
  const pinned = options.selectors.has('bundleDigest') || options.selectors.has('decisionId');
  const eligibleForLiveView =
    !options.media &&
    !pinned &&
    (!recipeRunId || recipeRunId === 'current-artifacts') &&
    Boolean(options.runsDir && options.run.reviewWorkspace && options.run.taskFile);
  const hasRetainedBundle = Boolean(
    options.run.artifactBundle ?? options.run.output?.artifactBundle,
  );

  if (eligibleForLiveView && !hasRetainedBundle) {
    if (
      await tryServeReviewWorkspaceViewArtifact(
        options.req,
        options.res,
        options.run,
        options.requested,
        options.runsDir!,
      )
    ) {
      return null;
    }
  }

  try {
    return await options.resolveRetained();
  } catch (error) {
    if (
      eligibleForLiveView &&
      !isTerminalRunStatus(options.run.status) &&
      shouldFallbackToReviewWorkspaceView(error) &&
      (await tryServeReviewWorkspaceViewArtifact(
        options.req,
        options.res,
        options.run,
        options.requested,
        options.runsDir!,
      ))
    ) {
      return null;
    }
    throw error;
  }
}

export function formatRunArtifactError(
  error: unknown,
  run?: Pick<Run, 'status' | 'output'>,
): { statusCode: number; message: string } {
  const err = error instanceof Error ? error : new Error(String(error));
  const code = 'code' in err ? String((err as { code?: unknown }).code) : undefined;
  if (code === 'EACCES') {
    return { statusCode: 403, message: err.message || 'Path traversal not allowed' };
  }
  if (code === 'RUN_ARTIFACTS_NOT_RETAINED') {
    if (run && !isTerminalRunStatus(run.status)) {
      const detail = run.output?.captureError;
      return {
        statusCode: 404,
        message: detail
          ? `This artifact is not available yet: ${detail}`
          : 'This artifact is not synced to the gateway yet (run is still active).',
      };
    }
    return {
      statusCode: 404,
      message:
        err.message && err.message !== 'Run artifacts are not retained.'
          ? err.message
          : 'No retained artifact bundle is available for this run yet.',
    };
  }
  if (code === 'ENOENT') {
    if (/^Artifact (?:was )?not retained\b/u.test(err.message)) {
      return { statusCode: 404, message: err.message };
    }
    return {
      statusCode: 404,
      message:
        run && !isTerminalRunStatus(run.status)
          ? 'This artifact is not synced to the gateway yet (run is still active).'
          : "This file was not found in the run's retained artifacts.",
    };
  }
  return {
    statusCode: 404,
    message: err.message || 'Artifact could not be loaded.',
  };
}
