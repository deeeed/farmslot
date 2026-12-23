import { Methods } from '../rpc/registry.js';
import type {
  FsIndexParams,
  NativeWorkspaceIndexParams,
  WorkspaceIndexResult,
} from '../rpc/workspace-index.js';
import { mergeWorkspaceIndex } from '../workspace-files/index-delta.js';

import type { ResourceKey } from './keys.js';
import type { ResourceQueryDefinition } from './registry.js';
import type { ResourceReadResult } from './types.js';
import { workspaceDependenciesFor, workspaceParams } from './workspace-params.js';

const mb = 1024 * 1024;

const FIELDS = ['slotId', 'sessionId', 'executionNodeId', 'worker', 'since'];

function workspaceIndexParams(params: unknown): Record<string, unknown> {
  if (!params || typeof params !== 'object' || Array.isArray(params))
    throw new Error('Workspace index requires parameters');
  if (Object.keys(params).some((key) => !FIELDS.includes(key)))
    throw new Error('Workspace index accepts one workspace and a revision');
  const { since, ...target } = params as Record<string, unknown>;
  if (since !== undefined && (typeof since !== 'string' || !/^[0-9a-f]{1,64}$/.test(since)))
    throw new Error('since must be an index revision');
  return { ...workspaceParams(target), since };
}

/** Its own key: a file edit changes the workspace, not the list of its files. */
function workspaceIndexKeys(params: unknown, nativeReaderId?: string): ResourceKey[] {
  const keys: ResourceKey[] = [];
  for (const key of workspaceDependenciesFor(params as Record<string, unknown>, nativeReaderId))
    if (key.family === 'workspace' && !('workspaceId' in key))
      keys.push({ ...key, family: 'workspace-index' });
  return keys;
}

export const workspaceIndexDefinition = {
  persisted: true,
  maxBytes: 20 * mb,
  // Slots and sessions share one allowance.
  retention: { maxEntries: 8, maxBytes: 40 * mb, cohort: 'workspace-index' },
  live: true,
  requiresObservedRead: true,
  // While a reader observes the list, the gateway relists after workspace events.
  collector: 'workspace-index',
  timeoutMs: 60_000,
  normalizeParams: workspaceIndexParams,
  dependencies: workspaceIndexKeys,
} satisfies ResourceQueryDefinition;

export const WORKSPACE_INDEX_METHODS = [
  Methods.FS_INDEX,
  Methods.NATIVE_SESSION_WORKSPACE_INDEX,
] as const;

export function isWorkspaceIndexMethod(method: string): boolean {
  return WORKSPACE_INDEX_METHODS.some((known) => known === method);
}

/** Asks for what changed since the held list, and for the whole list when that does not fit it. */
export async function readWorkspaceIndex(
  params: unknown,
  held: WorkspaceIndexResult | undefined,
  request: (
    params: FsIndexParams | NativeWorkspaceIndexParams,
  ) => Promise<ResourceReadResult<WorkspaceIndexResult>>,
): Promise<ResourceReadResult<WorkspaceIndexResult>> {
  const target = params as FsIndexParams | NativeWorkspaceIndexParams;
  const reply = await request(held?.full ? { ...target, since: held.revision } : target);
  const merged = mergeWorkspaceIndex(held, reply.data);
  if (merged) return { ...reply, data: merged };
  const whole = await request(target);
  if (!whole.data.full) throw new Error('The gateway sent no complete workspace index');
  return whole;
}
