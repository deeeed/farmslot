import { type NativeSessionInfo, normalizeNativeWorkspaceResolveInput } from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol/rpc';

import { nativeTurnDiff } from './checkpoint.js';
import type { NativeSessionClient } from './client.js';
import { nativeParamString, NativeSessionMethodError } from './method-error.js';
import { nativeWorkspaceChanges, nativeWorkspaceDiff, nativeWorkspaceList } from './workspace.js';
import { readWorkspaceFile } from './workspace-files.js';
import { nativeWorkspaceResolve } from './workspace-resolve.js';
import { parseWorkspaceScopeParams } from './workspace-scope.js';

/** Reads whose ENOENT/ENOTDIR can only come from the requested path, not a spawned command. */
const PATH_READ_METHODS: ReadonlySet<string> = new Set([
  Methods.NATIVE_SESSION_WORKSPACE_READ,
  Methods.NATIVE_SESSION_WORKSPACE_LIST,
]);

/**
 * One workspace read of `session`: changes, path resolution, a listing, a file or a diff. A file
 * or listing the workspace does not hold is the caller's miss (NOT_FOUND), not a host failure; a
 * missing `git` stays the error it is.
 */
export async function nativeWorkspaceMethod(
  client: NativeSessionClient,
  principal: string,
  method: string,
  p: Record<string, unknown>,
  session: NativeSessionInfo,
): Promise<unknown> {
  try {
    return await workspaceRead(client, principal, method, p, session);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (PATH_READ_METHODS.has(method) && (code === 'ENOENT' || code === 'ENOTDIR'))
      throw new NativeSessionMethodError('NOT_FOUND', 'Not found in this workspace');
    throw error;
  }
}

async function workspaceRead(
  client: NativeSessionClient,
  principal: string,
  method: string,
  p: Record<string, unknown>,
  session: NativeSessionInfo,
): Promise<unknown> {
  if (method === Methods.NATIVE_SESSION_WORKSPACE_CHANGES)
    return await nativeWorkspaceChanges(session.cwd, '.', parseWorkspaceScopeParams(p));
  if (method === Methods.NATIVE_SESSION_WORKSPACE_RESOLVE) {
    const input = normalizeNativeWorkspaceResolveInput(p);
    if (!input.ok) throw new NativeSessionMethodError('INVALID_PARAMS', input.error);
    return await nativeWorkspaceResolve(session.cwd, input.paths, input.baseDirs);
  }
  const path = nativeParamString(p, 'path');
  if (method === Methods.NATIVE_SESSION_TURN_DIFF)
    return { path, diff: await turnDiff(client, principal, session, p, path) };
  if (method === Methods.NATIVE_SESSION_WORKSPACE_LIST)
    return await nativeWorkspaceList(session.cwd, path);
  if (method === Methods.NATIVE_SESSION_WORKSPACE_DIFF)
    return {
      path,
      diff: await nativeWorkspaceDiff(session.cwd, path, parseWorkspaceScopeParams(p)),
    };
  return await readWorkspaceFile(session.cwd, path);
}

/**
 * One changed file's diff between the checkpoints of the `turn.changes` event at `sequence`. A
 * pinned worker reads that event within its own lease, as it reads the rest of its history.
 */
async function turnDiff(
  client: NativeSessionClient,
  principal: string,
  session: NativeSessionInfo,
  params: Record<string, unknown>,
  path: string,
): Promise<string> {
  const sequence = params.sequence;
  if (typeof sequence !== 'number' || !Number.isInteger(sequence) || sequence < 1)
    throw new NativeSessionMethodError('INVALID_PARAMS', 'sequence must be a positive integer');
  const lease = session.workerManaged ? session.workerLeaseId : undefined;
  const page = lease
    ? // A sequence outside the lease's window is not this worker's.
      await client
        .readWorker(principal, session.id, lease, sequence - 1, 1)
        .catch((error: unknown) => {
          if (/history cursor/.test((error as Error).message)) return undefined;
          throw error;
        })
    : await client.read(principal, session.id, sequence - 1, 1);
  const [event] = page?.events ?? [];
  const changes = event?.sequence === sequence && event.type === 'turn.changes' && event.changes;
  if (!changes || !changes.from || !changes.to || !changes.files.some((file) => file.path === path))
    throw new NativeSessionMethodError('INVALID_PARAMS', 'That turn lists no such changed file');
  const diff = await nativeTurnDiff(session.cwd, session.id, changes.from, changes.to, path);
  if (diff === undefined)
    throw new NativeSessionMethodError('NOT_FOUND', "This turn's changes are no longer retained");
  return diff;
}
