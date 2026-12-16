import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import {
  FILE_TRANSFER_CHUNK_RPC_TIMEOUT_MS,
  type NativeSessionInfo,
  type NativeWorkspaceExternalSource,
  type Principal,
} from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { GatewayMethodError } from '../core/method-error.js';
import { workspacePath } from '../core/workspace-files.js';
import { readMachinePoolSnapshot } from '../fleet/machine-pool-snapshot.js';
import { getNode } from '../fleet/machine-registry.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';
import { nativeSessionManager } from '../runners/native/manager.js';
import { resolveNativeExecutionNode } from '../runners/native/node.js';
import { isAdminPrincipal } from '../security/authorization.js';
import {
  checkExternalFileDenylist,
  checkExternalFilePathAndRealpath,
  normalizeExternalPath,
} from '../security/external-file-denylist.js';
import { readExternalFileSettings } from '../security/external-file-settings.js';

export interface RegisteredSlotRoot {
  slotId: string;
  root: string;
}

export interface ExternalWorkspaceResolution {
  displayPath: string;
  localTarget?: string;
  remoteFile?: { machine: string; root: string; relPath: string };
  externalSource: NativeWorkspaceExternalSource;
}

export type ExternalSessionSummary = Pick<
  NativeSessionInfo,
  'id' | 'cwd' | 'executionNodeId' | 'approvalMode' | 'workerManaged'
>;

export interface ExternalWorkspaceDeps {
  listSlotRoots?: (executionNodeId: string, homeDir?: string) => Promise<RegisteredSlotRoot[]>;
  resolveHomeDir?: (executionNodeId: string, owner?: string) => Promise<string | undefined>;
  remoteRequest?: (machine: string, method: string, params: unknown) => Promise<unknown>;
  readExternalFileSettings?: typeof readExternalFileSettings;
  resolveSession?: (
    principal: Principal,
    params: Record<string, unknown>,
    allowWorkers: boolean,
  ) => Promise<{
    session: ExternalSessionSummary;
    owner: string;
    revalidate?: () => Promise<void>;
  }>;
}

const NON_ADMIN_EXTERNAL_MSG =
  'External file preview outside registered slots requires admin authority and a Bypass / yolo session.';
const NON_BYPASS_EXTERNAL_MSG =
  'Switch session to Bypass / yolo mode (or open a file inside this workspace or a registered slot) to preview external files.';
const OUTSIDE_ALLOWLIST_MSG =
  'External preview requires an allowed folder. Add the folder in Settings under External file folders, or open a file inside a registered slot.';

export function mapExternalFsError(error: unknown): never {
  if (error instanceof GatewayMethodError) throw error;
  const errno = error as NodeJS.ErrnoException;
  const code = errno?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    throw new GatewayMethodError('NOT_FOUND', 'File not found');
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP' || code === 'AUTH_FORBIDDEN') {
    throw new GatewayMethodError('AUTH_FORBIDDEN', errno.message || 'Access denied');
  }
  throw new GatewayMethodError(
    'NATIVE_SESSION_ERROR',
    error instanceof Error ? error.message : String(error),
  );
}

export function createExternalRemoteRequester(
  machine: string,
  remoteRequest?: (machine: string, method: string, params: unknown) => Promise<unknown>,
) {
  const node = remoteRequest ? undefined : getNode(machine);
  if (!remoteRequest && !node) {
    throw new GatewayMethodError('NATIVE_SOURCE_UNAVAILABLE', `Node ${machine} is offline`);
  }
  return (method: string, params: unknown) =>
    remoteRequest
      ? remoteRequest(machine, method, params)
      : sendNodeRequest(node!, method, params, { timeout: FILE_TRANSFER_CHUNK_RPC_TIMEOUT_MS });
}

export async function defaultResolveHomeDir(
  executionNodeId: string,
  owner?: string,
): Promise<string | undefined> {
  if (executionNodeId === 'local') {
    return nativeSessionManager.metadata().homeDirectory || homedir();
  }
  const node = owner
    ? resolveNativeExecutionNode(owner, executionNodeId)
    : getNode(executionNodeId);
  if (!node) return undefined;
  try {
    const meta = (await sendNodeRequest(
      node,
      'native.session.metadata',
      { owner: owner ?? node.nativeSessions?.ownerPrincipalId },
      { timeout: 5_000, requireSameConnection: true },
    )) as { homeDirectory?: string };
    if (typeof meta?.homeDirectory === 'string' && meta.homeDirectory.startsWith('/')) {
      return meta.homeDirectory;
    }
  } catch (error) {
    // Fall back to fs.realpath on ~ for nodes that do not expose native metadata.
    console.debug(
      '[native-workspace-external] native.session.metadata unavailable, falling back to fs.realpath:',
      error instanceof Error ? error.message : String(error),
    );
  }
  try {
    const resolved = (await sendNodeRequest(
      node,
      'fs.realpath',
      { root: '~', relPath: '.' },
      { timeout: 5_000 },
    )) as { path?: string };
    if (typeof resolved?.path === 'string' && resolved.path.startsWith('/')) {
      return resolved.path;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function listRegisteredSlotRootsForNode(
  executionNodeId: string,
  homeDir?: string,
): Promise<RegisteredSlotRoot[]> {
  const snapshot = readMachinePoolSnapshot();
  const machines =
    executionNodeId === 'local'
      ? snapshot.localMachines.filter((m) => snapshot.resolvedByMachine.get(m)?.ok)
      : snapshot.resolvedByMachine.get(executionNodeId)?.ok
        ? [executionNodeId]
        : [];
  const results: RegisteredSlotRoot[] = [];
  const seen = new Set<string>();
  for (const machine of machines) {
    for (const { pool } of snapshot.entriesByMachine.get(machine) ?? []) {
      for (const slot of Array.isArray(pool.slots) ? pool.slots : []) {
        if (!slot.id || !slot.repo || seen.has(slot.id)) continue;
        seen.add(slot.id);
        const vars = await loadSlotVars(slot.id, snapshot.poolBySlot.get(slot.id) ?? []);
        const rawRoot = slot.repo.startsWith('~') ? slot.repo : vars.remoteRepo;
        const normalized = normalizeExternalPath(rawRoot, homeDir);
        if (normalized) {
          results.push({ slotId: slot.id, root: normalized });
        }
      }
    }
  }
  return results.sort((a, b) => b.root.length - a.root.length);
}

function relativeInsideRoot(root: string, target: string): string | null {
  const rel = path.posix.relative(root, target);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

/** Like `relativeInsideRoot`, but the root itself is `.`: a link to a root lists that folder. */
function relativeWithinRoot(root: string, target: string): string | null {
  return target === root ? '.' : relativeInsideRoot(root, target);
}

async function tryResolveLocalSlotMatch(
  normalizedPath: string,
  slots: readonly RegisteredSlotRoot[],
): Promise<ExternalWorkspaceResolution | null> {
  for (const slot of slots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = await realpath(slot.root);
    } catch {
      continue;
    }
    const rel =
      relativeWithinRoot(slot.root, normalizedPath) ??
      relativeWithinRoot(canonicalRoot, normalizedPath);
    if (!rel) continue;
    try {
      const target = await workspacePath(canonicalRoot, rel);
      return {
        displayPath: target,
        localTarget: target,
        externalSource: { kind: 'slot', label: slot.slotId, root: canonicalRoot },
      };
    } catch (error) {
      return mapExternalFsError(error);
    }
  }
  return null;
}

function tryResolveRemoteSlotMatch(
  machine: string,
  normalizedPath: string,
  slots: readonly RegisteredSlotRoot[],
): ExternalWorkspaceResolution | null {
  for (const slot of slots) {
    const rel = relativeWithinRoot(slot.root, normalizedPath);
    if (!rel) continue;
    const parts = rel.split('/').filter((part) => part && part !== '.');
    if (parts.some((part) => part === '..' || part.toLowerCase() === '.git')) {
      throw new GatewayMethodError('AUTH_FORBIDDEN', 'Path outside slot workspace is not allowed');
    }
    return {
      displayPath: normalizedPath,
      remoteFile: { machine, root: slot.root, relPath: parts.join('/') || '.' },
      externalSource: { kind: 'slot', label: slot.slotId, root: slot.root },
    };
  }
  return null;
}

async function resolveCanonicalExternalPath(
  executionNodeId: string,
  normalizedPath: string,
  remoteRequest?: (machine: string, method: string, params: unknown) => Promise<unknown>,
): Promise<string> {
  if (executionNodeId === 'local') {
    try {
      return await realpath(normalizedPath);
    } catch (error) {
      return mapExternalFsError(error);
    }
  }
  const request = createExternalRemoteRequester(executionNodeId, remoteRequest);
  try {
    const resolved = (await request('fs.realpath', {
      root: '/',
      relPath: normalizedPath.slice(1) || '.',
    })) as { path?: string };
    if (!resolved?.path || !resolved.path.startsWith('/')) {
      throw new GatewayMethodError('NOT_FOUND', 'File not found');
    }
    return resolved.path;
  } catch (error) {
    return mapExternalFsError(error);
  }
}

interface ExternalRoot {
  configured: string;
  canonical: string;
  blockedReason?: string;
}

export function matchingExternalRootPath(root: ExternalRoot, target: string): string | null {
  const { configured, canonical } = root;
  const paths =
    configured.length > canonical.length ? [configured, canonical] : [canonical, configured];
  for (const prefix of paths) {
    if (target === prefix || relativeInsideRoot(prefix, target)) return prefix;
  }
  return null;
}

export async function canonicalExternalRoots(
  executionNodeId: string,
  homeDir: string | undefined,
  deps: ExternalWorkspaceDeps,
): Promise<ExternalRoot[]> {
  const settings = await (deps.readExternalFileSettings ?? readExternalFileSettings)();
  const roots = await Promise.all(
    settings.externalFileAllowlistRoots.map(async (root) => {
      const configured = normalizeExternalPath(root, homeDir);
      if (!configured) return null;
      const lexical = checkExternalFileDenylist(configured, { homeDir });
      if (lexical.blocked) {
        return {
          configured,
          canonical: configured,
          blockedReason: lexical.reason ?? 'sensitive folder',
        };
      }
      try {
        const canonical = await resolveCanonicalExternalPath(
          executionNodeId,
          configured,
          deps.remoteRequest,
        );
        const denial = checkExternalFileDenylist(canonical, { homeDir });
        return {
          configured,
          canonical,
          ...(denial.blocked ? { blockedReason: denial.reason ?? 'sensitive folder' } : {}),
        };
      } catch (error) {
        // A shared setting may name a directory that is absent or inaccessible on this node.
        if (
          error instanceof GatewayMethodError &&
          (error.code === 'NOT_FOUND' || error.code === 'AUTH_FORBIDDEN')
        )
          return null;
        throw error;
      }
    }),
  );
  return roots.filter((root) => root !== null);
}

async function resolveLayer2ExternalTarget(params: {
  principal: Principal;
  session: ExternalSessionSummary;
  normalizedPath: string;
  homeDir?: string;
  deps: ExternalWorkspaceDeps;
}): Promise<ExternalWorkspaceResolution> {
  const { principal, session, normalizedPath, homeDir, deps } = params;
  if (!isAdminPrincipal(principal)) {
    throw new GatewayMethodError('AUTH_FORBIDDEN', NON_ADMIN_EXTERNAL_MSG);
  }
  if (session.approvalMode !== 'bypass') {
    throw new GatewayMethodError('AUTH_FORBIDDEN', NON_BYPASS_EXTERNAL_MSG);
  }
  if (normalizedPath === '/') {
    throw new GatewayMethodError('INVALID_PARAMS', 'Select a regular file');
  }
  const lexical = checkExternalFileDenylist(normalizedPath, { homeDir });
  if (lexical.blocked) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      `Path is blocked by sensitive-file protection (${lexical.reason})`,
    );
  }
  const roots = (await canonicalExternalRoots(session.executionNodeId, homeDir, deps)).filter(
    (root) => matchingExternalRootPath(root, normalizedPath),
  );
  if (roots.length === 0) throw new GatewayMethodError('AUTH_FORBIDDEN', OUTSIDE_ALLOWLIST_MSG);
  const blocked = roots.find((root) => root.blockedReason);
  if (blocked && roots.every((root) => root.blockedReason)) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      `Path is blocked by sensitive-file protection (${blocked.blockedReason})`,
    );
  }
  const canonicalPath = await resolveCanonicalExternalPath(
    session.executionNodeId,
    normalizedPath,
    deps.remoteRequest,
  );
  const canonical = checkExternalFilePathAndRealpath(normalizedPath, canonicalPath, { homeDir });
  if (canonical.blocked) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      `Path is blocked by sensitive-file protection (${canonical.reason})`,
    );
  }
  if (
    !roots.some((root) => !root.blockedReason && relativeWithinRoot(root.canonical, canonicalPath))
  ) {
    throw new GatewayMethodError('AUTH_FORBIDDEN', OUTSIDE_ALLOWLIST_MSG);
  }
  // Check the entire canonical path for symlinks again at read time, including the allowed root.
  const relPath = canonicalPath.slice(1);
  if (session.executionNodeId === 'local') {
    const localTarget = await workspacePath('/', relPath).catch(mapExternalFsError);
    return {
      displayPath: canonicalPath,
      localTarget,
      externalSource: { kind: 'external', label: 'External file' },
    };
  }
  return {
    displayPath: canonicalPath,
    remoteFile: {
      machine: session.executionNodeId,
      root: '/',
      relPath,
    },
    externalSource: { kind: 'external', label: 'External file' },
  };
}

export async function normalizeExternalWorkspaceTarget(params: {
  session: ExternalSessionSummary;
  rawPath: string;
  owner?: string;
  deps?: ExternalWorkspaceDeps;
}) {
  const { session, rawPath, owner, deps = {} } = params;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) {
    throw new GatewayMethodError('INVALID_PARAMS', 'Invalid external file path');
  }
  if (!trimmed.startsWith('/') && !trimmed.startsWith('~/') && trimmed !== '~') {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'External path must be absolute or home-relative',
    );
  }
  const homeDir = await (deps.resolveHomeDir ?? defaultResolveHomeDir)(
    session.executionNodeId,
    owner,
  );
  const normalizedPath = normalizeExternalPath(trimmed, homeDir);
  if (!normalizedPath) {
    throw new GatewayMethodError('INVALID_PARAMS', 'Unable to resolve external file path');
  }
  return { normalizedPath, homeDir, homeRelative: trimmed.startsWith('~/') };
}

type NormalizedExternalTarget = Awaited<ReturnType<typeof normalizeExternalWorkspaceTarget>>;

export async function homeWorkspaceRelativePath(
  target: NormalizedExternalTarget,
  session: ExternalSessionSummary,
  deps: ExternalWorkspaceDeps,
): Promise<{ cwd: string; relative: string } | null> {
  if (!target.homeRelative) return null;
  const cwd = normalizeExternalPath(session.cwd, target.homeDir);
  if (!cwd) return null;
  const relative = relativeInsideRoot(cwd, target.normalizedPath);
  if (relative) return { cwd, relative };
  try {
    const canonical = await resolveCanonicalExternalPath(
      session.executionNodeId,
      cwd,
      deps.remoteRequest,
    );
    const canonicalRelative = relativeInsideRoot(canonical, target.normalizedPath);
    return canonicalRelative ? { cwd, relative: canonicalRelative } : null;
  } catch (error) {
    // A removed or inaccessible workspace cannot supply a canonical alias.
    if (
      error instanceof GatewayMethodError &&
      (error.code === 'NOT_FOUND' || error.code === 'AUTH_FORBIDDEN')
    )
      return null;
    throw error;
  }
}

/** Resolves paths outside the workspace through registered slots, then the Bypass allowlist. */
export async function resolveExternalWorkspaceTarget(params: {
  principal: Principal;
  session: ExternalSessionSummary;
  target: NormalizedExternalTarget;
  deps?: ExternalWorkspaceDeps;
}): Promise<ExternalWorkspaceResolution> {
  const {
    principal,
    session,
    target: { normalizedPath, homeDir },
    deps = {},
  } = params;
  const slots = await (deps.listSlotRoots ?? listRegisteredSlotRootsForNode)(
    session.executionNodeId,
    homeDir,
  );
  const slotMatch =
    session.executionNodeId === 'local'
      ? await tryResolveLocalSlotMatch(normalizedPath, slots)
      : tryResolveRemoteSlotMatch(session.executionNodeId, normalizedPath, slots);
  if (slotMatch) return slotMatch;

  return resolveLayer2ExternalTarget({
    principal,
    session,
    normalizedPath,
    homeDir,
    deps,
  });
}
