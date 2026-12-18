import { canonicalResourceJson, type ResourceKey } from './keys.js';

function requiredId(params: unknown, field: string): string {
  const value = params && typeof params === 'object' ? Reflect.get(params, field) : undefined;
  if (typeof value !== 'string' || !value) throw new Error(`Resource query requires ${field}`);
  return value;
}

export function validateWorkspacePath(value: unknown): void {
  if (
    value !== undefined &&
    (typeof value !== 'string' ||
      value.startsWith('/') ||
      value.replace(/\\/g, '/').split('/').includes('..'))
  )
    throw new Error('Workspace path must stay relative');
}

export function validateExternalWorkspacePath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim())
    throw new Error('External workspace read requires a path');
  const trimmed = value.trim();
  if (trimmed.includes('\0') || trimmed.includes('\\'))
    throw new Error('External workspace path contains invalid characters');
  if (!trimmed.startsWith('/') && !trimmed.startsWith('~/') && trimmed !== '~')
    throw new Error('External workspace path must be absolute or home-relative');
  return trimmed;
}

function validateNativeTarget(value: Record<string, unknown>): void {
  requiredId(value, 'sessionId');
  if (value.runId !== undefined)
    throw new Error('Native run identity belongs in its exact worker pin');
  if (value.executionNodeId !== undefined) requiredId(value, 'executionNodeId');
  if (value.executionNodeId === '*') throw new Error('Native workspace requires an exact node');
  if (value.worker !== undefined) {
    const worker = value.worker;
    const fields = ['runId', 'contextId', 'generation', 'leaseId'];
    if (
      !worker ||
      typeof worker !== 'object' ||
      Array.isArray(worker) ||
      Object.keys(worker).some((key) => !fields.includes(key))
    )
      throw new Error('Invalid pinned workspace worker');
    for (const field of fields) requiredId(worker, field);
  }
}

const INVALID_BASE_REF_RE = /[\s~^:?*[\]\\;`$&|<>()'"!]/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Validates an optional Git baseRef for branch-scoped workspace diffs before caching or RPC. */
export function validateWorkspaceBaseRefParam(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error('Workspace baseRef must be a string');
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.length > 256)
    throw new Error('Workspace baseRef must be a valid Git ref');
  if (
    hasControlChar(trimmed) ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith('.lock') ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    trimmed.includes('@{') ||
    INVALID_BASE_REF_RE.test(trimmed)
  )
    throw new Error('Workspace baseRef contains unsafe or invalid Git ref characters');
  return trimmed;
}

function validateWorkspaceScopeAndRef(value: Record<string, unknown>): {
  scope: 'branch' | undefined;
  baseRef: string | undefined;
} {
  if (value.slotId && (value.scope !== undefined || value.baseRef !== undefined))
    throw new Error('Slot workspace does not accept native diff scope');
  if (value.scope !== undefined && value.scope !== 'working-tree' && value.scope !== 'branch')
    throw new Error('Workspace scope must be working-tree or branch');
  const baseRef = validateWorkspaceBaseRefParam(value.baseRef);
  if (baseRef !== undefined && value.scope !== 'branch')
    throw new Error('Workspace baseRef requires branch scope');
  const scope = value.scope === 'branch' ? 'branch' : undefined;
  return { scope, baseRef: scope ? baseRef : undefined };
}

export function workspaceParams(params: unknown): Record<string, unknown> {
  if (!params || typeof params !== 'object' || Array.isArray(params))
    throw new Error('Workspace query requires parameters');
  const value = params as Record<string, unknown>;
  const allowed = [
    'slotId',
    'runId',
    'path',
    'depth',
    'includeIgnored',
    'base',
    'head',
    'target',
    'includeUntracked',
    'oldPath',
    'ref',
    'scope',
    'baseRef',
    'sessionId',
    'executionNodeId',
    'worker',
  ];
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error('Workspace observations do not accept commands or owner keys');
  if (value.slotId) {
    requiredId(value, 'slotId');
    if (
      value.sessionId !== undefined ||
      value.executionNodeId !== undefined ||
      value.worker !== undefined
    )
      throw new Error('Slot workspace cannot carry native selectors');
    if (value.runId !== undefined) requiredId(value, 'runId');
  } else {
    validateNativeTarget(value);
  }
  validateWorkspacePath(value.path);
  const { scope, baseRef } = validateWorkspaceScopeAndRef(value);
  if (value.includeUntracked !== undefined && typeof value.includeUntracked !== 'boolean')
    throw new Error('includeUntracked must be a boolean');
  if (value.includeUntracked && value.target !== 'worktree')
    throw new Error('includeUntracked requires a worktree diff');
  return {
    ...value,
    scope,
    baseRef,
    includeUntracked: value.includeUntracked || undefined,
    ...(value.sessionId ? { executionNodeId: value.executionNodeId ?? 'local' } : {}),
  };
}

/**
 * Parameter normalizer for `native.session.workspace.read`.
 * Accepts optional `allowExternal: true` for native sessions only; all other calls retain
 * strict relative-only `workspaceParams` validation.
 */
export function nativeWorkspaceReadParams(params: unknown): Record<string, unknown> {
  if (!params || typeof params !== 'object' || Array.isArray(params))
    throw new Error('Workspace query requires parameters');
  const value = params as Record<string, unknown>;
  if (value.allowExternal === undefined || value.allowExternal === false) {
    const rest = Object.fromEntries(
      Object.entries(value).filter(([key]) => key !== 'allowExternal'),
    );
    return workspaceParams(rest);
  }
  if (value.allowExternal !== true) throw new Error('allowExternal must be a boolean');
  const allowed = ['sessionId', 'executionNodeId', 'worker', 'path', 'allowExternal'];
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error('External workspace read accepts only native session target and path');
  validateNativeTarget(value);
  const path = validateExternalWorkspacePath(value.path);
  return {
    sessionId: value.sessionId,
    executionNodeId: value.executionNodeId ?? 'local',
    ...(value.worker !== undefined ? { worker: value.worker } : {}),
    path,
    allowExternal: true,
  };
}

export function workspaceDependenciesFor(
  value: Record<string, unknown>,
  nativeReaderId?: string,
): ResourceKey[] {
  if (value.slotId)
    return [
      {
        family: 'workspace',
        slotId: String(value.slotId),
        ...(value.runId ? { runId: String(value.runId) } : {}),
      },
      { family: 'slot', slotId: String(value.slotId) },
      ...(value.runId ? [{ family: 'run' as const, runId: String(value.runId) }] : []),
    ];
  if (!nativeReaderId)
    throw new Error('Native workspace query requires authenticated reader identity');
  return [
    {
      family: 'workspace',
      ownerId: nativeReaderId,
      nodeId: String(value.executionNodeId),
      sessionId: String(value.sessionId),
      ...(value.worker ? { contextId: canonicalResourceJson(value.worker) } : {}),
    },
  ];
}

export function workspaceRetentionGroupsFor(value: Record<string, unknown>): string[] {
  return value.slotId
    ? [`slot:${value.slotId}`, ...(value.runId ? [`run:${value.runId}`] : [])]
    : [
        `native:${value.executionNodeId}:${value.sessionId}:${canonicalResourceJson(value.worker ?? null)}`,
      ];
}
