import { readdir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import type {
  NativeNodeListDirEntry,
  NativeNodeListDirResult,
  Principal,
} from '@farmslot/protocol';

import { loadSlotVars, type RawPoolJson } from '../core/config.js';
import { farmslotRoot } from '../core/index.js';
import { GatewayMethodError } from '../core/method-error.js';
import {
  type MachinePoolSnapshot,
  readMachinePoolSnapshot,
} from '../fleet/machine-pool-snapshot.js';
import { type ConnectedNode, getNode } from '../fleet/machine-registry.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';
import { nativeSessionManager } from '../runners/native/manager.js';
import { resolveNativeExecutionNode } from '../runners/native/node.js';
import { readCredentialStoreSnapshot } from '../security/credential-store.js';
import { nativeOwnerAssignedMachines } from '../security/native-node.js';
import { ownsLocalNativeProfile, requireNativeSessionOwner } from '../security/native-owner.js';
import { isStandaloneAdmin, standaloneOwner } from '../security/native-standalone.js';

import {
  addUniquePath,
  isPathWithinAnyRoot,
  normalizeNodeDirectoryPath,
  resolveNodeAllowedRoots,
  shouldExposeChildDir,
} from './native-node-dir-roots.js';

export {
  isPathWithinAnyRoot,
  isPathWithinRoot,
  normalizeNodeDirectoryPath,
  resolveNodeAllowedRoots,
  type ResolveNodeAllowedRootsInput,
  shouldExposeChildDir,
} from './native-node-dir-roots.js';

export const NATIVE_NODE_LIST_DIR_LIMIT = 200;

export interface NativeNodeDirFsAdapter {
  realpath(targetPath: string): Promise<string>;
  listChildDirs(
    dirPath: string,
    allowedRoots: readonly string[],
  ): Promise<NativeNodeListDirEntry[]>;
}

export interface NativeNodeListDirDeps {
  resolveTarget?: (
    executionNodeId: string,
    actingPrincipal: Principal,
  ) => Promise<{
    allowedRoots: string[];
    homeDirectory?: string;
    fs: NativeNodeDirFsAdapter;
    revalidate?: () => void;
  }>;
}

function mapFsError(error: unknown): never {
  if (error instanceof GatewayMethodError) throw error;
  const errno = error as NodeJS.ErrnoException;
  if (errno?.code === 'ENOENT' || errno?.code === 'ENOTDIR') {
    throw new GatewayMethodError('NOT_FOUND', 'Directory not found');
  }
  if (errno?.code === 'EACCES' || errno?.code === 'EPERM' || errno?.code === 'ELOOP') {
    throw new GatewayMethodError('AUTH_FORBIDDEN', errno.message || 'Directory access denied');
  }
  throw new GatewayMethodError(
    'NATIVE_SESSION_ERROR',
    error instanceof Error ? error.message : String(error),
  );
}

function createLocalDirFsAdapter(): NativeNodeDirFsAdapter {
  return {
    realpath: (targetPath) => realpath(targetPath),
    async listChildDirs(dirPath, allowedRoots) {
      const dirents = await readdir(dirPath, { withFileTypes: true });
      const entries: NativeNodeListDirEntry[] = [];
      for (const entry of dirents) {
        if (!shouldExposeChildDir(entry.name)) continue;
        const fullPath = join(dirPath, entry.name);
        if (entry.isDirectory()) {
          entries.push({ name: entry.name, path: fullPath, directory: true });
          continue;
        }
        if (!entry.isSymbolicLink()) continue;
        try {
          const info = await stat(fullPath);
          if (!info.isDirectory()) continue;
          const resolvedChild = await realpath(fullPath);
          if (isPathWithinAnyRoot(resolvedChild, allowedRoots)) {
            entries.push({ name: entry.name, path: resolvedChild, directory: true });
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'ELOOP') {
            throw error;
          }
        }
      }
      return entries;
    },
  };
}

function createRemoteDirFsAdapter(node: ConnectedNode): NativeNodeDirFsAdapter {
  return {
    async realpath(targetPath) {
      const result = (await sendNodeRequest(
        node,
        'fs.realpath',
        { root: targetPath, relPath: '.' },
        { timeout: 5_000, requireSameConnection: true },
      )) as { path?: string };
      if (!result || typeof result.path !== 'string' || !isAbsolute(result.path)) {
        throw new GatewayMethodError('NATIVE_SOURCE_UNAVAILABLE', 'Node did not report realpath');
      }
      return resolve(result.path);
    },
    async listChildDirs(dirPath) {
      const result = (await sendNodeRequest(
        node,
        'fs.list',
        { root: dirPath, relPath: '.' },
        { timeout: 5_000, requireSameConnection: true },
      )) as { entries?: Array<{ name?: string; type?: string }> };
      const entries: NativeNodeListDirEntry[] = [];
      for (const item of Array.isArray(result?.entries) ? result.entries : []) {
        if (item?.type !== 'directory' || typeof item.name !== 'string') continue;
        if (!shouldExposeChildDir(item.name)) continue;
        entries.push({ name: item.name, path: join(dirPath, item.name), directory: true });
      }
      return entries;
    },
  };
}

async function collectNodePoolInfo(
  snapshot: MachinePoolSnapshot,
  executionNodeId: string,
  homeDirectory: string | undefined,
  includeFarmslotRoot: boolean,
): Promise<{ pools: RawPoolJson[]; repoPaths: string[] }> {
  const machines = (
    executionNodeId === 'local' ? snapshot.localMachines : [executionNodeId]
  ).filter((candidate) => snapshot.resolvedByMachine.get(candidate)?.ok);
  const poolEntries = machines.flatMap(
    (candidate) => snapshot.entriesByMachine.get(candidate) ?? [],
  );
  const pools = poolEntries.map((entry) => entry.pool);
  const repoPaths: string[] = [];
  if (includeFarmslotRoot) repoPaths.push(farmslotRoot());
  for (const { pool } of poolEntries) {
    for (const slot of Array.isArray(pool.slots) ? pool.slots : []) {
      if (!slot.repo) continue;
      const vars = await loadSlotVars(slot.id, snapshot.poolBySlot.get(slot.id) ?? []);
      const candidate =
        slot.repo === '~' || slot.repo.startsWith('~/')
          ? (normalizeNodeDirectoryPath(slot.repo, homeDirectory) ?? vars.remoteRepo)
          : vars.remoteRepo;
      if (candidate) repoPaths.push(candidate);
    }
  }
  return { pools, repoPaths };
}

async function resolveRemoteHomeDirectory(
  node: ConnectedNode,
  owner: string,
  requireMetadata: boolean,
): Promise<string | undefined> {
  try {
    const meta = (await sendNodeRequest(
      node,
      'native.session.metadata',
      { owner },
      { timeout: 5_000, requireSameConnection: true },
    )) as { homeDirectory?: string };
    if (typeof meta?.homeDirectory === 'string' && isAbsolute(meta.homeDirectory)) {
      return resolve(meta.homeDirectory);
    }
  } catch (error) {
    if (requireMetadata) {
      throw new GatewayMethodError(
        'NATIVE_SOURCE_UNAVAILABLE',
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  if (requireMetadata) return undefined;
  try {
    const resolved = (await sendNodeRequest(
      node,
      'fs.realpath',
      { root: '~', relPath: '.' },
      { timeout: 5_000, requireSameConnection: true },
    )) as { path?: string };
    if (typeof resolved?.path === 'string' && isAbsolute(resolved.path)) {
      return resolve(resolved.path);
    }
  } catch (error) {
    console.debug(
      '[native-node-dir] remote home lookup unavailable:',
      error instanceof Error ? error.message : String(error),
    );
  }
  return undefined;
}

async function defaultResolveTarget(executionNodeId: string, actingPrincipal: Principal) {
  const snapshot = readMachinePoolSnapshot();
  if (isStandaloneAdmin(actingPrincipal)) {
    const owner = standaloneOwner(actingPrincipal, executionNodeId);
    const node =
      executionNodeId === 'local' ? undefined : resolveNativeExecutionNode(owner, executionNodeId);
    const homeDirectory = node
      ? await resolveRemoteHomeDirectory(node, owner, true)
      : nativeSessionManager.metadata().homeDirectory;
    const { pools, repoPaths } = await collectNodePoolInfo(
      snapshot,
      executionNodeId,
      homeDirectory,
      executionNodeId === 'local',
    );
    const revalidate = () => {
      if (
        standaloneOwner(actingPrincipal, executionNodeId) !== owner ||
        (node && resolveNativeExecutionNode(owner, executionNodeId) !== node)
      ) {
        throw new GatewayMethodError(
          'NATIVE_SOURCE_UNAVAILABLE',
          'Execution node changed while listing directory',
        );
      }
    };
    revalidate();
    return {
      allowedRoots: resolveNodeAllowedRoots({
        pools,
        repoPaths,
        homeDirectory,
        includeHome: true,
      }),
      homeDirectory,
      fs: node ? createRemoteDirFsAdapter(node) : createLocalDirFsAdapter(),
      revalidate,
    };
  }

  const owner = requireNativeSessionOwner();
  if (executionNodeId === 'local') {
    if (!ownsLocalNativeProfile(owner)) {
      throw new GatewayMethodError(
        'AUTH_FORBIDDEN',
        'Local execution node is not authorized for this principal',
      );
    }
    const homeDirectory = nativeSessionManager.metadata().homeDirectory;
    const { pools, repoPaths } = await collectNodePoolInfo(snapshot, 'local', homeDirectory, true);
    return {
      allowedRoots: resolveNodeAllowedRoots({
        pools,
        repoPaths,
        homeDirectory,
        includeHome: true,
      }),
      homeDirectory,
      fs: createLocalDirFsAdapter(),
    };
  }

  const assigned = nativeOwnerAssignedMachines(readCredentialStoreSnapshot().principals, owner);
  const node = getNode(executionNodeId);
  if (
    !assigned.has(executionNodeId) ||
    node?.nativeSessions?.ownerPrincipalId !== owner ||
    !node.nativeAuthority?.valid()
  ) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      `Execution node ${executionNodeId} is not authorized for this principal`,
    );
  }
  const homeDirectory = await resolveRemoteHomeDirectory(node, owner, false);
  const { pools, repoPaths } = await collectNodePoolInfo(
    snapshot,
    executionNodeId,
    homeDirectory,
    false,
  );
  return {
    allowedRoots: resolveNodeAllowedRoots({
      pools,
      repoPaths,
      homeDirectory,
      includeHome: Boolean(homeDirectory),
    }),
    homeDirectory,
    fs: createRemoteDirFsAdapter(node),
  };
}

function parseListDirParams(params: Record<string, unknown>): {
  executionNodeId: string;
  requestedPath?: string;
} {
  let executionNodeId = 'local';
  if (params.executionNodeId !== undefined) {
    if (typeof params.executionNodeId !== 'string' || !params.executionNodeId.trim()) {
      throw new GatewayMethodError('INVALID_PARAMS', 'executionNodeId must be a non-empty string');
    }
    executionNodeId = params.executionNodeId.trim();
  }
  let requestedPath: string | undefined;
  if (params.path !== undefined) {
    if (typeof params.path !== 'string' || !params.path.trim() || params.path.includes('\0')) {
      throw new GatewayMethodError('INVALID_PARAMS', 'path must be a non-empty string');
    }
    requestedPath = params.path.trim();
  }
  return { executionNodeId, requestedPath };
}

async function resolveRealAllowedRoots(
  roots: readonly string[],
  fsAdapter: NativeNodeDirFsAdapter,
): Promise<string[]> {
  const realRoots: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    try {
      addUniquePath(realRoots, seen, resolve(await fsAdapter.realpath(root)));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      mapFsError(error);
    }
  }
  return realRoots;
}

export async function nativeNodeListDir(
  params: Record<string, unknown>,
  actingPrincipal: Principal,
  deps: NativeNodeListDirDeps = {},
): Promise<NativeNodeListDirResult> {
  const { executionNodeId, requestedPath } = parseListDirParams(params);
  const resolved = await (deps.resolveTarget ?? defaultResolveTarget)(
    executionNodeId,
    actingPrincipal,
  );
  if (resolved.allowedRoots.length === 0) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'No authorized directory roots are configured for this node',
    );
  }

  let lexicalTarget: string;
  if (requestedPath === undefined) {
    lexicalTarget = resolved.allowedRoots[0]!;
  } else {
    const normalized = normalizeNodeDirectoryPath(requestedPath, resolved.homeDirectory);
    if (!normalized) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        requestedPath.startsWith('~')
          ? 'Home directory is unknown for this node; pass an absolute path'
          : 'path must be an absolute path',
      );
    }
    lexicalTarget = normalized;
  }

  // Fail closed before touching the filesystem so outside paths never leak existence.
  if (!isPathWithinAnyRoot(lexicalTarget, resolved.allowedRoots)) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Requested path is outside authorized node roots',
    );
  }

  const realAllowedRoots = await resolveRealAllowedRoots(resolved.allowedRoots, resolved.fs);
  if (realAllowedRoots.length === 0) {
    throw new GatewayMethodError('NOT_FOUND', 'No authorized directory roots exist on this node');
  }

  let realTarget: string;
  try {
    realTarget = resolve(await resolved.fs.realpath(lexicalTarget));
  } catch (error) {
    mapFsError(error);
  }

  if (!isPathWithinAnyRoot(realTarget, realAllowedRoots)) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Requested path resolves outside authorized node roots',
    );
  }

  let rawEntries: NativeNodeListDirEntry[];
  try {
    rawEntries = await resolved.fs.listChildDirs(realTarget, realAllowedRoots);
  } catch (error) {
    mapFsError(error);
  }

  resolved.revalidate?.();
  rawEntries.sort((a, b) => a.name.localeCompare(b.name));
  const truncated = rawEntries.length > NATIVE_NODE_LIST_DIR_LIMIT;
  const entries = truncated ? rawEntries.slice(0, NATIVE_NODE_LIST_DIR_LIMIT) : rawEntries;
  const candidateParent = dirname(realTarget);
  const parentPath =
    candidateParent !== realTarget && isPathWithinAnyRoot(candidateParent, realAllowedRoots)
      ? candidateParent
      : null;

  return {
    executionNodeId,
    path: realTarget,
    parentPath,
    allowedRoots: realAllowedRoots,
    entries,
    truncated,
  };
}
