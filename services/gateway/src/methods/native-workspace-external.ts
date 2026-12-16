import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import {
  streamedWorkspaceMediaResult,
  WORKSPACE_DIRECTORY_ENTRY_LIMIT,
  workspaceDirectoryResult,
} from '@farmslot/agent-runtime/native/workspace-files';
import {
  FILE_TRANSFER_CHUNK_MAX_BYTES,
  Methods,
  type NativeSessionReadResult,
  type NativeWorkspaceReadResult,
  type NodeFsReadChunkResult,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import {
  readWorkspaceFile,
  readWorkspaceFileHandle,
  WORKSPACE_IMAGE_LIMIT,
  WORKSPACE_INLINE_IMAGE_LIMIT,
  WORKSPACE_TEXT_LIMIT,
  workspaceMediaInfo,
} from '../core/workspace-files.js';
import { routeNativeExecution } from '../runners/native/node.js';
import {
  authorizeNativeWorkerHistory,
  routeNativeWorkerRead,
} from '../runners/native/worker-history.js';
import { requireNativeSessionOwner } from '../security/native-owner.js';
import { isStandaloneAdmin, standaloneOwner } from '../security/native-standalone.js';

import {
  createExternalRemoteRequester,
  type ExternalSessionSummary,
  type ExternalWorkspaceDeps,
  homeWorkspaceRelativePath,
  mapExternalFsError,
  normalizeExternalWorkspaceTarget,
  resolveExternalWorkspaceTarget,
} from './native-workspace-external-resolve.js';

export {
  type ExternalWorkspaceDeps,
  type ExternalWorkspaceResolution,
  listRegisteredSlotRootsForNode,
  normalizeExternalWorkspaceTarget,
  type RegisteredSlotRoot,
  resolveExternalWorkspaceTarget,
} from './native-workspace-external-resolve.js';

async function readRemoteChunks(
  request: (method: string, params: unknown) => Promise<unknown>,
  file: { root: string; relPath: string },
  size: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < size) {
    const length = Math.min(FILE_TRANSFER_CHUNK_MAX_BYTES, size - offset);
    const chunk = (await request('fs.readChunk', {
      root: file.root,
      relPath: file.relPath,
      noSymlinks: true,
      offset,
      length,
    })) as NodeFsReadChunkResult;
    const bytes = Buffer.from(chunk.content, 'base64');
    if (chunk.offset !== offset || chunk.bytesRead !== bytes.length) {
      throw new GatewayMethodError('NATIVE_SESSION_ERROR', 'Remote file changed while reading');
    }
    chunks.push(bytes);
    if (bytes.length === 0 || chunk.eof) break;
    offset += bytes.length;
  }
  return Buffer.concat(chunks);
}

function countLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return text.endsWith('\n') ? lines - 1 : lines;
}

async function readRemoteExternalFile(
  remoteFile: { machine: string; root: string; relPath: string },
  displayPath: string,
  remoteRequest?: (machine: string, method: string, params: unknown) => Promise<unknown>,
): Promise<NativeWorkspaceReadResult> {
  const request = createExternalRemoteRequester(remoteFile.machine, remoteRequest);
  let info: { size: number; isFile?: boolean; isDirectory?: boolean };
  try {
    info = (await request('fs.stat', {
      root: remoteFile.root,
      relPath: remoteFile.relPath,
      noSymlinks: true,
    })) as { size: number; isFile?: boolean; isDirectory?: boolean };
    if (info.isDirectory) {
      // The node skips symlinks and special files and stops at the cap before returning.
      const listing = (await request('fs.list', {
        root: remoteFile.root,
        relPath: remoteFile.relPath,
        noSymlinks: true,
        maxEntries: WORKSPACE_DIRECTORY_ENTRY_LIMIT,
      })) as { entries: Array<{ name: string; type: string }>; truncated?: boolean };
      return workspaceDirectoryResult(
        displayPath,
        listing.entries
          .slice(0, WORKSPACE_DIRECTORY_ENTRY_LIMIT + 1)
          .map((entry) => ({ name: entry.name, directory: entry.type === 'directory' })),
        listing.truncated === true,
      );
    }
  } catch (error) {
    return mapExternalFsError(error);
  }
  if (info.isFile === false) {
    throw new GatewayMethodError('INVALID_PARAMS', 'Select a regular file');
  }
  const media = workspaceMediaInfo(displayPath);
  if (media?.mediaKind === 'audio' || media?.mediaKind === 'video' || media?.mediaKind === 'pdf') {
    try {
      return streamedWorkspaceMediaResult(displayPath, media, info.size);
    } catch (error) {
      return mapExternalFsError(error);
    }
  }
  if (media?.mediaKind === 'image') {
    if (info.size > WORKSPACE_IMAGE_LIMIT) {
      throw new GatewayMethodError('NATIVE_SESSION_ERROR', 'Image exceeds 4 MB preview limit');
    }
    if (info.size <= WORKSPACE_INLINE_IMAGE_LIMIT) {
      const bytes = await readRemoteChunks(request, remoteFile, info.size);
      return {
        path: displayPath,
        content: bytes.toString('base64'),
        encoding: 'base64',
        mimeType: media.mimeType,
        mediaKind: 'image',
        sizeBytes: bytes.length,
        truncated: false,
        totalLines: 0,
      };
    }
    return {
      path: displayPath,
      content: '',
      mimeType: media.mimeType,
      mediaKind: 'image',
      sizeBytes: info.size,
      truncated: false,
      totalLines: 0,
    };
  }
  if (info.size > WORKSPACE_TEXT_LIMIT) {
    throw new GatewayMethodError('NATIVE_SESSION_ERROR', 'File exceeds the 1 MiB viewer limit');
  }
  const bytes = await readRemoteChunks(request, remoteFile, info.size);
  if (bytes.includes(0)) {
    throw new GatewayMethodError('NATIVE_SESSION_ERROR', 'Binary files cannot be displayed');
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (media?.mediaKind === 'svg') {
    return {
      path: displayPath,
      content: text,
      encoding: 'utf8',
      mimeType: media.mimeType,
      mediaKind: 'svg',
      sizeBytes: bytes.length,
      truncated: false,
      totalLines: countLines(text),
    };
  }
  return { path: displayPath, content: text };
}

async function readLocalExternalFile(
  localTarget: string,
  displayPath: string,
): Promise<NativeWorkspaceReadResult> {
  let handle;
  try {
    handle = await open(
      localTarget,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    return await readWorkspaceFileHandle(handle, displayPath, localTarget);
  } catch (error) {
    return mapExternalFsError(error);
  } finally {
    await handle?.close();
  }
}

export async function defaultResolveSession(
  principal: Principal,
  params: Record<string, unknown>,
  allowWorkers: boolean,
): Promise<{
  session: ExternalSessionSummary;
  owner: string;
  revalidate?: () => Promise<void>;
}> {
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
  if (!sessionId) throw new GatewayMethodError('INVALID_PARAMS', 'sessionId must be a string');
  const executionNodeId =
    typeof params.executionNodeId === 'string' && params.executionNodeId.trim()
      ? params.executionNodeId.trim()
      : 'local';

  if (params.worker !== undefined) {
    if (!allowWorkers) {
      throw new GatewayMethodError(
        'AUTH_FORBIDDEN',
        'Native workspace enrollment does not grant worker controls',
      );
    }
    const authorized = await authorizeNativeWorkerHistory(Methods.NATIVE_SESSION_WORKSPACE_READ, {
      ...params,
      sessionId,
      executionNodeId,
    });
    const inspected = (await routeNativeExecution(
      authorized.binding.ownerPrincipalId,
      Methods.NATIVE_SESSION_READ,
      { executionNodeId, sessionId, limit: 1 },
    )) as NativeSessionReadResult;
    const session = inspected.session;
    if (
      !session.workerManaged ||
      session.workerLeaseId !== authorized.binding.leaseId ||
      session.generation !== authorized.binding.generation ||
      ['closed', 'failed', 'closing'].includes(session.state)
    ) {
      throw new GatewayMethodError(
        'NOT_FOUND',
        'Current workspace is unavailable for a closed or transferred worker',
      );
    }
    return {
      session,
      owner: authorized.binding.ownerPrincipalId,
      revalidate: async () => {
        authorized.revalidate();
      },
    };
  }

  const delegated = isStandaloneAdmin(principal);
  const owner = delegated
    ? standaloneOwner(principal, executionNodeId)
    : requireNativeSessionOwner();
  const inspected = (await routeNativeExecution(owner, Methods.NATIVE_SESSION_READ, {
    executionNodeId,
    sessionId,
    limit: 1,
  })) as NativeSessionReadResult;
  if (inspected.session.workerManaged) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      allowWorkers
        ? 'Worker-managed sessions require pinned worker controls'
        : 'Native workspace enrollment does not grant worker access',
    );
  }
  if (delegated && standaloneOwner(principal, executionNodeId) !== owner) {
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'Native target owner changed');
  }
  return {
    session: inspected.session,
    owner,
    revalidate: delegated
      ? async () => {
          if (standaloneOwner(principal, executionNodeId) !== owner) {
            throw new GatewayMethodError('AUTH_FORBIDDEN', 'Native target owner changed');
          }
        }
      : undefined,
  };
}

/**
 * Handler for `native.session.workspace.read` when `allowExternal: true`.
 * Home-relative links in the workspace use its normal read rules.
 */
export async function readExternalNativeWorkspaceFile(
  principal: Principal,
  params: Record<string, unknown>,
  allowWorkers: boolean,
  deps: ExternalWorkspaceDeps = {},
): Promise<NativeWorkspaceReadResult> {
  const rawPath = typeof params.path === 'string' ? params.path : '';
  if (!rawPath.trim()) {
    throw new GatewayMethodError('INVALID_PARAMS', 'External workspace read requires a path');
  }
  const { session, owner, revalidate } = await (deps.resolveSession ?? defaultResolveSession)(
    principal,
    params,
    allowWorkers,
  );
  const target = await normalizeExternalWorkspaceTarget({ session, rawPath, owner, deps });
  const workspace = await homeWorkspaceRelativePath(target, session, deps);
  if (workspace) {
    const read = {
      sessionId: session.id,
      executionNodeId: session.executionNodeId,
      path: workspace.relative,
    };
    const method = Methods.NATIVE_SESSION_WORKSPACE_READ;
    const result =
      session.executionNodeId === 'local' && params.worker === undefined
        ? await readWorkspaceFile(workspace.cwd, workspace.relative).catch(mapExternalFsError)
        : ((await (params.worker === undefined
            ? routeNativeExecution(owner, method, read)
            : routeNativeWorkerRead(method, {
                ...read,
                worker: params.worker,
              }))) as NativeWorkspaceReadResult);
    if (revalidate) await revalidate();
    return result;
  }
  const resolved = await resolveExternalWorkspaceTarget({
    principal,
    session,
    target,
    deps,
  });
  const fileResult = resolved.localTarget
    ? await readLocalExternalFile(resolved.localTarget, resolved.displayPath)
    : await readRemoteExternalFile(resolved.remoteFile!, resolved.displayPath, deps.remoteRequest);
  if (revalidate) await revalidate();
  return {
    ...fileResult,
    path: resolved.displayPath,
    externalSource: resolved.externalSource,
  };
}
