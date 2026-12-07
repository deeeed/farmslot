// methods/native-workspace-file.ts — authenticated HTTP Range streaming for native session workspace media.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

import {
  FILE_TRANSFER_CHUNK_MAX_BYTES,
  FILE_TRANSFER_CHUNK_RPC_TIMEOUT_MS,
  Methods,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeWorkerControlTarget,
  type NodeFsReadChunkResult,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { workspacePath } from '../core/workspace-files.js';
import { getNode } from '../fleet/machine-registry.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { authorizeNativeWorkerHistory } from '../runners/native/worker-history.js';
import { authorizeHttpPrincipal, authorizeHttpRequest, type GatewayAuthRuntime } from '../security/auth.js';
import {
  hasNativeWorkspaceAccess,
  nativeOwnerCanUseWorkers,
  requireNativeSessionOwner,
} from '../security/native-owner.js';
import { isStandaloneAdmin, standaloneOwner } from '../security/native-standalone.js';
import { runWithSessionOriginator } from '../security/work-originator.js';

import {
  byteServingHeaders,
  mimeForPath,
  parseRequestByteRange,
  serveLocalFileWithRange,
} from './filesystem/range-serving.js';
import { serveFile } from './filesystem.js';

export const NATIVE_WORKSPACE_MEDIA_GRANT_PARAM = 'mediaGrant';
const MEDIA_GRANT_LIFETIME_MS = 15 * 60 * 1000;
/** Cap each remote HTTP 206 window to 2 MiB (RFC 9110 §14.2) so open-ended `bytes=0-` plays files of any size. */
export const REMOTE_MEDIA_RANGE_WINDOW_BYTES = 2 * 1024 * 1024;

const MEDIA_SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

export interface NativeWorkspaceMediaGrantClaims {
  principalId: string;
  generation: number;
}

export function createNativeWorkspaceMediaGrants(now = Date.now) {
  const key = randomBytes(32);
  const sign = (url: URL, claims: string) =>
    createHmac('sha256', key).update(`${url.pathname}?${url.searchParams}\n${claims}`).digest();

  return {
    issue(source: URL, principal: Pick<Principal, 'id' | 'generation'>): { url: string } {
      const url = new URL(source);
      url.searchParams.delete('token');
      url.searchParams.delete('password');
      url.searchParams.delete(NATIVE_WORKSPACE_MEDIA_GRANT_PARAM);
      const encodedPrincipal = Buffer.from(principal.id, 'utf8').toString('base64url');
      const claims = `${now() + MEDIA_GRANT_LIFETIME_MS}.${principal.generation ?? 0}.${encodedPrincipal}`;
      const mac = sign(url, claims).toString('base64url');
      url.searchParams.set(NATIVE_WORKSPACE_MEDIA_GRANT_PARAM, `${claims}.${mac}`);
      return { url: `${url.pathname}${url.search}` };
    },

    verify(source: URL): NativeWorkspaceMediaGrantClaims | undefined {
      const url = new URL(source);
      const grants = url.searchParams.getAll(NATIVE_WORKSPACE_MEDIA_GRANT_PARAM);
      if (grants.length !== 1) return undefined;
      const match = /^(\d{1,16})\.(\d{1,10})\.([\w-]{1,256})\.([\w-]{43})$/u.exec(grants[0]!);
      if (!match) return undefined;
      const [, expires, generationRaw, encodedPrincipal, encodedMac] = match;
      if (Number(expires) <= now()) return undefined;
      url.searchParams.delete(NATIVE_WORKSPACE_MEDIA_GRANT_PARAM);
      const mac = Buffer.from(encodedMac!, 'base64url');
      if (mac.toString('base64url') !== encodedMac) return undefined;
      const claims = `${expires}.${generationRaw}.${encodedPrincipal}`;
      if (!timingSafeEqual(sign(url, claims), mac)) return undefined;
      const principalId = Buffer.from(encodedPrincipal!, 'base64url').toString('utf8');
      if (!principalId) return undefined;
      return { principalId, generation: Number(generationRaw) };
    },
  };
}

export const nativeWorkspaceMediaGrants = createNativeWorkspaceMediaGrants();

export function isAllowedNativeWorkspaceMediaMime(mime: string): boolean {
  if (mime === 'image/svg+xml') return false;
  return mime.startsWith('image/') || mime.startsWith('audio/') || mime.startsWith('video/');
}

function validateRelativeMediaPath(rawPath: string): string {
  if (!rawPath || path.isAbsolute(rawPath) || rawPath.includes('\\') || rawPath.includes('\0')) {
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'Path traversal outside workspace is not allowed');
  }
  const parts = rawPath.split('/').filter((part) => part && part !== '.');
  if (parts.length === 0 || parts.some((part) => part === '..' || part.toLowerCase() === '.git')) {
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'Path traversal outside workspace is not allowed');
  }
  return parts.join('/');
}

function parseWorkerTarget(url: URL): NativeWorkerControlTarget | undefined {
  const runId = url.searchParams.get('runId');
  const contextId = url.searchParams.get('contextId');
  const generation = url.searchParams.get('generation');
  const leaseId = url.searchParams.get('leaseId');
  if (!runId && !contextId && !generation && !leaseId) return undefined;
  if (!runId?.trim() || !contextId?.trim() || !generation?.trim() || !leaseId?.trim()) {
    throw new GatewayMethodError('INVALID_PARAMS', 'Incomplete worker target parameters');
  }
  return { runId, contextId, generation, leaseId };
}

export interface NativeWorkspaceFileDeps {
  resolveSession?: (
    principal: Principal,
    params: { sessionId: string; executionNodeId: string; worker?: NativeWorkerControlTarget },
  ) => Promise<Pick<NativeSessionInfo, 'id' | 'cwd' | 'executionNodeId'>>;
  remoteRequest?: (machine: string, method: string, params: unknown) => Promise<unknown>;
  grants?: ReturnType<typeof createNativeWorkspaceMediaGrants>;
}

async function defaultResolveSession(
  principal: Principal,
  params: { sessionId: string; executionNodeId: string; worker?: NativeWorkerControlTarget },
): Promise<Pick<NativeSessionInfo, 'id' | 'cwd' | 'executionNodeId'>> {
  return runWithSessionOriginator(principal, async () => {
    const { sessionId, executionNodeId, worker } = params;
    if (worker) {
      if (!nativeOwnerCanUseWorkers(principal)) {
        throw new GatewayMethodError('AUTH_FORBIDDEN', 'Worker access is not permitted');
      }
      const authorized = await authorizeNativeWorkerHistory(Methods.NATIVE_SESSION_WORKSPACE_READ, {
        sessionId,
        executionNodeId,
        worker,
      });
      const inspected = (await routeNativeExecution(
        authorized.binding.ownerPrincipalId,
        Methods.NATIVE_SESSION_READ,
        { executionNodeId, sessionId, limit: 1 },
      )) as NativeSessionReadResult;
      const session = inspected.session;
      if (
        !session.workerManaged ||
        session.workerLeaseId !== worker.leaseId ||
        session.generation !== worker.generation ||
        ['closed', 'failed', 'closing'].includes(session.state)
      ) {
        throw new GatewayMethodError(
          'NOT_FOUND',
          'Current workspace is unavailable for a closed or transferred worker',
        );
      }
      return session;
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
        'Worker-managed sessions require pinned worker controls',
      );
    }
    return inspected.session;
  });
}

function resolveGrantPrincipal(
  runtime: GatewayAuthRuntime,
  url: URL,
  grants: ReturnType<typeof createNativeWorkspaceMediaGrants>,
): Principal | null {
  const claims = grants.verify(url);
  if (!claims) return null;
  if (runtime.resolver.isSoloMode()) {
    const solo = runtime.resolver.resolveSessionPrincipal({
      authenticated: true,
      clientKind: 'companion',
    });
    return solo.ok && solo.principal.id === claims.principalId ? solo.principal : null;
  }
  runtime.store.ensureFresh();
  const snapshot = runtime.store.snapshot();
  const principal = snapshot.principals.find(
    (record) => record.id === claims.principalId && (record.generation ?? 0) === claims.generation,
  );
  if (!principal || principal.subject.type === 'node') return null;
  const isAdmin = principal.roles.some((r) => r.role === 'admin' && r.scope.kind === 'global');
  if (!isAdmin && !hasNativeWorkspaceAccess(principal, snapshot.principals)) return null;
  return principal;
}

async function authorizeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: GatewayAuthRuntime,
  url: URL,
  grants: ReturnType<typeof createNativeWorkspaceMediaGrants>,
): Promise<Principal | null> {
  if (req.method === 'GET' && url.searchParams.has(NATIVE_WORKSPACE_MEDIA_GRANT_PARAM)) {
    const granted = resolveGrantPrincipal(runtime, url, grants);
    if (granted) return granted;
    res.writeHead(401, { 'Content-Type': 'text/plain', ...MEDIA_SECURITY_HEADERS });
    res.end('Invalid or expired media grant');
    return null;
  }
  return authorizeHttpPrincipal({
    runtime,
    req,
    res,
    resource: 'native-workspace-file',
  });
}

function waitForDrain(res: ServerResponse): Promise<boolean> {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onAbort);
      res.off('error', onAbort);
    };
    const onDrain = () => {
      cleanup();
      resolve(true);
    };
    const onAbort = () => {
      cleanup();
      resolve(false);
    };
    res.once('drain', onDrain);
    res.once('close', onAbort);
    res.once('error', onAbort);
  });
}

async function streamRemoteSlice(
  res: ServerResponse,
  request: (method: string, params: unknown) => Promise<unknown>,
  file: { root: string; relPath: string },
  start: number,
  end: number,
): Promise<void> {
  const params = { root: file.root, relPath: file.relPath, noSymlinks: true };
  let offset = start;
  while (offset <= end) {
    if (res.destroyed || res.writableEnded) return;
    const requested = Math.min(FILE_TRANSFER_CHUNK_MAX_BYTES, end - offset + 1);
    const chunk = (await request('fs.readChunk', {
      ...params,
      offset,
      length: requested,
    })) as NodeFsReadChunkResult;
    const bytes = Buffer.from(chunk.content, 'base64');
    if (chunk.offset !== offset || chunk.bytesRead !== requested || bytes.length !== requested) {
      throw new Error('Remote file changed or returned an incomplete chunk');
    }
    if (!res.write(bytes) && !(await waitForDrain(res))) return;
    offset += requested;
  }
  if (!res.destroyed && !res.writableEnded) res.end();
}

async function serveRemoteMedia(
  req: IncomingMessage,
  res: ServerResponse,
  file: { machine: string; root: string; relPath: string },
  mime: string,
  remoteRequest?: (machine: string, method: string, params: unknown) => Promise<unknown>,
): Promise<void> {
  const node = remoteRequest ? undefined : getNode(file.machine);
  if (!remoteRequest && !node) {
    throw new GatewayMethodError('NATIVE_SOURCE_UNAVAILABLE', `Node ${file.machine} is offline`);
  }
  const request = (method: string, params: unknown) =>
    remoteRequest
      ? remoteRequest(file.machine, method, params)
      : sendNodeRequest(node!, method, params, { timeout: FILE_TRANSFER_CHUNK_RPC_TIMEOUT_MS });
  const statInfo = (await request('fs.stat', {
    root: file.root,
    relPath: file.relPath,
    noSymlinks: true,
  })) as { size: number; isFile?: boolean };
  if (statInfo.isFile === false) {
    res.writeHead(400, { 'Content-Type': 'text/plain', ...MEDIA_SECURITY_HEADERS });
    res.end('Select a regular file');
    return;
  }
  const size = statInfo.size;
  const range = parseRequestByteRange(req, size);
  if (range === 'unsatisfiable') {
    res.writeHead(416, {
      'Content-Type': 'text/plain',
      'Content-Range': `bytes */${size}`,
      'Accept-Ranges': 'bytes',
      ...MEDIA_SECURITY_HEADERS,
    });
    res.end('Requested Range Not Satisfiable');
    return;
  }
  if (range) {
    const clampedEnd = Math.min(range.end, range.start + REMOTE_MEDIA_RANGE_WINDOW_BYTES - 1);
    const length = clampedEnd - range.start + 1;
    res.writeHead(206, {
      ...byteServingHeaders(mime, length),
      ...MEDIA_SECURITY_HEADERS,
      'Content-Range': `bytes ${range.start}-${clampedEnd}/${size}`,
    });
    await streamRemoteSlice(res, request, file, range.start, clampedEnd);
    return;
  }
  res.writeHead(200, {
    ...byteServingHeaders(mime, size),
    ...MEDIA_SECURITY_HEADERS,
  });
  if (size === 0) {
    res.end();
    return;
  }
  await streamRemoteSlice(res, request, file, 0, size - 1);
}

function sendErrorResponse(res: ServerResponse, error: unknown): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (error instanceof GatewayMethodError) {
    const status =
      error.code === 'AUTH_FORBIDDEN'
        ? 403
        : error.code === 'INVALID_PARAMS'
          ? 400
          : error.code === 'NOT_FOUND'
            ? 404
            : error.code === 'NATIVE_SOURCE_UNAVAILABLE'
              ? 503
              : 400;
    res.writeHead(status, { 'Content-Type': 'text/plain', ...MEDIA_SECURITY_HEADERS });
    res.end(error.message);
    return;
  }
  const errno = error as NodeJS.ErrnoException;
  const message = errno.message || String(error);
  if (errno.code === 'EACCES' || errno.code === 'ELOOP' || errno.code === 'AUTH_FORBIDDEN') {
    res.writeHead(403, { 'Content-Type': 'text/plain', ...MEDIA_SECURITY_HEADERS });
    res.end(message);
    return;
  }
  if (errno.code === 'ENOENT') {
    res.writeHead(404, { 'Content-Type': 'text/plain', ...MEDIA_SECURITY_HEADERS });
    res.end('File not found');
    return;
  }
  res.writeHead(500, { 'Content-Type': 'text/plain', ...MEDIA_SECURITY_HEADERS });
  res.end('Internal error');
}

export async function serveNativeWorkspaceFileRequest(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: GatewayAuthRuntime,
  deps: NativeWorkspaceFileDeps = {},
): Promise<void> {
  try {
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.writeHead(405, {
        Allow: 'GET, POST',
        'Content-Type': 'text/plain',
        ...MEDIA_SECURITY_HEADERS,
      });
      res.end('Method not allowed');
      return;
    }
    const url = new URL(req.url!, `http://${req.headers.host || '127.0.0.1'}`);
    const grants = deps.grants ?? nativeWorkspaceMediaGrants;
    const principal = await authorizeRequest(req, res, runtime, url, grants);
    if (!principal) return;

    const sessionId = url.searchParams.get('sessionId')?.trim() ?? '';
    const rawPath = url.searchParams.get('path') ?? '';
    const executionNodeId = url.searchParams.get('executionNodeId')?.trim() || 'local';
    if (!sessionId || !rawPath) {
      res.writeHead(400, { 'Content-Type': 'text/plain', ...MEDIA_SECURITY_HEADERS });
      res.end('Missing sessionId or path');
      return;
    }

    const normalizedPath = validateRelativeMediaPath(rawPath);
    const mime = mimeForPath(normalizedPath);
    if (!isAllowedNativeWorkspaceMediaMime(mime)) {
      res.writeHead(415, { 'Content-Type': 'text/plain', ...MEDIA_SECURITY_HEADERS });
      res.end('Unsupported media type');
      return;
    }

    const worker = parseWorkerTarget(url);
    const resolveSession = deps.resolveSession ?? defaultResolveSession;
    const session = await resolveSession(principal, { sessionId, executionNodeId, worker });

    if (req.method === 'POST') {
      const grant = grants.issue(url, principal);
      res.writeHead(201, {
        'Content-Type': 'application/json; charset=utf-8',
        ...MEDIA_SECURITY_HEADERS,
      });
      res.end(JSON.stringify(grant));
      return;
    }

    if (session.executionNodeId === 'local') {
      const target = await workspacePath(session.cwd, normalizedPath);
      const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
      let stats;
      try {
        stats = await handle.stat();
      } catch (statError) {
        await handle.close();
        throw statError;
      }
      if (!stats.isFile()) {
        await handle.close();
        res.writeHead(400, { 'Content-Type': 'text/plain', ...MEDIA_SECURITY_HEADERS });
        res.end('Select a regular file');
        return;
      }
      serveLocalFileWithRange(
        req,
        res,
        handle,
        mime,
        stats.size,
        'private, no-store',
        { 'X-Content-Type-Options': 'nosniff' },
      );
      return;
    }

    const remoteRoot = session.cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    await serveRemoteMedia(
      req,
      res,
      { machine: session.executionNodeId, root: remoteRoot, relPath: normalizedPath },
      mime,
      deps.remoteRequest,
    );
  } catch (error) {
    sendErrorResponse(res, error);
  }
}

export function tryDispatchWorkspaceHttpFile(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: GatewayAuthRuntime,
  recordRoute: (route: 'http.file' | 'http.native-workspace-file') => void,
  serveHttp: (resource: 'file' | 'native-workspace-file', serve: () => Promise<void>) => void,
): boolean {
  if (req.url?.startsWith('/api/file?')) {
    recordRoute('http.file');
    serveHttp('file', async () => {
      if (await authorizeHttpRequest({ runtime, req, res, resource: 'file' })) {
        await serveFile(req, res);
      }
    });
    return true;
  }
  if (req.url?.startsWith('/api/native-workspace-file?')) {
    recordRoute('http.native-workspace-file');
    serveHttp('native-workspace-file', () => serveNativeWorkspaceFileRequest(req, res, runtime));
    return true;
  }
  return false;
}
