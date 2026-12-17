import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import type {
  NativeApprovalMode,
  NativeSessionCreateParams,
  NativeSessionEnsureParams,
  NativeToolKind,
} from '@farmslot/protocol';

import { type AcpObject, acpObject } from './acp-rpc.js';
import { bypassApprovalEvent } from './bypass-approval.js';
import type { NativeAdapterOptions, NativeEventInput } from './types.js';

export const SAFE_READ_ALLOWLIST_REASON = 'safe-read-allowlist' as const;

export type AcpAutoApprovalReason = 'bypass' | 'worker-launch' | typeof SAFE_READ_ALLOWLIST_REASON;

const SAFE_READ_ONLY_TOOL_NAMES = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'list_dir',
  'find_by_name',
  'view_file',
]);

const SAFE_ACP_KINDS = new Set(['read', 'search']);
const SAFE_PREVIOUS_TOOL_KINDS = new Set<NativeToolKind>(['file-read', 'search']);
const SECRET_DIRECTORY_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', 'key-rotation']);

const SINGLE_PATH_KEYS = [
  'file_path',
  'filePath',
  'path',
  'target_file',
  'targetFile',
  'target_directory',
  'targetDirectory',
  'directory',
  'dir',
  'SearchDirectory',
  'AbsolutePath',
  'root',
  'cwd',
] as const;

const ARRAY_PATH_KEYS = ['paths', 'files', 'file_paths', 'directories'] as const;
const MAX_SAFE_READ_ROOTS = 16;

export interface SafeReadPermissionInput {
  cwd: string;
  safeReadRoots?: readonly string[];
  acpKind?: unknown;
  previousToolKind?: NativeToolKind;
  toolName?: unknown;
  toolInput?: unknown;
  locations?: unknown;
  previousPaths?: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function expandHomePrefix(rawPath: string): string | null {
  if (rawPath === '~') return homedir();
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(homedir(), rawPath.slice(2));
  }
  if (rawPath.startsWith('~')) return null;
  return rawPath;
}

function isSymlink(candidate: string): boolean {
  try {
    return lstatSync(candidate).isSymbolicLink();
  } catch (error) {
    // Only an absent path segment is safe to skip while checking for dangling symlinks.
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function canonicalizePath(targetPath: string): string | null {
  if (!targetPath || targetPath.includes('\0')) return null;
  const expanded = expandHomePrefix(targetPath);
  if (!expanded) return null;
  const resolved = path.resolve(expanded);
  try {
    return realpathSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
  }
  if (isSymlink(resolved)) return null;
  const tail: string[] = [];
  let cursor = resolved;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    tail.unshift(path.basename(cursor));
    cursor = parent;
    try {
      const realAncestor = realpathSync(cursor);
      return path.join(realAncestor, ...tail);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      if (isSymlink(cursor)) return null;
    }
  }
}

function isPathInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function splitSegments(filePath: string): string[] {
  return filePath.split(/[\\/]+/u).filter((segment) => segment.length > 0);
}

function hasSecretDirectorySegment(filePath: string): boolean {
  return splitSegments(filePath).some((segment) =>
    SECRET_DIRECTORY_SEGMENTS.has(segment.toLowerCase()),
  );
}

function isSecretSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return (
    lower === '.env' ||
    lower.startsWith('.env.') ||
    lower.includes('secret') ||
    lower.includes('credential') ||
    lower.includes('token') ||
    lower.startsWith('id_rsa') ||
    lower.startsWith('id_ed25519') ||
    lower.endsWith('.pem') ||
    lower.endsWith('.key')
  );
}

function matchesSecretPath(absPath: string, matchingRoot: string): boolean {
  if (hasSecretDirectorySegment(absPath)) return true;
  const rel = path.relative(matchingRoot, absPath);
  const segments = splitSegments(rel);
  const base = path.basename(absPath);
  if (base) segments.push(base);
  return segments.some(isSecretSegment);
}

function isUnsafePattern(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || trimmed.startsWith('~')) return true;
  return /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(trimmed);
}

function appendNonEmptyString(target: string[], value: unknown): boolean {
  if (typeof value !== 'string' || !value.trim()) return false;
  target.push(value.trim());
  return true;
}

function extractInputPaths(toolInput: unknown, collected: string[]): boolean {
  if (!isPlainObject(toolInput)) return true;
  if (toolInput.command !== undefined) return false;
  if (isUnsafePattern(toolInput.pattern) || isUnsafePattern(toolInput.glob)) return false;
  for (const key of SINGLE_PATH_KEYS) {
    const value = toolInput[key];
    if (value !== undefined && !appendNonEmptyString(collected, value)) return false;
  }
  for (const key of ARRAY_PATH_KEYS) {
    const value = toolInput[key];
    if (value === undefined) continue;
    if (!Array.isArray(value)) return false;
    for (const entry of value) {
      if (!appendNonEmptyString(collected, entry)) return false;
    }
  }
  return true;
}

function extractLocationPaths(locations: unknown, collected: string[]): boolean {
  if (!Array.isArray(locations)) return true;
  for (const entry of locations) {
    if (!isPlainObject(entry) || entry.path === undefined) continue;
    if (!appendNonEmptyString(collected, entry.path)) return false;
  }
  return true;
}

function extractTargetPaths(input: SafeReadPermissionInput): string[] | null {
  const collected: string[] = [];
  if (!extractInputPaths(input.toolInput, collected)) return null;
  if (!extractLocationPaths(input.locations, collected)) return null;
  for (const prev of input.previousPaths ?? []) {
    if (typeof prev === 'string' && prev.trim()) collected.push(prev.trim());
  }
  const unique = [...new Set(collected)];
  return unique.length > 0 ? unique : null;
}

function isAllowedReadAction(input: SafeReadPermissionInput): boolean {
  if (input.acpKind !== undefined) {
    return typeof input.acpKind === 'string' && SAFE_ACP_KINDS.has(input.acpKind);
  }
  if (input.previousToolKind !== undefined) {
    return SAFE_PREVIOUS_TOOL_KINDS.has(input.previousToolKind);
  }
  return typeof input.toolName === 'string' && SAFE_READ_ONLY_TOOL_NAMES.has(input.toolName);
}

interface AllowedRootPair {
  raw: string;
  canonical: string;
}

function resolveAllowedRoots(cwd: string, safeReadRoots?: readonly string[]): AllowedRootPair[] {
  const pairs: AllowedRootPair[] = [];
  const cwdCanonical = canonicalizePath(cwd);
  if (!cwdCanonical) return [];
  for (const candidate of [cwd, ...(safeReadRoots ?? [])]) {
    const expanded = expandHomePrefix(candidate);
    if (!expanded) continue;
    const raw = path.resolve(expanded);
    const canonical = canonicalizePath(raw);
    if (!canonical) continue;
    if (path.parse(canonical).root === canonical) continue;
    if (hasSecretDirectorySegment(raw) || hasSecretDirectorySegment(canonical)) continue;
    pairs.push({ raw, canonical });
  }
  return pairs;
}

/**
 * Return true only when a tool permission request is strictly read-only file/search inspection,
 * resolves every concrete target path inside `cwd` or configured `safeReadRoots` (blocking `..`
 * traversal and symlink escapes), and never touches secret or credential paths.
 */
export function isSafeReadOnlyToolPermission(input: SafeReadPermissionInput): boolean {
  if (!isAllowedReadAction(input)) return false;
  const allowedRoots = resolveAllowedRoots(input.cwd, input.safeReadRoots);
  if (allowedRoots.length === 0) return false;
  const targetPaths = extractTargetPaths(input);
  if (!targetPaths) return false;

  for (const rawTarget of targetPaths) {
    if (rawTarget.includes('\0')) return false;
    const expanded = expandHomePrefix(rawTarget);
    if (!expanded) return false;
    const unresolvedAbs = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(input.cwd, expanded);
    if (hasSecretDirectorySegment(unresolvedAbs)) return false;
    const canonicalTarget = canonicalizePath(unresolvedAbs);
    if (!canonicalTarget) return false;
    const matchingRoot = allowedRoots.find((root) =>
      isPathInsideRoot(root.canonical, canonicalTarget),
    );
    if (!matchingRoot) return false;
    if (matchesSecretPath(canonicalTarget, matchingRoot.canonical)) return false;
    const matchingRawRoot = allowedRoots.find((root) => isPathInsideRoot(root.raw, unresolvedAbs));
    if (matchingRawRoot && matchesSecretPath(unresolvedAbs, matchingRawRoot.raw)) return false;
  }
  return true;
}

/** Validate host-trusted safeReadRoots passed over internal native IPC `ensure`. */
export function decodeSafeReadRoots(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_SAFE_READ_ROOTS) {
    throw new Error('Invalid IPC safeReadRoots');
  }
  const roots: string[] = [];
  for (const entry of value) {
    if (
      typeof entry !== 'string' ||
      !entry.trim() ||
      entry.includes('\0') ||
      !path.isAbsolute(entry)
    ) {
      throw new Error('Invalid IPC safeReadRoots');
    }
    roots.push(path.resolve(entry));
  }
  return roots.length > 0 ? roots : undefined;
}

/** Validate host-trusted safeReadRoots and attach them to IPC `ensure` params. */
export function withEnsureSafeReadRoots(
  params: NativeSessionCreateParams,
  sessionId: string,
  rawSafeReadRoots: unknown,
): NativeSessionEnsureParams {
  const safeReadRoots = decodeSafeReadRoots(rawSafeReadRoots);
  return { ...params, sessionId, ...(safeReadRoots ? { safeReadRoots } : {}) };
}

/** Determine whether an ACP client request should be auto-approved and with what audit reason. */
export function resolveAcpAutoApprovalReason(args: {
  method: string;
  approvalMode: NativeApprovalMode;
  options: NativeAdapterOptions;
  params: AcpObject;
  previousTool?: NativeEventInput['tool'];
}): AcpAutoApprovalReason | undefined {
  if (args.method !== 'session/request_permission') return undefined;
  const workerApproval =
    args.options.approvalMode === undefined && args.options.approvalPolicy === 'never';
  if (workerApproval) return 'worker-launch';
  if (args.approvalMode === 'bypass') return 'bypass';
  const toolCall = acpObject(args.params.toolCall);
  const safe = isSafeReadOnlyToolPermission({
    cwd: args.options.cwd,
    safeReadRoots: args.options.safeReadRoots,
    acpKind: toolCall.kind,
    previousToolKind: args.previousTool?.kind,
    toolInput: toolCall.rawInput ?? args.previousTool?.input,
    locations: toolCall.locations,
    previousPaths: args.previousTool?.paths,
  });
  return safe ? SAFE_READ_ALLOWLIST_REASON : undefined;
}

/** Build the journaled event for Claude `can_use_tool`, auto-approving bypass or safe-read calls. */
export function resolveClaudeCanUseToolEvent(
  approvalMode: NativeApprovalMode | undefined,
  options: NativeAdapterOptions,
  requestId: string,
  toolName: string | undefined,
  input: Record<string, unknown>,
  evidence: Record<string, unknown>,
): { auto: boolean; event: NativeEventInput } {
  const approvalRequest = {
    id: requestId,
    title: 'Allow runner action?',
    detail: typeof input.command === 'string' ? input.command : toolName,
  };
  if (approvalMode === 'bypass') {
    return { auto: true, event: bypassApprovalEvent(requestId, approvalRequest, evidence) };
  }
  if (
    (approvalMode ?? 'ask') === 'ask' &&
    isSafeReadOnlyToolPermission({
      cwd: options.cwd,
      safeReadRoots: options.safeReadRoots,
      toolName,
      toolInput: input,
    })
  ) {
    return {
      auto: true,
      event: {
        type: 'approval.resolved',
        nativeId: requestId,
        request: approvalRequest,
        data: {
          ...evidence,
          decision: 'approve',
          automatic: true,
          approvalMode: 'ask',
          reason: SAFE_READ_ALLOWLIST_REASON,
        },
      },
    };
  }
  return {
    auto: false,
    event: {
      type: 'approval.requested',
      nativeId: requestId,
      request: approvalRequest,
      data: evidence,
    },
  };
}
