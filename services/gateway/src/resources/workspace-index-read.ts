// Connects the workspace indexes to the gateway: which machine lists, who observes, who may read.
import { WorkspaceIndexer } from '@farmslot/capabilities/workspace-index';
import {
  Methods,
  type NodeFsIndexParams,
  type Principal,
  type WorkspaceIndexResult,
} from '@farmslot/protocol';
import {
  isWorkspaceIndexMethod,
  type ResourceKey,
  resourceQuery,
  WORKSPACE_INDEX_METHODS,
} from '@farmslot/protocol/client-cache';

import { GatewayMethodError } from '../core/method-error.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';
import { resolveObservedNativeWorkspace } from '../methods/native-workspace.js';

import { resourceRevisions } from './revisions.js';
import { upstreamObservers } from './upstream-observers.js';
import { indexReaderId, type IndexRequest, WorkspaceIndexes } from './workspace-index.js';
import { type WorkspaceBinding, workspaceObservations } from './workspace-observations.js';
import {
  captureWorkspaceRead,
  isWorkspaceObservedRead,
  type NativeWorkspaceIdentity,
  type ResolvedWorkspace,
  resolveWorkspace,
} from './workspace-read.js';

const LIST_TIMEOUT_MS = 60_000;
/** For workspaces on the gateway's own machine. */
const workspaceIndexer = new WorkspaceIndexer();

async function listOnItsMachine(
  { binding, node, taskDir }: ResolvedWorkspace,
  request: IndexRequest,
): Promise<WorkspaceIndexResult> {
  const params: NodeFsIndexParams = { root: binding.root, taskDir, ...request };
  if (!node) return workspaceIndexer.read(params);
  // The node is this gateway's own peer; its reply is the shared contract.
  return (await sendNodeRequest(node, 'fs.index', params, {
    timeout: LIST_TIMEOUT_MS,
  })) as WorkspaceIndexResult;
}

function observedReaders(): ReadonlySet<string> {
  return new Set(
    WORKSPACE_INDEX_METHODS.flatMap((method) =>
      upstreamObservers.activeReaders(method).map(({ query, readerId }) => {
        const { id, dependencies } = resourceQuery(method, query.params, readerId);
        return indexReaderId(id, dependencies);
      }),
    ),
  );
}

const workspaceIndexes = new WorkspaceIndexes({
  list: listOnItsMachine,
  observed: observedReaders,
  publish: (key) => resourceRevisions.advance(key),
  watch: (binding, listener) => workspaceObservations.watch(binding, listener),
});

interface IndexRead {
  queryId: string;
  keys: ResourceKey[];
  since: string | undefined;
  resolve(): Promise<ResolvedWorkspace>;
}

function indexRead(
  method: string,
  params: unknown,
  resolveNative?: () => Promise<NativeWorkspaceIdentity>,
  readerId?: string,
): IndexRead {
  const known = WORKSPACE_INDEX_METHODS.find((name) => name === method);
  if (!known) throw new Error(`${method} reads no workspace index`);
  const { since, ...target } = resourceQuery(known, params, readerId).params as {
    since?: string;
  } & Record<string, unknown>;
  const query = resourceQuery(known, target, readerId);
  return {
    queryId: query.id,
    keys: [...query.dependencies],
    since,
    resolve: () => resolveWorkspace(target, [], resolveNative),
  };
}

async function assertCurrent(binding: WorkspaceBinding): Promise<void> {
  if (!(await binding.current()))
    throw new GatewayMethodError(
      'RESOURCE_OBSERVATION_UNAVAILABLE',
      'Workspace source or identity changed during the read',
    );
}

/**
 * Admits one observed workspace read. A file edit supersedes a read of the workspace, but not
 * one of its index, so that read is fenced by the workspace's identity alone.
 */
export async function admitWorkspaceRead(
  method: string,
  params: Record<string, unknown>,
  keys: ResourceKey[],
  resolveNative?: () => Promise<NativeWorkspaceIdentity>,
): Promise<() => Promise<void>> {
  if (!isWorkspaceIndexMethod(method)) return captureWorkspaceRead(params, keys, resolveNative);
  const read = indexRead(method, params, resolveNative, 'observer');
  const { binding } = await workspaceIndexes.refresh(read.queryId, keys, read.resolve);
  return () => assertCurrent(binding);
}

/** Handles `fs.index` and `native.session.workspace.index`. */
export async function readWorkspaceIndexRoute(
  method: string,
  params: unknown,
  principal: Principal,
): Promise<WorkspaceIndexResult> {
  const native = method === Methods.NATIVE_SESSION_WORKSPACE_INDEX;
  const read = indexRead(
    method,
    params,
    native
      ? () => resolveObservedNativeWorkspace(principal, params as Record<string, unknown>)
      : undefined,
    principal.id,
  );
  // An observed read was brought up to date when it was admitted, and is checked after this.
  if (isWorkspaceObservedRead() && workspaceIndexes.holds(read.queryId))
    return workspaceIndexes.answer(read.queryId, read.since);
  const { binding } = await workspaceIndexes.refresh(read.queryId, read.keys, read.resolve);
  const result = await workspaceIndexes.answer(read.queryId, read.since);
  await assertCurrent(binding);
  return result;
}

export function disposeWorkspaceReads(): void {
  workspaceIndexes.dispose();
  workspaceObservations.dispose();
}
