import {
  providerAccountsDependencies,
  providerAccountsObservationParams,
  providerAccountsStoredData,
} from '../contracts/provider-accounts.js';
import { parseWorkbenchRowKey } from '../contracts/workbench.js';
import type { ConfigGitHubAccountsResult } from '../rpc/config.js';
import { jiraTicketKey } from '../rpc/dispatch.js';
import type { CheckoutUpdateOperation, GatewayStatusResult } from '../rpc/gateway.js';
import {
  prForSlotObservationParams,
  prForSlotStoredData,
  prReviewCommentsObservationParams,
  prReviewCommentsStoredData,
  prStatusObservationParams,
  prStatusStoredData,
} from '../rpc/pr-observations.js';
import { Methods } from '../rpc/registry.js';
import type { UpstreamObservation } from '../rpc/resource-observers.js';
import {
  runnerModelCatalogObservationParams,
  runnerModelCatalogResourceKey,
  runnerModelCatalogStoredData,
  runnerVisibleModelsObservationParams,
  runnerVisibleModelsStoredData,
} from '../rpc/runner-models.js';

import {
  analyticsParams,
  assessmentDependencies,
  assessmentHistoryParams,
  copilotRuntimeKey,
  domainId,
  domainParams,
  evalDatasetListParams,
  idParams,
  observerEvidenceParams,
  prAutomationDependencies,
  sessionContextParams,
  triageParams,
} from './d07-domains.js';
import { canonicalResourceJson, type ResourceKey } from './keys.js';
import { nativeTurnDiffParams, nativeWorkReadParams } from './native-detail-params.js';
import { nativeHistoryReadPolicy } from './native-history-params.js';
import { nativeObservationDependencies } from './native-history-query.js';
import { workspaceIndexDefinition } from './workspace-index-query.js';
import {
  nativeWorkspaceReadParams,
  validateWorkspacePath,
  workspaceDependenciesFor,
  workspaceParams,
  workspaceRetentionGroupsFor,
} from './workspace-params.js';

export interface ResourceQueryRetention {
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly cohort?: string;
  readonly groups?: readonly string[];
}

export interface ResourceQueryDefinition {
  persisted: boolean;
  maxBytes: number;
  /** Shared bound across this method's canonical query entries. */
  retention?: ResourceQueryRetention;
  /** Preserve a migrated read's existing transport timeout when it differs from the default. */
  timeoutMs?: number;
  /** Becomes true only when the slice's writers and read stamps are implemented. */
  live: boolean;
  /** Gateway-owned upstream collection, enabled only after stamped reads are implemented. */
  collector?: 'github' | 'gateway-update' | 'providers' | 'workspace-index';
  /**
   * The reply's upstream source state. `null` marks an explicit answer that is not an upstream
   * observation; `undefined` means the gateway omitted one and the reply is refused.
   */
  sourceObservation?(data: unknown): UpstreamObservation | null | undefined;
  /** Optional durable projection for replies that also carry live-only diagnostics. */
  persistedData?(data: unknown): unknown;
  /** Requires the experimental server observed-read dispatch contract. */
  requiresObservedRead?: boolean;
  requiresWorkspaceRead?: boolean;
  /** Observation parameters can exclude imperative variants of an existing read method. */
  normalizeParams?(params: unknown): unknown;
  retentionGroups?(params: unknown): string[];
  dependencies(params: unknown, nativeReaderId?: string): ResourceKey[];
  /** This read's floors in place of RESOURCE_REREAD_INTERVAL_MS for changes to these families. */
  rereadIntervalMs?: Partial<Record<ResourceKey['family'], number>>;
}

const mb = 1024 * 1024;
export const UPSTREAM_QUERY_MAX_BYTES = 2 * mb;
/**
 * Every listed run's `run.get` details: about 30 MB for a 137-run farm in 2026-11, so twice that
 * with headroom. Background sync stops before it would exceed this, so it never evicts its own runs.
 */
export const RUN_DETAIL_STORE_BYTES = 64 * mb;
/** A read keyed by its parameters keeps its most recently observed results up to these bytes. */
function keptUpTo(maxBytes: number): ResourceQueryRetention {
  return { maxEntries: Number.MAX_SAFE_INTEGER, maxBytes };
}
const upstreamRetention: ResourceQueryRetention = {
  maxEntries: Number.MAX_SAFE_INTEGER,
  maxBytes: UPSTREAM_QUERY_MAX_BYTES,
  cohort: 'upstream',
};
type FarmScopedFamily = Extract<ResourceKey, { scope: 'farm' }>['family'];
function farmKey(family: FarmScopedFamily): ResourceKey {
  return { family, scope: 'farm' };
}
function requiredId(params: unknown, field: string): string {
  const value = params && typeof params === 'object' ? Reflect.get(params, field) : undefined;
  if (typeof value !== 'string' || !value) throw new Error(`Resource query requires ${field}`);
  return value;
}

function planningObservationParams(params: unknown): Record<string, unknown> {
  if (params == null) return {};
  if (typeof params !== 'object' || Array.isArray(params))
    throw new Error('Planning observations require an object');
  const { forceRefresh, ...observation } = params as Record<string, unknown>;
  if (forceRefresh !== undefined && forceRefresh !== false)
    throw new Error('Planning observations cannot forceRefresh');
  return observation;
}

function roadmapListObservationParams(params: unknown): Record<string, unknown> {
  const observation = planningObservationParams(params);
  if (observation.search !== undefined && observation.search !== '')
    throw new Error('Roadmap searches are not persisted observations');
  delete observation.search;
  return observation;
}

/** Execution template ids are `<flow>/<name>`; every other selector is one segment. */
function configurationSelector(key: string, item: unknown): boolean {
  if (typeof item !== 'string' || !item || item.includes('\\')) return false;
  const segments = key === 'executionTemplateId' ? item.split('/') : [item];
  return segments.every(
    (segment) => segment && !segment.includes('/') && segment !== '.' && segment !== '..',
  );
}

function configurationParams(
  params: unknown,
  allowed: readonly string[],
  required: readonly string[] = [],
): Record<string, unknown> {
  const input = params ?? {};
  if (typeof input !== 'object' || Array.isArray(input))
    throw new Error('Configuration observations require an object');
  const value = Object.fromEntries(Object.entries(input).filter(([, item]) => item !== undefined));
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error('Configuration observations do not accept commands, paths or credentials');
  for (const key of required) requiredId(value, key);
  for (const [key, item] of Object.entries(value)) {
    if (key === 'unfiltered') {
      if (typeof item !== 'boolean') throw new Error('unfiltered must be a boolean');
    } else if (!configurationSelector(key, item)) {
      throw new Error(`Invalid configuration selector: ${key}`);
    }
  }
  return value;
}

function configurationDependencies(params: unknown): ResourceKey[] {
  const project = params && typeof params === 'object' ? Reflect.get(params, 'project') : undefined;
  // Legacy unmarked reads are stamped too; never admit an unchecked path into a key.
  if (project !== undefined) configurationParams({ project }, ['project'], ['project']);
  return [
    farmKey('configuration'),
    ...(typeof project === 'string'
      ? [{ family: 'configuration' as const, scope: 'farm' as const, project }]
      : []),
    // Source-bound project/template packs become readable through their owning source boundary.
    farmKey('sources'),
  ];
}

const configurationDefinition: ResourceQueryDefinition = {
  persisted: true,
  maxBytes: 2 * mb,
  retention: keptUpTo(8 * mb),
  live: true,
  requiresObservedRead: true,
  normalizeParams: (params) => configurationParams(params, []),
  dependencies: configurationDependencies,
};

function dispatchObservationParams(
  params: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  const value = domainParams(params, allowed);
  for (const [key, item] of Object.entries(value)) {
    if (key === 'machines') {
      if (!Array.isArray(item) || item.some((machine) => typeof machine !== 'string'))
        throw new Error('Dispatch machines must be strings');
      value[key] = [...new Set(item)].sort();
    } else if (key === 'forceRefresh' || key === 'skipPrepare') {
      if (typeof item !== 'boolean') throw new Error(`Dispatch ${key} must be a boolean`);
    } else if ((key === 'flowType' || key === 'variant') && item === null) delete value[key];
    else if (typeof item !== 'string') throw new Error(`Dispatch ${key} must be a string`);
  }
  return value;
}

function workerInventoryParams(params: unknown): Record<string, unknown> {
  if (params == null) return { includeDisconnected: true };
  if (typeof params !== 'object' || Array.isArray(params))
    throw new Error('Worker inventory observations require an object');
  const source = params as Record<string, unknown>;
  if (
    Object.keys(source).some((key) => !['machine', 'machines', 'includeDisconnected'].includes(key))
  )
    throw new Error('Worker inventory observations accept only machine filters');
  if (source.includeDisconnected !== undefined && typeof source.includeDisconnected !== 'boolean')
    throw new Error('includeDisconnected must be a boolean');
  if (
    source.machine !== undefined &&
    (typeof source.machine !== 'string' || !source.machine.trim())
  )
    throw new Error('machine must be a nonempty string');
  if (
    source.machines !== undefined &&
    (!Array.isArray(source.machines) ||
      source.machines.some((machine) => typeof machine !== 'string' || !machine.trim()))
  )
    throw new Error('machines must contain nonempty strings');
  const machines = [
    ...new Set([
      ...(source.machine === undefined ? [] : [source.machine as string]),
      ...((source.machines ?? []) as string[]),
    ]),
  ].sort();
  return {
    includeDisconnected: source.includeDisconnected ?? true,
    ...(machines.length ? { machines } : {}),
  };
}

function gitShowFields(value: Record<string, unknown>): Record<string, unknown> {
  if (value.paths === undefined) return value;
  if (
    value.path !== undefined ||
    !Array.isArray(value.paths) ||
    !value.paths.length ||
    value.paths.some((path) => typeof path !== 'string' || !path)
  )
    throw new Error('git.show requires path or paths');
  for (const path of value.paths) validateWorkspacePath(path);
  if (
    value.have !== undefined &&
    (!Array.isArray(value.have) ||
      value.have.some((id) => typeof id !== 'string' || !/^[0-9a-f]{40}$/i.test(id)))
  )
    throw new Error('Invalid held blob ids');
  if (value.after !== undefined && typeof value.after !== 'string')
    throw new Error('Invalid git.show cursor');
  for (const field of ['maxBytes', 'maxFileBytes'])
    if (
      value[field] !== undefined &&
      (typeof value[field] !== 'number' ||
        !Number.isSafeInteger(value[field]) ||
        Number(value[field]) < 1)
    )
      throw new Error('Invalid git.show page limit');
  return value;
}
const GIT_SHOW_PAGE_FIELDS = ['paths', 'have', 'after', 'maxBytes', 'maxFileBytes'];
function gitShowWorkspaceIdentity(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !GIT_SHOW_PAGE_FIELDS.includes(key)),
  );
}
function gitShowWorkspaceParams(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error('Workspace query requires parameters');
  const value = input as Record<string, unknown>;
  return gitShowFields({
    ...workspaceParams(gitShowWorkspaceIdentity(value)),
    ...(value.paths === undefined
      ? {}
      : Object.fromEntries(GIT_SHOW_PAGE_FIELDS.map((field) => [field, value[field]]))),
  });
}

function workspaceDependencies(params: unknown, nativeReaderId?: string): ResourceKey[] {
  return workspaceDependenciesFor(workspaceParams(params), nativeReaderId);
}
function workspaceRetentionGroups(params: unknown): string[] {
  return workspaceRetentionGroupsFor(workspaceParams(params));
}
function nativeWorkspaceReadDependencies(params: unknown, nativeReaderId?: string): ResourceKey[] {
  return workspaceDependenciesFor(nativeWorkspaceReadParams(params), nativeReaderId);
}
function nativeWorkspaceReadRetentionGroups(params: unknown): string[] {
  return workspaceRetentionGroupsFor(nativeWorkspaceReadParams(params));
}
const workspaceDefinition: ResourceQueryDefinition = {
  live: true,
  requiresObservedRead: true,
  requiresWorkspaceRead: true,
  persisted: true,
  maxBytes: 1 * mb,
  retention: { maxEntries: 200, maxBytes: 2 * 1024 * mb, cohort: 'workspace' },
  retentionGroups: workspaceRetentionGroups,
  normalizeParams: workspaceParams,
  dependencies: workspaceDependencies,
};

const domainDefinition: ResourceQueryDefinition = {
  persisted: true,
  maxBytes: 2 * mb,
  retention: keptUpTo(8 * mb),
  live: true,
  requiresObservedRead: true,
  normalizeParams: (params) => domainParams(params, []),
  dependencies: prAutomationDependencies,
};
const assessmentDefinition: ResourceQueryDefinition = {
  ...domainDefinition,
  dependencies: assessmentDependencies,
};

function prListObservationParams(params: unknown): Record<string, unknown> {
  if (params == null) return {};
  if (typeof params !== 'object' || Array.isArray(params))
    throw new Error('PR list observations require an object');
  const record = params as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => !['project', 'force'].includes(key)) ||
    (record.force !== undefined && record.force !== false)
  )
    throw new Error('PR list observations cannot force a check or supply unregistered selectors');
  const project = record.project;
  if (project === undefined) return {};
  if (
    typeof project !== 'string' ||
    !project ||
    project.trim() !== project ||
    project.length > 256 ||
    /[/\\]/.test(project) ||
    project === '.' ||
    project === '..'
  )
    throw new Error('PR list observations require a valid project identifier');
  return { project };
}

function upstreamRefreshObservationParams(params: unknown): Record<string, never> {
  if (params == null) return {};
  if (
    typeof params !== 'object' ||
    Array.isArray(params) ||
    Object.keys(params).some((key) => key !== 'refresh') ||
    (Reflect.get(params, 'refresh') !== undefined && Reflect.get(params, 'refresh') !== false)
  )
    throw new Error('Upstream observations cannot force a remote check');
  return {};
}

function githubAccountsStoredData(data: unknown): ConfigGitHubAccountsResult {
  const status = data as ConfigGitHubAccountsResult;
  return {
    accounts: status.accounts.map(({ host, login, active }) => ({ host, login, active })),
    checkedAt: status.checkedAt,
    error: status.error,
    observation: upstreamSourceObservation(status),
  };
}

const STORED_UPDATE_ERROR = 'The gateway could not check its source for updates.';
const STORED_UPDATE_OBSERVATION_ERROR = 'The last gateway update check did not complete.';
const STORED_OPERATION_MESSAGE: Record<CheckoutUpdateOperation['phase'], string> = {
  running: 'Gateway update in progress.',
  complete: 'Gateway update finished.',
  error: 'Gateway update did not complete.',
};

/** Durable update facts only: Git/process diagnostics, paths and PIDs stay in the live reply. */
function gatewayStatusStoredData(data: unknown): GatewayStatusResult {
  const status = data as GatewayStatusResult;
  const { update, observation } = status;
  const operation = update.operation;
  return {
    version: status.version,
    update: {
      ...(update.canUpdate === undefined ? {} : { canUpdate: update.canUpdate }),
      updateAvailable: update.updateAvailable,
      commitsBehind: update.commitsBehind,
      commitsAhead: update.commitsAhead,
      branch: update.branch,
      localSha: update.localSha,
      remoteSha: update.remoteSha,
      lastChecked: update.lastChecked,
      updateCommand: update.updateCommand,
      error: update.error ? STORED_UPDATE_ERROR : null,
      ...(operation
        ? {
            operation: {
              id: operation.id,
              phase: operation.phase,
              message: STORED_OPERATION_MESSAGE[operation.phase],
              updatedAt: operation.updatedAt,
              localSha: operation.localSha,
              targetSha: operation.targetSha,
              ...(operation.desktopRebuildRequired === undefined
                ? {}
                : { desktopRebuildRequired: operation.desktopRebuildRequired }),
              ...(operation.gatewayRestartRequired === undefined
                ? {}
                : { gatewayRestartRequired: operation.gatewayRestartRequired }),
            },
          }
        : {}),
    },
    releaseNotes: status.releaseNotes,
    capabilities: status.capabilities,
    ...(status.voiceStt ? { voiceStt: status.voiceStt } : {}),
    ...(observation
      ? {
          observation: {
            status: observation.status,
            ...(observation.observedAt === undefined ? {} : { observedAt: observation.observedAt }),
            ...(observation.error
              ? {
                  error: { code: observation.error.code, message: STORED_UPDATE_OBSERVATION_ERROR },
                }
              : {}),
          },
        }
      : {}),
  };
}

/** A local slot answer (no PR lookup applies) is explicit, not a missing upstream observation. */
function prForSlotSourceObservation(data: unknown): UpstreamObservation | null | undefined {
  return data && typeof data === 'object' && Reflect.get(data, 'source') === 'local'
    ? null
    : upstreamSourceObservation(data);
}

/** Only a runner with no catalog source answers without an observation; collected sources never do. */
function runnerModelCatalogSourceObservation(
  data: unknown,
): UpstreamObservation | null | undefined {
  const observation = upstreamSourceObservation(data);
  if (observation !== undefined || !data || typeof data !== 'object') return observation;
  return Reflect.get(data, 'status') === 'unsupported' &&
    Reflect.get(data, 'source') === 'unsupported'
    ? null
    : undefined;
}

/**
 * Legacy reads are stamped too: identity fields are picked so `force` never names another
 * observation, and an identity the observation refuses reads without its upstream key.
 */
function prDetailDependencies(
  method: string,
  identity: () => unknown,
  local: ResourceKey[],
): ResourceKey[] {
  let normalized: unknown;
  try {
    normalized = identity();
  } catch {
    return local;
  }
  return [
    {
      family: 'upstream',
      integration: 'github',
      queryId: `${method}:${canonicalResourceJson(normalized)}`,
    },
    ...local,
  ];
}

function paramField(params: unknown, field: string): unknown {
  return params && typeof params === 'object' ? Reflect.get(params, field) : undefined;
}

const prDetailDefinition = {
  persisted: true,
  maxBytes: UPSTREAM_QUERY_MAX_BYTES,
  retention: upstreamRetention,
  timeoutMs: 30_000,
  live: true,
  collector: 'github',
  sourceObservation: upstreamSourceObservation,
} as const;

export function upstreamSourceObservation(data: unknown): UpstreamObservation | undefined {
  const observation =
    data && typeof data === 'object' ? Reflect.get(data, 'observation') : undefined;
  if (observation === undefined) return undefined;
  if (
    !observation ||
    typeof observation !== 'object' ||
    !['ready', 'stale', 'error'].includes(observation.status) ||
    (observation.observedAt !== undefined &&
      (!Number.isFinite(observation.observedAt) || observation.observedAt <= 0)) ||
    (observation.status === 'ready' && observation.observedAt === undefined) ||
    (observation.status === 'ready' && observation.error !== undefined) ||
    (observation.error !== undefined &&
      (!observation.error ||
        typeof observation.error.code !== 'string' ||
        typeof observation.error.message !== 'string'))
  )
    throw new Error('The gateway supplied an invalid upstream observation');
  return {
    status: observation.status,
    ...(observation.observedAt === undefined ? {} : { observedAt: observation.observedAt }),
    ...(observation.error
      ? { error: { code: observation.error.code, message: observation.error.message } }
      : {}),
  };
}

function machineParams(params: unknown, extra: readonly string[] = []): Record<string, unknown> {
  const value = domainParams(params, ['machine', 'machines', ...extra]);
  const selectors = (one: string, many: string): string[] => {
    const list = value[many] ?? [];
    if (!Array.isArray(list)) throw new Error(`${many} must be a list`);
    const all: unknown[] = value[one] === undefined ? list : [value[one], ...list];
    return [...new Set(all.map((entry) => domainId(entry, one)))].sort();
  };
  const selected = selectors('machine', 'machines');
  const scoped = selectors('project', 'projects');
  return {
    ...(selected.length ? { machines: selected } : {}),
    ...(scoped.length ? { projects: scoped } : {}),
  };
}

function chatArchiveParams(params: unknown): Record<string, unknown> {
  const { limit, ...session } = domainParams(params, ['sessionId', 'limit']);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || Number(limit) < 1))
    throw new Error('Invalid chat history limit');
  return { ...sessionContextParams(session), ...(limit === undefined ? {} : { limit }) };
}

/** Closed to runtime registration. Each migration changes its owning definition here. */
export const RESOURCE_QUERY_DEFINITIONS = {
  [Methods.GATEWAY_STATUS]: {
    persisted: true,
    maxBytes: UPSTREAM_QUERY_MAX_BYTES,
    retention: upstreamRetention,
    timeoutMs: 60_000,
    live: true,
    collector: 'gateway-update',
    sourceObservation: upstreamSourceObservation,
    persistedData: gatewayStatusStoredData,
    normalizeParams: upstreamRefreshObservationParams,
    dependencies: () => [{ family: 'gateway-update', scope: 'gateway' }],
  },
  [Methods.CONFIG_GITHUB_ACCOUNTS]: {
    persisted: true,
    maxBytes: UPSTREAM_QUERY_MAX_BYTES,
    retention: upstreamRetention,
    timeoutMs: 30_000,
    live: true,
    collector: 'github',
    sourceObservation: upstreamSourceObservation,
    persistedData: githubAccountsStoredData,
    normalizeParams: upstreamRefreshObservationParams,
    dependencies: () => [
      {
        family: 'upstream',
        integration: 'github',
        queryId: `${Methods.CONFIG_GITHUB_ACCOUNTS}:{}`,
      },
    ],
  },
  [Methods.PR_LIST]: {
    persisted: true,
    maxBytes: UPSTREAM_QUERY_MAX_BYTES,
    retention: upstreamRetention,
    timeoutMs: 30_000,
    live: true,
    collector: 'github',
    sourceObservation: upstreamSourceObservation,
    normalizeParams: prListObservationParams,
    // Runs, slots and workers only place PRs on slots, every run write and worker change advances
    // them, and each read loads the whole fleet. A GitHub change is still read at once.
    rereadIntervalMs: { runs: 30_000, slots: 30_000, workers: 30_000 },
    dependencies: (params: unknown) => {
      const project =
        params && typeof params === 'object' ? Reflect.get(params, 'project') : undefined;
      const normalized = prListObservationParams(project === undefined ? {} : { project });
      return [
        {
          family: 'upstream',
          integration: 'github',
          queryId: `${Methods.PR_LIST}:${canonicalResourceJson(normalized)}`,
        },
        farmKey('runs'),
        farmKey('slots'),
        farmKey('workers'),
        farmKey('configuration'),
        farmKey('sources'),
      ];
    },
  },
  // PR detail observations; `force` stays an explicit read of the same observation.
  [Methods.PR_STATUS]: {
    ...prDetailDefinition,
    persistedData: prStatusStoredData,
    normalizeParams: prStatusObservationParams,
    dependencies: (params: unknown) =>
      prDetailDependencies(
        Methods.PR_STATUS,
        () =>
          prStatusObservationParams({
            pr: paramField(params, 'pr'),
            project: paramField(params, 'project'),
          }),
        [farmKey('runs'), farmKey('configuration'), farmKey('sources')],
      ),
  },
  [Methods.PR_FOR_SLOT]: {
    ...prDetailDefinition,
    sourceObservation: prForSlotSourceObservation,
    persistedData: prForSlotStoredData,
    normalizeParams: prForSlotObservationParams,
    dependencies: (params: unknown) =>
      prDetailDependencies(
        Methods.PR_FOR_SLOT,
        () => prForSlotObservationParams({ slotId: paramField(params, 'slotId') }),
        [farmKey('slots'), farmKey('configuration'), farmKey('sources')],
      ),
  },
  [Methods.PR_REVIEW_COMMENTS]: {
    ...prDetailDefinition,
    persistedData: prReviewCommentsStoredData,
    normalizeParams: prReviewCommentsObservationParams,
    dependencies: (params: unknown) =>
      prDetailDependencies(
        Methods.PR_REVIEW_COMMENTS,
        () =>
          prReviewCommentsObservationParams({
            pr: paramField(params, 'pr'),
            repo: paramField(params, 'repo'),
          }),
        [],
      ),
  },
  [Methods.RUNNER_MODEL_CATALOG]: {
    persisted: true,
    maxBytes: UPSTREAM_QUERY_MAX_BYTES,
    retention: upstreamRetention,
    timeoutMs: 30_000,
    live: true,
    collector: 'providers',
    sourceObservation: runnerModelCatalogSourceObservation,
    persistedData: runnerModelCatalogStoredData,
    normalizeParams: runnerModelCatalogObservationParams,
    dependencies: (params: unknown) => [runnerModelCatalogResourceKey(params)],
  },
  // Per-machine runner seats; forceRefresh stays an imperative read.
  [Methods.PROVIDER_ACCOUNTS_SNAPSHOT]: {
    persisted: true,
    maxBytes: UPSTREAM_QUERY_MAX_BYTES,
    retention: upstreamRetention,
    timeoutMs: 45_000,
    live: true,
    collector: 'providers',
    sourceObservation: upstreamSourceObservation,
    persistedData: providerAccountsStoredData,
    normalizeParams: providerAccountsObservationParams,
    dependencies: providerAccountsDependencies,
  },
  // Principal-scoped preferences share the reader's owner profile key; SET stays imperative.
  [Methods.RUNNER_VISIBLE_MODELS_GET]: {
    persisted: true,
    maxBytes: 1 * mb,
    retention: { maxEntries: 16, maxBytes: 1 * mb },
    live: true,
    requiresObservedRead: true,
    persistedData: runnerVisibleModelsStoredData,
    normalizeParams: runnerVisibleModelsObservationParams,
    dependencies: (_params: unknown, readerId?: string) => {
      if (!readerId) throw new Error('Visible model preferences require the authenticated reader');
      return [{ family: 'profiles', scope: 'owner', ownerId: readerId }];
    },
  },
  // The farm's drops; drop.push stays imperative.
  [Methods.DROP_LIST]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: { maxEntries: 1, maxBytes: 2 * mb },
    live: true,
    requiresObservedRead: true,
    normalizeParams: (params: unknown) => domainParams(params, []),
    dependencies: () => [farmKey('clipboard')],
  },
  // Named by the exact revision pair, whose files never change, so no write invalidates it.
  [Methods.DROP_COMPARE]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: { maxEntries: 16, maxBytes: 4 * mb },
    live: false,
    normalizeParams: (params: unknown) => idParams(params, ['id', 'baseSha256', 'headSha256']),
    dependencies: () => [],
  },
  // D07 observations. Their imperative siblings are deliberately absent.
  [Methods.PR_WATCH_LIST]: domainDefinition,
  [Methods.PR_WATCH_GET]: {
    ...domainDefinition,
    normalizeParams: (params: unknown) => idParams(params, ['id']),
  },
  [Methods.PR_RULES_LIST]: domainDefinition,
  [Methods.PR_REVIEW_REQUEST_GET]: {
    ...domainDefinition,
    normalizeParams: (params: unknown) => idParams(params, ['id']),
  },
  [Methods.PR_PUSH_LIST]: domainDefinition,
  [Methods.ASSESSMENT_LIST]: {
    ...assessmentDefinition,
    normalizeParams: assessmentHistoryParams,
  },
  [Methods.ASSESSMENT_GET]: {
    ...assessmentDefinition,
    normalizeParams: (params: unknown) => idParams(params, ['id']),
  },
  [Methods.ASSESSMENT_SUMMARY]: assessmentDefinition,
  [Methods.ASSESSMENT_REPORT]: {
    ...assessmentDefinition,
    // The no-id variant creates an artifact and must remain an explicit command.
    normalizeParams: (params: unknown) => idParams(params, ['id']),
  },
  [Methods.ASSESSMENT_STATUS]: {
    ...assessmentDefinition,
    dependencies: () => [...assessmentDependencies(), farmKey('configuration')],
  },
  [Methods.DECISION_ADVICE_GET]: {
    ...assessmentDefinition,
    normalizeParams: (params: unknown) => idParams(params, ['runId', 'decisionId']),
    dependencies: (params: unknown) => [
      ...assessmentDependencies(),
      { family: 'run', runId: String(idParams(params, ['runId', 'decisionId']).runId) },
      farmKey('decisions'),
      farmKey('configuration'),
    ],
  },
  [Methods.FAILURE_TRIAGE_GET]: {
    ...assessmentDefinition,
    normalizeParams: triageParams,
    dependencies: (params: unknown) => [
      ...assessmentDependencies(),
      { family: 'run', runId: String(triageParams(params).runId) },
      { family: 'artifacts', runId: String(triageParams(params).runId) },
      farmKey('configuration'),
    ],
  },
  [Methods.ANALYTICS_QUERY]: {
    ...domainDefinition,
    normalizeParams: analyticsParams,
    // Dimensions/scannedRuns cover every record read for the range, even on a project filter.
    dependencies: () => [farmKey('analytics')],
  },
  [Methods.COPILOT_STATUS]: {
    ...domainDefinition,
    timeoutMs: 10_000,
    rereadIntervalMs: { runs: 30_000, workers: 15_000, slots: 30_000 },
    dependencies: () => [
      copilotRuntimeKey,
      farmKey('runs'),
      farmKey('slots'),
      farmKey('workers'),
      farmKey('configuration'),
      farmKey('sources'),
    ],
  },
  [Methods.COPILOT_SOUL_GET]: {
    ...domainDefinition,
    persisted: false,
    timeoutMs: 10_000,
    dependencies: () => [copilotRuntimeKey],
  },
  [Methods.COPILOT_MEMORY_GET]: {
    ...domainDefinition,
    persisted: false,
    timeoutMs: 10_000,
    dependencies: () => [copilotRuntimeKey],
  },
  [Methods.CHAT_CONTEXT]: {
    ...domainDefinition,
    dependencies: () => [
      copilotRuntimeKey,
      farmKey('runs'),
      farmKey('slots'),
      farmKey('decisions'),
      { family: 'planning', collection: 'dispatch-queue' },
    ],
  },
  [Methods.CHAT_OBSERVER_EVIDENCE]: {
    ...domainDefinition,
    normalizeParams: observerEvidenceParams,
    dependencies: () => [copilotRuntimeKey],
  },
  [Methods.CHAT_SESSION_CONTEXT]: {
    ...domainDefinition,
    normalizeParams: sessionContextParams,
    dependencies: (params: unknown) => [
      copilotRuntimeKey,
      { ...copilotRuntimeKey, sessionId: String(sessionContextParams(params).sessionId) },
    ],
  },
  [Methods.DISPATCH_CANDIDATES]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: { maxEntries: 50, maxBytes: 8 * mb },
    timeoutMs: 60_000,
    live: true,
    normalizeParams: (params: unknown) =>
      dispatchObservationParams(params, [
        'project',
        'flowType',
        'machines',
        'targetBranch',
        'ticketOrPr',
        'app',
        'prepareProfile',
        'skipPrepare',
        'forceRefresh',
        'lane',
        'familyId',
        'variant',
        'runner',
        'model',
      ]),
    dependencies: (params: unknown) => {
      const runner =
        params && typeof params === 'object' ? Reflect.get(params, 'runner') : undefined;
      return [
        farmKey('slots'),
        farmKey('node'),
        { family: 'capabilities' },
        farmKey('runs'),
        ...configurationDependencies(params),
        ...(typeof runner === 'string' ? [runnerModelCatalogResourceKey({ runner })] : []),
      ];
    },
  },
  [Methods.DISPATCH_MATCH_PROJECT]: {
    persisted: true,
    maxBytes: 1 * mb,
    retention: { maxEntries: 100, maxBytes: 2 * mb },
    live: true,
    normalizeParams: (params: unknown) => {
      const value = dispatchObservationParams(params, ['ticketOrPr', 'flowType']);
      requiredId(value, 'ticketOrPr');
      const ticket = String(value.ticketOrPr).trim();
      value.ticketOrPr = ticket;
      if (jiraTicketKey(ticket)) delete value.flowType;
      return value;
    },
    dependencies: configurationDependencies,
  },
  [Methods.CONFIG_PROJECTS]: {
    ...configurationDefinition,
    retention: { maxEntries: 1, maxBytes: 2 * mb },
  },
  [Methods.CONFIG_POOLS]: configurationDefinition,
  [Methods.CONFIG_EXTERNAL_FILES_GET]: { ...configurationDefinition, persisted: false },
  [Methods.CONFIG_SESSION_TRANSPORT_GET]: configurationDefinition,
  [Methods.CONFIG_POOL]: {
    ...configurationDefinition,
    normalizeParams: (params: unknown) => configurationParams(params, ['machine'], ['machine']),
  },
  [Methods.CONFIG_POOL_RAW]: {
    ...configurationDefinition,
    normalizeParams: (params: unknown) => configurationParams(params, ['machine'], ['machine']),
  },
  [Methods.CONFIG_PROJECT]: {
    ...configurationDefinition,
    normalizeParams: (params: unknown) => configurationParams(params, ['project'], ['project']),
  },
  [Methods.PROJECT_INTEGRATION_STATUS]: {
    ...configurationDefinition,
    normalizeParams: (params: unknown) => configurationParams(params, ['project']),
  },
  [Methods.PROJECT_SOURCE_STATUS]: configurationDefinition,
  [Methods.PROJECT_OPERATION]: {
    ...configurationDefinition,
    // A plan carries diffs of the operator's files, and lives a day at most.
    persisted: false,
    maxBytes: 16 * mb,
    retention: { maxEntries: 2, maxBytes: 16 * mb },
    normalizeParams: (params: unknown) => idParams(params, ['operationId']),
  },
  [Methods.CONFIG_TEMPLATES]: {
    ...configurationDefinition,
    normalizeParams: (params: unknown) => configurationParams(params, ['project'], ['project']),
  },
  [Methods.CONFIG_TEMPLATE_OPTIONS]: {
    ...configurationDefinition,
    normalizeParams: (params: unknown) => {
      const value = configurationParams(
        params,
        [
          'project',
          'flowType',
          'platform',
          'runMode',
          'domain',
          'executionTemplateId',
          'unfiltered',
        ],
        ['project'],
      );
      if (value.unfiltered !== true) requiredId(value, 'flowType');
      return value;
    },
  },
  [Methods.CONFIG_TEMPLATE_PREVIEW]: {
    ...configurationDefinition,
    normalizeParams: (params: unknown) =>
      configurationParams(
        params,
        [
          'project',
          'flowType',
          'executionTemplateId',
          'executionTemplateSourceId',
          'executionTemplateSha256',
        ],
        ['project', 'flowType'],
      ),
  },
  [Methods.LLM_CONFIG_GET]: configurationDefinition,
  [Methods.LLM_AUTH_LIST]: configurationDefinition,
  [Methods.LLM_TIERS]: configurationDefinition,
  [Methods.NATIVE_SESSION_READ]: {
    persisted: true,
    maxBytes: 20 * mb,
    retention: { maxEntries: 10, maxBytes: 20 * mb },
    live: true,
    ...nativeHistoryReadPolicy,
    dependencies: (params: unknown, nativeReaderId?: string) =>
      nativeObservationDependencies(Methods.NATIVE_SESSION_READ, params, nativeReaderId ?? ''),
  },
  [Methods.NATIVE_SESSION_LIST]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: { maxEntries: 1, maxBytes: 2 * mb },
    live: true,
    requiresObservedRead: true,
    dependencies: (params: unknown, nativeReaderId?: string) =>
      nativeObservationDependencies(Methods.NATIVE_SESSION_LIST, params, nativeReaderId ?? ''),
  },
  [Methods.NATIVE_SESSION_CATALOG]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: { maxEntries: 1, maxBytes: 2 * mb },
    live: true,
    requiresObservedRead: true,
    dependencies: (params: unknown, nativeReaderId?: string) =>
      nativeObservationDependencies(Methods.NATIVE_SESSION_CATALOG, params, nativeReaderId ?? ''),
  },
  [Methods.NATIVE_PROFILE_LIST]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: { maxEntries: 10, maxBytes: 2 * mb },
    live: true,
    requiresObservedRead: true,
    dependencies: (params: unknown, nativeReaderId?: string) =>
      nativeObservationDependencies(Methods.NATIVE_PROFILE_LIST, params, nativeReaderId ?? ''),
  },
  [Methods.NATIVE_PROFILE_STATUS]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: { maxEntries: 10, maxBytes: 2 * mb },
    live: true,
    requiresObservedRead: true,
    dependencies: (params: unknown, nativeReaderId?: string) =>
      nativeObservationDependencies(Methods.NATIVE_PROFILE_STATUS, params, nativeReaderId ?? ''),
  },
  [Methods.FS_LIST]: workspaceDefinition,
  [Methods.FS_READ]: workspaceDefinition,
  [Methods.GIT_STATUS]: workspaceDefinition,
  [Methods.GIT_DIFF]: { ...workspaceDefinition, maxBytes: 5 * mb },
  [Methods.GIT_SHOW]: {
    ...workspaceDefinition,
    normalizeParams: gitShowWorkspaceParams,
    dependencies: (value) =>
      workspaceDependencies(gitShowWorkspaceIdentity(value as Record<string, unknown>)),
    retentionGroups: (value) =>
      workspaceRetentionGroups(gitShowWorkspaceIdentity(value as Record<string, unknown>)),
  },
  [Methods.GIT_BRANCH_DIFF]: workspaceDefinition,
  [Methods.NATIVE_SESSION_WORKSPACE_LIST]: workspaceDefinition,
  [Methods.NATIVE_SESSION_WORKSPACE_READ]: {
    ...workspaceDefinition,
    normalizeParams: nativeWorkspaceReadParams,
    dependencies: nativeWorkspaceReadDependencies,
    retentionGroups: nativeWorkspaceReadRetentionGroups,
  },
  [Methods.NATIVE_SESSION_WORKSPACE_CHANGES]: workspaceDefinition,
  [Methods.NATIVE_SESSION_WORKSPACE_DIFF]: { ...workspaceDefinition, maxBytes: 5 * mb },

  [Methods.TMUX_WORKER_LIST]: {
    requiresObservedRead: true,
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(4 * mb),
    timeoutMs: 10_000,
    live: true,
    normalizeParams: workerInventoryParams,
    dependencies: (params: unknown) => {
      const machines = (workerInventoryParams(params).machines ?? []) as string[];
      return [
        farmKey('workers'),
        ...machines.map((nodeId) => ({ family: 'workers' as const, nodeId })),
      ];
    },
  },
  [Methods.DISPATCH_QUEUE_LIST]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: { maxEntries: 1, maxBytes: 2 * mb },
    live: true,
    normalizeParams: planningObservationParams,
    dependencies: () => [{ family: 'planning', collection: 'dispatch-queue' }],
  },
  [Methods.WORK_GRAPH_LIST]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(2 * mb),
    live: true,
    normalizeParams: planningObservationParams,
    dependencies: () => [{ family: 'planning', collection: 'work-graphs' }],
  },
  [Methods.WORK_GRAPH_GET]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(16 * mb),
    live: true,
    normalizeParams: planningObservationParams,
    dependencies: (params: unknown) => [
      {
        family: 'planning',
        collection: 'work-graphs',
        itemId: requiredId(params, 'graphId'),
      },
    ],
  },
  [Methods.WORK_GRAPH_CARD_LIST]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(16 * mb),
    live: true,
    normalizeParams: planningObservationParams,
    dependencies: (params: unknown) => [
      {
        family: 'planning',
        collection: 'work-graphs',
        itemId: requiredId(params, 'graphId'),
      },
    ],
  },
  [Methods.BACKLOG_LIST]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(2 * mb),
    live: true,
    normalizeParams: planningObservationParams,
    dependencies: () => [{ family: 'planning', collection: 'backlog' }],
  },
  [Methods.ROADMAP_LIST]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(2 * mb),
    live: true,
    normalizeParams: roadmapListObservationParams,
    dependencies: () => [
      { family: 'planning', collection: 'roadmap' },
      { family: 'planning', collection: 'backlog' },
      farmKey('runs'),
    ],
  },
  [Methods.ROADMAP_GET]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(16 * mb),
    live: true,
    normalizeParams: planningObservationParams,
    dependencies: (params: unknown) => [
      { family: 'planning', collection: 'roadmap' },
      { family: 'planning', collection: 'roadmap', itemId: requiredId(params, 'itemId') },
      { family: 'planning', collection: 'backlog' },
      { family: 'planning', collection: 'work-graphs' },
      farmKey('runs'),
    ],
  },
  [Methods.SOURCES_STATUS]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: { maxEntries: 1, maxBytes: 2 * mb },
    timeoutMs: 120_000,
    live: true,
    dependencies: () => [farmKey('sources')],
  },
  [Methods.RUN_LIST]: {
    persisted: true,
    maxBytes: 20 * mb,
    retention: keptUpTo(20 * mb),
    live: true,
    dependencies: () => [farmKey('runs')],
    // Every write to any run changes the farm runs key, several times a minute on a busy farm.
    rereadIntervalMs: { runs: 30_000 },
  },
  // Background sync stores every listed run's details (ADR-071 Amendment 2), so bytes bound it.
  [Methods.RUN_SEARCH_ARTIFACTS]: {
    persisted: true,
    maxBytes: 128 * 1024,
    retention: { maxEntries: 32, maxBytes: 1024 * 1024 },
    live: true,
    dependencies: (params: unknown) => [
      { family: 'artifacts', runId: requiredId(params, 'runId') },
    ],
  },
  [Methods.RUN_GET]: {
    persisted: true,
    maxBytes: 20 * mb,
    retention: keptUpTo(RUN_DETAIL_STORE_BYTES),
    // Ordinary reads inspect the live publication source and retained evidence.
    // Match their bounded verification window instead of the generic 15-second RPC limit.
    timeoutMs: 120_000,
    live: true,
    // The gateway advances this run's key when a run it serves facts of changes (review-round
    // budget of its PR, prior review generations), so unrelated run changes cost no reread.
    dependencies: (params: unknown) => [{ family: 'run', runId: requiredId(params, 'runId') }],
  },
  [Methods.DECISION_LIST]: {
    persisted: true,
    maxBytes: 10 * mb,
    retention: keptUpTo(10 * mb),
    live: true,
    dependencies: () => [farmKey('decisions')],
  },
  [Methods.FAMILY_OBSERVABILITY_GET]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(16 * mb),
    live: true,
    dependencies: (params: unknown) => [
      { family: 'family', familyId: requiredId(params, 'familyId') },
      // Retrospectives re-derive consumption from feedback and monitor observations.
      farmKey('decisions'),
    ],
  },
  [Methods.RUN_RECIPE_RUNS_FOR_RUN]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(32 * mb),
    timeoutMs: 60_000,
    live: true,
    dependencies: (params: unknown) => [
      { family: 'run', runId: requiredId(params, 'runId') },
      { family: 'artifacts', runId: requiredId(params, 'runId') },
    ],
  },
  [Methods.RUN_SLOT_HISTORY]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(4 * mb),
    live: true,
    dependencies: () => [farmKey('runs'), farmKey('slots')],
  },
  [Methods.RUN_FOR_SLOT]: {
    persisted: true,
    maxBytes: 20 * mb,
    retention: keptUpTo(40 * mb),
    live: true,
    dependencies: (params: unknown) => [
      farmKey('runs'),
      { family: 'slot', slotId: requiredId(params, 'slotId') },
    ],
  },
  [Methods.RUN_RECIPE_RUNS_FOR_SLOT]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(16 * mb),
    timeoutMs: 60_000,
    live: true,
    dependencies: (params: unknown) => [
      farmKey('runs'),
      { family: 'slot', slotId: requiredId(params, 'slotId') },
    ],
  },
  [Methods.RUN_TAGS_LIST]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(2 * mb),
    live: true,
    dependencies: () => [farmKey('runs')],
  },
  [Methods.FLEET_STATUS]: {
    requiresObservedRead: true,
    persisted: true,
    maxBytes: 2 * mb,
    retention: { maxEntries: 1, maxBytes: 2 * mb },
    live: true,
    normalizeParams: (params: unknown) => {
      if (params == null) return {};
      if (
        typeof params !== 'object' ||
        Array.isArray(params) ||
        Object.keys(params).some((key) => key !== 'forceRefresh') ||
        (Reflect.get(params, 'forceRefresh') !== undefined &&
          Reflect.get(params, 'forceRefresh') !== false)
      )
        throw new Error(
          'Fleet observations cannot forceRefresh; use fleet.refresh outside the cache',
        );
      return {};
    },
    dependencies: () => [farmKey('slots')],
  },
  [Methods.NODES_LIST]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: { maxEntries: 1, maxBytes: 2 * mb },
    timeoutMs: 10_000,
    live: true,
    dependencies: () => [farmKey('node')],
  },
  [Methods.RUNTIME_CAPABILITY_LIST]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(2 * mb),
    live: true,
    dependencies: () => [{ family: 'capabilities' }, farmKey('sources')],
  },
  [Methods.RUNTIME_CAPABILITY_STATUS]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(2 * mb),
    live: true,
    dependencies: () => [{ family: 'capabilities' }, farmKey('sources')],
  },
  [Methods.RUNTIME_CAPABILITY_CLAIMS]: {
    persisted: true,
    maxBytes: 1 * mb,
    retention: keptUpTo(2 * mb),
    live: true,
    dependencies: (params: unknown) => {
      const machine =
        params && typeof params === 'object' && typeof Reflect.get(params, 'machine') === 'string'
          ? (Reflect.get(params, 'machine') as string)
          : undefined;
      return [
        { family: 'capabilities' },
        { family: 'capability-claims', ...(machine ? { machine } : {}) },
        farmKey('slots'),
      ];
    },
  },
  [Methods.WORKBENCH_LIST]: {
    persisted: true,
    maxBytes: 1 * mb,
    retention: keptUpTo(4 * mb),
    live: true,
    dependencies: () => [
      { family: 'workbench', scope: 'list' },
      farmKey('runs'),
      farmKey('slots'),
      farmKey('workers'),
      { family: 'capabilities' },
      { family: 'capability-claims' },
      { family: 'copilot', ownerId: 'gateway-copilot' },
      farmKey('pr-automation'),
      { family: 'planning', collection: 'work-graphs' },
    ],
  },
  [Methods.WORKBENCH_GET]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(4 * mb),
    live: true,
    dependencies: (params: unknown) => {
      const rowKey =
        params && typeof params === 'object' && typeof Reflect.get(params, 'key') === 'string'
          ? (Reflect.get(params, 'key') as string)
          : '';
      const ref = parseWorkbenchRowKey(rowKey);
      return [
        ...(rowKey ? [{ family: 'workbench' as const, rowKey }] : []),
        ...(ref?.entity === 'native'
          ? [{ family: 'progress' as const, nodeId: ref.executionNodeId, sessionId: ref.sessionId }]
          : []),
        { family: 'workbench', scope: 'list' },
        farmKey('runs'),
        farmKey('slots'),
        farmKey('workers'),
        { family: 'capabilities' },
        { family: 'capability-claims' },
        { family: 'copilot', ownerId: 'gateway-copilot' },
        // The detail shows each linked PR's CI, as the list does.
        farmKey('pr-automation'),
      ];
    },
  },
  [Methods.TASK_PROGRESS]: {
    requiresObservedRead: true,
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(2 * mb),
    live: true,
    rereadIntervalMs: { run: 10_000, progress: 5_000 },
    dependencies: (params: unknown) => {
      const runId = params && typeof params === 'object' ? Reflect.get(params, 'runId') : undefined;
      // A list row's summary shows no acceptance or evidence data, so it skips the
      // evidence-only `artifacts` changes a full read follows.
      if (typeof runId === 'string' && runId)
        return [
          { family: 'progress', runId },
          { family: 'run', runId },
          ...(params && typeof params === 'object' && Reflect.get(params, 'summary') === true
            ? []
            : [{ family: 'artifacts' as const, runId }]),
        ];
      return [{ family: 'slot', slotId: requiredId(params, 'slotId') }];
    },
  },
  // ADR-071 Amendment 2: reads that screens used to send straight to the gateway. A read is
  // `live` only where every writer of its state publishes its keys; the others show their stored
  // result and reread when opened.
  [Methods.RUNTIME_POSTURE_STATUS]: {
    persisted: true,
    maxBytes: 1 * mb,
    retention: keptUpTo(16 * mb),
    live: true,
    normalizeParams: (params: unknown) => idParams(params, ['runId']),
    dependencies: (params: unknown) => [
      { family: 'run', runId: requiredId(params, 'runId') },
      { family: 'capabilities' },
      farmKey('sources'),
    ],
  },
  [Methods.RESOURCE_LIST]: {
    persisted: true,
    maxBytes: 1 * mb,
    retention: keptUpTo(16 * mb),
    live: true,
    normalizeParams: (params: unknown) => idParams(params, ['slotId']),
    dependencies: (params: unknown) => [
      { family: 'slot', slotId: requiredId(params, 'slotId') },
      farmKey('configuration'),
      farmKey('sources'),
    ],
  },
  // Probes slots and asks nodes for their panes, so changes never reread it on their own.
  [Methods.RESOURCE_PRESSURE_SNAPSHOT]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(8 * mb),
    live: false,
    normalizeParams: (params: unknown) => machineParams(params, ['project', 'projects']),
    dependencies: () => [],
  },
  [Methods.RESOURCE_PRESSURE_HISTORY]: {
    persisted: true,
    maxBytes: 1 * mb,
    retention: keptUpTo(8 * mb),
    live: true,
    normalizeParams: (params: unknown) => machineParams(params),
    dependencies: (params: unknown) => {
      const machines = (machineParams(params).machines ?? []) as string[];
      // Every node sample advances the farm slots key, which covers an unfiltered read.
      return machines.length
        ? machines.map((nodeId) => ({ family: 'pressure' as const, nodeId }))
        : [farmKey('slots')];
    },
  },
  // Joins per-machine inventories with live claims; `refresh` stays an imperative probe.
  [Methods.DEVICE_INVENTORY_FLEET]: {
    persisted: true,
    maxBytes: 1 * mb,
    retention: keptUpTo(4 * mb),
    live: true,
    normalizeParams: (params: unknown) => {
      const { refresh, ...observation } = domainParams(params, ['machine', 'refresh']);
      if (refresh !== undefined && refresh !== false)
        throw new Error('Fleet device observations cannot refresh');
      return observation;
    },
    dependencies: () => [
      { family: 'capabilities' },
      { family: 'capability-claims' },
      farmKey('slots'),
    ],
  },
  // Runs simctl and adb on a cache miss; `refresh` stays an imperative probe.
  [Methods.RESOURCE_DEVICE_INVENTORY]: {
    persisted: true,
    maxBytes: 1 * mb,
    retention: keptUpTo(8 * mb),
    live: false,
    normalizeParams: (params: unknown) => {
      const { refresh, ...observation } = domainParams(params, ['slotId', 'refresh']);
      if (refresh !== undefined && refresh !== false)
        throw new Error('Device inventory observations cannot refresh');
      return idParams(observation, ['slotId']);
    },
    dependencies: () => [],
  },
  [Methods.SLOT_ACTION_LIST]: {
    persisted: true,
    maxBytes: 1 * mb,
    retention: keptUpTo(8 * mb),
    live: true,
    normalizeParams: (params: unknown) => {
      const value = domainParams(params, ['slotId', 'placement']);
      domainId(value.slotId, 'slotId');
      if (value.placement !== undefined) domainId(value.placement, 'placement');
      return value;
    },
    dependencies: (params: unknown) => [
      { family: 'slot', slotId: requiredId(params, 'slotId') },
      farmKey('configuration'),
      farmKey('sources'),
    ],
  },
  [Methods.FS_INDEX]: workspaceIndexDefinition,
  [Methods.NATIVE_SESSION_WORKSPACE_INDEX]: workspaceIndexDefinition,
  // Spec files are also edited outside the gateway, and nothing watches them yet.
  [Methods.BACKLOG_SPEC_GET]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(16 * mb),
    live: false,
    normalizeParams: (params: unknown) => idParams(params, ['itemId']),
    dependencies: () => [{ family: 'planning', collection: 'backlog' }],
  },
  // Whether the refinement's tmux session exists is not observed.
  [Methods.BACKLOG_REFINEMENT_SESSION_GET]: {
    persisted: true,
    maxBytes: 256 * 1024,
    retention: keptUpTo(2 * mb),
    live: false,
    normalizeParams: (params: unknown) => idParams(params, ['itemId']),
    dependencies: () => [{ family: 'planning', collection: 'backlog' }],
  },
  [Methods.ROADMAP_REFINEMENT_SESSION_GET]: {
    persisted: true,
    maxBytes: 256 * 1024,
    retention: keptUpTo(2 * mb),
    live: false,
    normalizeParams: (params: unknown) => idParams(params, ['itemId']),
    dependencies: (params: unknown) => [
      { family: 'planning', collection: 'roadmap' },
      { family: 'planning', collection: 'roadmap', itemId: requiredId(params, 'itemId') },
    ],
  },
  [Methods.CHAT_ARCHIVE]: {
    persisted: true,
    maxBytes: 5 * mb,
    retention: keptUpTo(20 * mb),
    live: false,
    normalizeParams: chatArchiveParams,
    dependencies: (params: unknown) => [
      { ...copilotRuntimeKey, sessionId: String(chatArchiveParams(params).sessionId) },
    ],
  },
  // Creating, pinning and saving a session publish no key yet.
  [Methods.CHAT_SESSIONS]: {
    persisted: true,
    maxBytes: 1 * mb,
    retention: keptUpTo(1 * mb),
    live: false,
    normalizeParams: (params: unknown) => domainParams(params, []),
    dependencies: () => [copilotRuntimeKey],
  },
  // Pending confirmations expire, and issuing or confirming one publishes no key yet.
  [Methods.CHAT_LIST_ACTIONS]: {
    persisted: true,
    maxBytes: 256 * 1024,
    retention: keptUpTo(2 * mb),
    live: false,
    normalizeParams: sessionContextParams,
    dependencies: () => [],
  },
  // Audit records are appended to files without publishing a key.
  [Methods.INTELLIGENCE_ACTIONS_SUMMARY]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(8 * mb),
    live: false,
    normalizeParams: (params: unknown) => {
      const value = domainParams(params, ['limit', 'dateFrom', 'dateTo']);
      if (value.limit !== undefined && !Number.isSafeInteger(value.limit))
        throw new Error('Invalid intelligence page size');
      for (const field of ['dateFrom', 'dateTo'])
        if (value[field] !== undefined && Number.isNaN(Date.parse(String(value[field]))))
          throw new Error(`Invalid intelligence selector: ${field}`);
      return value;
    },
    dependencies: () => [],
  },
  // Setting a cap publishes no key yet.
  [Methods.EVAL_BENCH_COMPARISON_GET]: {
    timeoutMs: 30_000,
    persisted: true,
    maxBytes: 24 * mb,
    retention: keptUpTo(48 * mb),
    live: false,
    normalizeParams: (params: unknown) => {
      const value = domainParams(params, ['runIds']);
      if (
        !Array.isArray(value.runIds) ||
        value.runIds.length < 1 ||
        value.runIds.length > 2 ||
        value.runIds.some((id) => typeof id !== 'string' || !id)
      )
        throw new Error('Select one or two benchmark run IDs');
      return { runIds: value.runIds };
    },
    dependencies: () => [],
  },
  [Methods.EVAL_BENCH_GET]: {
    timeoutMs: 30_000,
    persisted: true,
    maxBytes: 8 * mb,
    retention: keptUpTo(16 * mb),
    live: false,
    normalizeParams: () => ({}),
    dependencies: () => [],
  },
  [Methods.EVAL_DATASET_GET]: {
    timeoutMs: 30_000,
    persisted: true,
    maxBytes: 20 * mb,
    retention: keptUpTo(40 * mb),
    live: false,
    normalizeParams: (params: unknown) => idParams(params, ['datasetId']),
    dependencies: () => [],
  },
  [Methods.EVAL_DATASET_LIST]: {
    timeoutMs: 30_000,
    persisted: true,
    // With `includeCases` one answer holds what a read of each dataset held before.
    maxBytes: 20 * mb,
    retention: keptUpTo(40 * mb),
    live: false,
    normalizeParams: evalDatasetListParams,
    dependencies: () => [],
  },
  [Methods.EVAL_SUITE_CAP_GET]: {
    timeoutMs: 30_000,
    persisted: true,
    maxBytes: 256 * 1024,
    retention: keptUpTo(2 * mb),
    live: false,
    normalizeParams: (params: unknown) => idParams(params, ['capGroupId']),
    dependencies: () => [],
  },
  [Methods.EVAL_TRIAL_RESULT_GET]: {
    timeoutMs: 30_000,
    persisted: true,
    maxBytes: 20 * mb,
    retention: keptUpTo(40 * mb),
    live: true,
    normalizeParams: (params: unknown) => idParams(params, ['runId']),
    dependencies: (params: unknown) => [
      { family: 'run', runId: requiredId(params, 'runId') },
      { family: 'artifacts', runId: requiredId(params, 'runId') },
    ],
  },
  [Methods.FINETUNE_INDEX]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(8 * mb),
    live: true,
    normalizeParams: (params: unknown) => {
      const value = domainParams(params, ['project']);
      if (value.project !== undefined) domainId(value.project, 'project');
      return value;
    },
    rereadIntervalMs: { runs: 30_000 },
    dependencies: () => [farmKey('runs')],
  },
  // Its pressure section probes slots like `resource.pressure.snapshot`.
  [Methods.MACHINE_PAUSE_STATUS]: {
    persisted: true,
    maxBytes: 2 * mb,
    retention: keptUpTo(8 * mb),
    live: false,
    normalizeParams: (params: unknown) => idParams(params, ['machine']),
    dependencies: () => [],
  },
  // Toggling admission writes its control file without publishing a key.
  [Methods.DISPATCH_PRESSURE_ADMISSION_GET]: {
    persisted: true,
    maxBytes: 256 * 1024,
    retention: { maxEntries: 1, maxBytes: 256 * 1024 },
    live: false,
    normalizeParams: (params: unknown) => domainParams(params, []),
    dependencies: () => [],
  },
  // The row's `revision` is part of the key, so a changed unit is another entry, read once.
  [Methods.NATIVE_SESSION_WORK_READ]: {
    persisted: false,
    maxBytes: 3 * mb,
    retention: { maxEntries: 20, maxBytes: 8 * mb },
    live: false,
    normalizeParams: nativeWorkReadParams,
    dependencies: () => [],
  },
  // One turn's diff of one file does not change; a pruned checkpoint reads NOT_FOUND.
  [Methods.NATIVE_SESSION_TURN_DIFF]: {
    persisted: true,
    maxBytes: 5 * mb,
    retention: { maxEntries: 50, maxBytes: 20 * mb },
    live: false,
    normalizeParams: nativeTurnDiffParams,
    dependencies: () => [],
  },
} satisfies Record<string, ResourceQueryDefinition>;

export type ResourceReadMethod = keyof typeof RESOURCE_QUERY_DEFINITIONS;

export type ResourceCollectorReadMethod = {
  [Method in ResourceReadMethod]: (typeof RESOURCE_QUERY_DEFINITIONS)[Method] extends {
    collector: string;
  }
    ? Method
    : never;
}[ResourceReadMethod];

/** Advertise only collectors whose owning read and notification contract are enabled. */
export function resourceCollectorReadMethods(): ResourceCollectorReadMethod[] {
  return Object.entries(RESOURCE_QUERY_DEFINITIONS)
    .filter(([, definition]) => {
      const query: ResourceQueryDefinition = definition;
      return query.live && query.collector !== undefined;
    })
    .map(([method]) => method as ResourceCollectorReadMethod);
}

export interface ResourceCollectorQuery {
  id: string;
  method: ResourceCollectorReadMethod;
  params: unknown;
}

/** Collector selectors use exactly the same closed normalization as client query identities. */
export function resourceCollectorQuery(
  method: unknown,
  params: unknown = {},
): ResourceCollectorQuery {
  if (typeof method !== 'string' || !Object.hasOwn(RESOURCE_QUERY_DEFINITIONS, method))
    throw new Error('Provide a registered collector read');
  const definition: ResourceQueryDefinition =
    RESOURCE_QUERY_DEFINITIONS[method as ResourceReadMethod];
  if (!definition.collector) throw new Error('Provide a registered collector read');
  // Its dependencies are not kept, so an observer needs no reader identity here.
  const query = resourceQuery(method as ResourceCollectorReadMethod, params, 'observer');
  return { id: query.id, method: method as ResourceCollectorReadMethod, params: query.params };
}

export function resourceReadTimeout(method: ResourceReadMethod): number | undefined {
  const definition: ResourceQueryDefinition = RESOURCE_QUERY_DEFINITIONS[method];
  return definition.timeoutMs;
}

declare const queryData: unique symbol;

export interface ResourceQuery<T = unknown> {
  readonly id: string;
  readonly method: ResourceReadMethod;
  readonly params: unknown;
  readonly dependencies: readonly ResourceKey[];
  readonly persisted: boolean;
  readonly maxBytes: number;
  readonly retention?: ResourceQueryRetention;
  readonly live: boolean;
  readonly collector?: 'github' | 'gateway-update' | 'providers' | 'workspace-index';
  readonly sourceObservation?: (data: unknown) => UpstreamObservation | null | undefined;
  readonly persistedData?: (data: unknown) => unknown;
  readonly requiresObservedRead?: boolean;
  readonly requiresWorkspaceRead?: boolean;
  readonly rereadIntervalMs?: Partial<Record<ResourceKey['family'], number>>;
  readonly [queryData]?: T;
}

/** Experimental, portable query factory; mutations and streams are never registered here. */
function readDefinition(method: ResourceReadMethod, params: unknown): ResourceQueryDefinition {
  const definition: ResourceQueryDefinition = RESOURCE_QUERY_DEFINITIONS[method];
  if (!definition) throw new Error(`Unregistered resource read: ${method}`);
  if (
    method === Methods.NATIVE_SESSION_WORKSPACE_READ &&
    params &&
    typeof params === 'object' &&
    Reflect.get(params, 'allowExternal') === true
  ) {
    // External file previews are never persisted offline or bound to the session cwd watcher.
    return {
      ...definition,
      persisted: false,
      live: false,
      requiresObservedRead: false,
      requiresWorkspaceRead: false,
      normalizeParams: nativeWorkspaceReadParams,
      dependencies: () => [],
      retentionGroups: nativeWorkspaceReadRetentionGroups,
    };
  }
  if (
    (method !== Methods.GIT_DIFF && method !== Methods.GIT_SHOW) ||
    !params ||
    typeof params !== 'object' ||
    !Reflect.get(params, 'runId') ||
    Reflect.get(params, 'slotId') ||
    Reflect.get(params, 'sessionId')
  )
    return definition;
  // A slotless review reads exact retained commits, not a mutable workspace observation.
  return {
    ...definition,
    live: false,
    requiresObservedRead: false,
    requiresWorkspaceRead: false,
    normalizeParams(input) {
      const value = domainParams(
        input,
        method === Methods.GIT_SHOW
          ? ['slotId', 'runId', 'ref', 'path', 'paths', 'have', 'after', 'maxBytes', 'maxFileBytes']
          : ['slotId', 'runId', 'base', 'head', 'path', 'oldPath'],
      );
      requiredId(value, 'runId');
      for (const field of method === Methods.GIT_SHOW
        ? value.paths === undefined
          ? ['ref', 'path']
          : ['ref']
        : ['base', 'head'])
        requiredId(value, field);
      validateWorkspacePath(value.path);
      validateWorkspacePath(value.oldPath);
      return { ...(method === Methods.GIT_SHOW ? gitShowFields(value) : value), slotId: '' };
    },
    dependencies: () => [],
    retentionGroups: (value) => [`run:${requiredId(value, 'runId')}`],
  };
}

/** Snapshot reads use the ordinary RPC contract, including on gateways predating registration. */
export function resourceReadIsLive(method: ResourceReadMethod, params: unknown): boolean {
  return readDefinition(method, params).live;
}

export function resourceQuery<T = unknown>(
  method: ResourceReadMethod,
  params: unknown = {},
  nativeReaderId?: string,
): ResourceQuery<T> {
  const definition = readDefinition(method, params);
  const canonical = canonicalResourceJson(
    definition.normalizeParams ? definition.normalizeParams(params) : (params ?? {}),
  );
  const normalized: unknown = JSON.parse(canonical);
  return {
    id: `${method}:${canonical}`,
    method,
    params: normalized,
    dependencies: definition.dependencies(normalized, nativeReaderId),
    persisted: definition.persisted,
    maxBytes: definition.maxBytes,
    ...(definition.retention
      ? {
          retention: {
            ...definition.retention,
            ...(definition.retentionGroups
              ? { groups: definition.retentionGroups(normalized) }
              : {}),
          },
        }
      : {}),
    live: definition.live,
    ...(definition.collector ? { collector: definition.collector } : {}),
    ...(definition.sourceObservation ? { sourceObservation: definition.sourceObservation } : {}),
    ...(definition.persistedData ? { persistedData: definition.persistedData } : {}),
    ...(definition.requiresWorkspaceRead ? { requiresWorkspaceRead: true } : {}),
    ...(definition.requiresObservedRead ? { requiresObservedRead: true } : {}),
    ...(definition.rereadIntervalMs ? { rereadIntervalMs: definition.rereadIntervalMs } : {}),
  };
}

/** The server stamps only migrated reads, before entering their existing handlers. */
export function resourceDependenciesForRead(
  method: string,
  params: unknown,
  nativeReaderId?: string,
): ResourceKey[] | undefined {
  if (!Object.hasOwn(RESOURCE_QUERY_DEFINITIONS, method)) return undefined;
  const definition = readDefinition(method as ResourceReadMethod, params);
  return definition.live ? definition.dependencies(params, nativeReaderId) : undefined;
}
