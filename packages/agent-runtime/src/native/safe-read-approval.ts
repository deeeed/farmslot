import { realpathSync, statSync } from 'node:fs';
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
import { runsToolsUnasked } from './review-sandbox.js';
import {
  checkSensitiveFileDenylist,
  checkSensitiveFilePathAndRealpath,
} from './sensitive-file-denylist.js';
import type { NativeAdapterOptions, NativeEventInput } from './types.js';

export const SAFE_READ_ALLOWLIST_REASON = 'safe-read-allowlist' as const;

// Only single-file reads are auto-approved in ask mode. Directory searches (Glob, Grep,
// ACP search, directory listings) stay interactive so they cannot scan excluded credentials.
const SAFE_READ_ONLY_TOOL_NAMES = new Set(['Read', 'view_file']);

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
  homeDir?: string;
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

function expandHomePrefix(rawPath: string, homeDir: string): string | null {
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(homeDir, rawPath.slice(2));
  }
  if (rawPath.startsWith('~')) return null;
  return rawPath;
}

function canonicalizeExistingPath(targetPath: string, homeDir: string): string | null {
  if (!targetPath || targetPath.includes('\0')) return null;
  const expanded = expandHomePrefix(targetPath, homeDir);
  if (!expanded) return null;
  const resolved = path.resolve(expanded);
  try {
    return realpathSync(resolved);
  } catch {
    // Missing, dangling, or unreadable targets fail closed so ask mode prompts instead.
    return null;
  }
}

function isRegularFile(canonicalPath: string): boolean {
  try {
    return statSync(canonicalPath).isFile();
  } catch {
    // Unstatable targets fail closed so ask mode prompts instead.
    return false;
  }
}

function isPathInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/gu, '/');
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
  trustedSafeReadRoot: boolean;
}

function buildAllowedRoot(
  candidate: string,
  homeDir: string,
  trustedSafeReadRoot: boolean,
): AllowedRootPair | null {
  const expanded = expandHomePrefix(candidate, homeDir);
  if (!expanded) return null;
  const raw = path.resolve(expanded);
  const canonical = canonicalizeExistingPath(raw, homeDir);
  if (!canonical) return null;
  if (path.parse(canonical).root === canonical) return null;
  const denylistOptions = {
    homeDir,
    allowFarmslotHomeRoot: trustedSafeReadRoot,
    strictSecretSubstrings: true,
  };
  if (
    checkSensitiveFileDenylist(toPosixPath(raw), denylistOptions).blocked ||
    checkSensitiveFileDenylist(toPosixPath(canonical), denylistOptions).blocked
  ) {
    return null;
  }
  return { raw, canonical, trustedSafeReadRoot };
}

function resolveAllowedRoots(
  cwd: string,
  safeReadRoots: readonly string[] | undefined,
  homeDir: string,
): AllowedRootPair[] {
  const cwdCanonical = canonicalizeExistingPath(cwd, homeDir);
  if (!cwdCanonical) return [];
  const pairs: AllowedRootPair[] = [];
  const cwdRoot = buildAllowedRoot(cwd, homeDir, false);
  if (cwdRoot) pairs.push(cwdRoot);
  for (const candidate of safeReadRoots ?? []) {
    const trusted = buildAllowedRoot(candidate, homeDir, true);
    if (trusted) pairs.push(trusted);
  }
  return pairs;
}

/**
 * Return true only when a tool permission request is a strictly single-file read of an existing
 * regular file whose lexical and canonical realpath targets stay strictly inside `cwd` or
 * host-trusted `safeReadRoots` and pass the shared sensitive-file denylist.
 */
export function isSafeReadOnlyToolPermission(input: SafeReadPermissionInput): boolean {
  if (!isAllowedSingleFileReadAction(input)) return false;
  const homeDir = input.homeDir ?? homedir();
  const allowedRoots = resolveAllowedRoots(input.cwd, input.safeReadRoots, homeDir);
  if (allowedRoots.length === 0) return false;
  const targetPaths = extractTargetPaths(input);
  if (!targetPaths) return false;

  const trustedRoots = allowedRoots.filter((root) => root.trustedSafeReadRoot);
  const distinctResolved = new Set<string>();
  const distinctCanonical = new Set<string>();

  for (const rawTarget of targetPaths) {
    if (rawTarget.includes('\0')) return false;
    const expanded = expandHomePrefix(rawTarget, homeDir);
    if (!expanded) return false;
    const unresolvedAbs = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(input.cwd, expanded);
    const canonicalTarget = canonicalizeExistingPath(unresolvedAbs, homeDir);
    if (!canonicalTarget || !isRegularFile(canonicalTarget)) return false;

    const inTrustedRoot =
      trustedRoots.some((root) => isPathInsideRoot(root.canonical, canonicalTarget)) &&
      trustedRoots.some(
        (root) =>
          isPathInsideRoot(root.raw, unresolvedAbs) ||
          isPathInsideRoot(root.canonical, unresolvedAbs),
      );
    const inAnyRoot =
      inTrustedRoot ||
      allowedRoots.some((root) => isPathInsideRoot(root.canonical, canonicalTarget));
    if (!inAnyRoot) return false;

    const denied = checkSensitiveFilePathAndRealpath(
      toPosixPath(unresolvedAbs),
      toPosixPath(canonicalTarget),
      {
        homeDir,
        allowFarmslotHomeRoot: inTrustedRoot,
        strictSecretSubstrings: true,
      },
    );
    if (denied.blocked) return false;

    distinctResolved.add(unresolvedAbs);
    distinctCanonical.add(canonicalTarget);
  }
  return distinctResolved.size === 1 && distinctCanonical.size === 1;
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

/** Build the journaled event for Claude `can_use_tool`, auto-approving bypass, autonomous workers, or safe-read calls. */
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
  const workerBypass =
    approvalMode === undefined && (options.approvalPolicy === 'never' || runsToolsUnasked(options));
  if (approvalMode === 'bypass' || workerBypass) {
    return {
      auto: true,
      event: bypassApprovalEvent(
        requestId,
        approvalRequest,
        evidence,
        workerBypass ? 'worker-launch' : undefined,
      ),
    };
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
