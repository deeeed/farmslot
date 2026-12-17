import { lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import type {
  NativeApprovalMode,
  NativeSessionCreateParams,
  NativeSessionEnsureParams,
  NativeToolKind,
} from '@farmslot/protocol';

import {
  type AcpPendingRequest,
  type AcpRequestProvenance,
  buildAcpAutoApprovalEvent,
  withAcpProvenanceData,
} from './acp-requests.js';
import { type AcpObject, acpObject } from './acp-rpc.js';
import { bypassApprovalEvent } from './bypass-approval.js';
import type { NativeAdapterOptions, NativeEventInput } from './types.js';

export const SAFE_READ_ALLOWLIST_REASON = 'safe-read-allowlist' as const;

// Only single-file reads are auto-approved in ask mode. Directory searches (Glob, Grep,
// ACP search, directory listings) stay interactive so they cannot scan excluded credentials.
const SAFE_READ_ONLY_TOOL_NAMES = new Set(['Read', 'view_file']);

// Mirrors services/gateway/src/security/external-file-denylist.ts credential exclusions.
const BLOCKED_DIRECTORY_SEGMENTS = new Set([
  '.git',
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.azure',
  'key-rotation',
]);
const BLOCKED_EXACT_FILENAMES = new Set(['.netrc', '.npmrc', '.pypirc', '.pgpass']);
const BLOCKED_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore'] as const;
const BLOCKED_KEY_PREFIXES = ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'] as const;
const ENV_SECRET_VARIANTS = new Set([
  'local',
  'prod',
  'production',
  'dev',
  'development',
  'staging',
  'stage',
  'test',
  'secret',
  'secrets',
  'private',
  'override',
  'bak',
  'backup',
]);
const BLOCKED_HOME_SUBTREES: ReadonlyArray<readonly string[]> = [
  ['.config', 'gh'],
  ['.config', 'op'],
  ['.config', 'hub'],
  ['.config', 'gcloud'],
  ['.config', 'key-rotation'],
  ['library', 'keychains'],
  ['.expo'],
  ['.cursor'],
  ['.pi'],
  ['.codex'],
  ['.claude'],
];
const BLOCKED_ETC_FILES = new Set([
  '/etc/shadow',
  '/etc/shadow-',
  '/etc/gshadow',
  '/etc/gshadow-',
  '/etc/master.passwd',
  '/etc/sudoers',
]);
const BLOCKED_ETC_PREFIXES = ['/etc/sudoers.d/', '/etc/ssh/'] as const;

const SINGLE_FILE_PATH_KEYS = [
  'file_path',
  'filePath',
  'path',
  'target_file',
  'targetFile',
  'AbsolutePath',
] as const;

const ARRAY_FILE_PATH_KEYS = ['paths', 'files', 'file_paths'] as const;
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

function asRecord(value: unknown): AcpObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as AcpObject)
    : undefined;
}

function expandHomePrefix(rawPath: string): string | null {
  if (rawPath === '~') return homedir();
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(homedir(), rawPath.slice(2));
  }
  if (rawPath.startsWith('~')) return null;
  return rawPath;
}

function canonicalizeExistingPath(targetPath: string): string | null {
  if (!targetPath || targetPath.includes('\0')) return null;
  const expanded = expandHomePrefix(targetPath);
  if (!expanded) return null;
  const resolved = path.resolve(expanded);
  try {
    return realpathSync(resolved);
  } catch (error) {
    // Missing, dangling, or unreadable targets fail closed so ask mode prompts instead.
    if (error) return null;
    return null;
  }
}

function isRegularFile(canonicalPath: string): boolean {
  try {
    return statSync(canonicalPath).isFile();
  } catch (error) {
    // Unstatable targets fail closed.
    if (error) return false;
    return false;
  }
}

function isDanglingSymlink(candidate: string): boolean {
  try {
    return lstatSync(candidate).isSymbolicLink();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function isPathInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function splitSegments(filePath: string): string[] {
  return filePath.split(/[\\/]+/u).filter((segment) => segment.length > 0);
}

function matchesSubtree(
  segments: readonly string[],
  startIndex: number,
  parts: readonly string[],
): boolean {
  if (segments.length < startIndex + parts.length) return false;
  return parts.every((part, idx) => segments[startIndex + idx] === part);
}

function isBlockedSystemOrHomePath(absPath: string): boolean {
  const normalized = absPath.replace(/\\/gu, '/').toLowerCase();
  const stripped = normalized.startsWith('/private/')
    ? normalized.slice('/private'.length)
    : normalized;
  if (BLOCKED_ETC_FILES.has(stripped)) return true;
  if (
    BLOCKED_ETC_PREFIXES.some(
      (prefix) => stripped === prefix.slice(0, -1) || stripped.startsWith(prefix),
    )
  ) {
    return true;
  }
  const lowerSegments = splitSegments(stripped);
  if (lowerSegments.some((segment) => BLOCKED_DIRECTORY_SEGMENTS.has(segment))) return true;
  const homeSegments = splitSegments(homedir().replace(/\\/gu, '/').toLowerCase());
  const offsets: number[] = [];
  if (homeSegments.length > 0 && matchesSubtree(lowerSegments, 0, homeSegments)) {
    offsets.push(homeSegments.length);
  }
  if ((lowerSegments[0] === 'users' || lowerSegments[0] === 'home') && lowerSegments.length >= 2) {
    offsets.push(2);
  } else if (lowerSegments[0] === 'root') {
    offsets.push(1);
  }
  return offsets.some((offset) =>
    BLOCKED_HOME_SUBTREES.some((parts) => matchesSubtree(lowerSegments, offset, parts)),
  );
}

function isEnvSecretName(lower: string): boolean {
  if (lower === '.env' || lower.startsWith('.env.') || lower.endsWith('.env')) return true;
  const variant = /\.env\.(.+)$/u.exec(lower)?.[1];
  return variant !== undefined && variant.split('.').some((part) => ENV_SECRET_VARIANTS.has(part));
}

function isSecretSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return (
    BLOCKED_EXACT_FILENAMES.has(lower) ||
    isEnvSecretName(lower) ||
    lower.includes('secret') ||
    lower.includes('credential') ||
    lower.includes('token') ||
    BLOCKED_KEY_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
    BLOCKED_EXTENSIONS.some((ext) => lower.endsWith(ext))
  );
}

function matchesSecretPath(absPath: string, matchingRoot: string): boolean {
  if (isBlockedSystemOrHomePath(absPath)) return true;
  const rel = path.relative(matchingRoot, absPath);
  const segments = splitSegments(rel);
  const base = path.basename(absPath);
  if (base) segments.push(base);
  return segments.some(isSecretSegment);
}

function appendNonEmptyString(target: string[], value: unknown): boolean {
  if (typeof value !== 'string' || !value.trim()) return false;
  target.push(value.trim());
  return true;
}

function extractInputPaths(toolInput: unknown, collected: string[]): boolean {
  const record = asRecord(toolInput);
  if (!record) return true;
  if (
    record.command !== undefined ||
    record.pattern !== undefined ||
    record.glob !== undefined ||
    record.directory !== undefined ||
    record.dir !== undefined ||
    record.target_directory !== undefined ||
    record.targetDirectory !== undefined ||
    record.SearchDirectory !== undefined ||
    record.directories !== undefined
  ) {
    return false;
  }
  for (const key of SINGLE_FILE_PATH_KEYS) {
    const value = record[key];
    if (value !== undefined && !appendNonEmptyString(collected, value)) return false;
  }
  for (const key of ARRAY_FILE_PATH_KEYS) {
    const value = record[key];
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
    const rec = asRecord(entry);
    if (!rec || rec.path === undefined) continue;
    if (!appendNonEmptyString(collected, rec.path)) return false;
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

function isAllowedSingleFileReadAction(input: SafeReadPermissionInput): boolean {
  if (input.acpKind !== undefined) return input.acpKind === 'read';
  if (input.previousToolKind !== undefined) return input.previousToolKind === 'file-read';
  return typeof input.toolName === 'string' && SAFE_READ_ONLY_TOOL_NAMES.has(input.toolName);
}

interface AllowedRootPair {
  raw: string;
  canonical: string;
}

function resolveAllowedRoots(cwd: string, safeReadRoots?: readonly string[]): AllowedRootPair[] {
  const pairs: AllowedRootPair[] = [];
  const cwdCanonical = canonicalizeExistingPath(cwd);
  if (!cwdCanonical) return [];
  for (const candidate of [cwd, ...(safeReadRoots ?? [])]) {
    const expanded = expandHomePrefix(candidate);
    if (!expanded) continue;
    const raw = path.resolve(expanded);
    const canonical = canonicalizeExistingPath(raw);
    if (!canonical) continue;
    if (path.parse(canonical).root === canonical) continue;
    if (isBlockedSystemOrHomePath(raw) || isBlockedSystemOrHomePath(canonical)) continue;
    pairs.push({ raw, canonical });
  }
  return pairs;
}

/**
 * Return true only when a tool permission request is a single-file read of an existing regular
 * file whose lexical and canonical realpath targets stay strictly inside `cwd` or configured
 * `safeReadRoots` and match none of the sensitive credential/dotfile exclusions.
 */
export function isSafeReadOnlyToolPermission(input: SafeReadPermissionInput): boolean {
  if (!isAllowedSingleFileReadAction(input)) return false;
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
    if (isBlockedSystemOrHomePath(unresolvedAbs)) return false;
    const canonicalTarget = canonicalizeExistingPath(unresolvedAbs);
    if (!canonicalTarget) {
      if (isDanglingSymlink(unresolvedAbs)) return false;
      return false;
    }
    if (!isRegularFile(canonicalTarget)) return false;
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

/** Build the journaled auto-approval event for ACP bypass, worker, or safe-read grants. */
export function resolveAcpAutoApprovalEvent(
  method: string,
  messageId: string | number,
  request: AcpPendingRequest,
  provenance: AcpRequestProvenance,
  approvalMode: NativeApprovalMode,
  options: NativeAdapterOptions,
  params: AcpObject,
  previousTool?: NativeEventInput['tool'],
): NativeEventInput | undefined {
  if (method !== 'session/request_permission') return undefined;
  const workerApproval = options.approvalMode === undefined && options.approvalPolicy === 'never';
  if (workerApproval || approvalMode === 'bypass') {
    return buildAcpAutoApprovalEvent(messageId, request, workerApproval, provenance);
  }
  const toolCall = acpObject(params.toolCall);
  const safe = isSafeReadOnlyToolPermission({
    cwd: options.cwd,
    safeReadRoots: options.safeReadRoots,
    acpKind: toolCall.kind,
    previousToolKind: previousTool?.kind,
    toolInput: toolCall.rawInput ?? previousTool?.input,
    locations: toolCall.locations,
    previousPaths: previousTool?.paths,
  });
  if (!safe) return undefined;
  const nativeId = `${typeof messageId}:${messageId}`;
  return {
    type: 'approval.resolved',
    nativeId,
    request: { ...request.event.request!, id: nativeId },
    data: withAcpProvenanceData(
      {
        decision: 'approve',
        automatic: true,
        approvalMode: 'ask',
        reason: SAFE_READ_ALLOWLIST_REASON,
      },
      provenance,
    ),
  };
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
