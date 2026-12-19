import type { ResourceKey } from '@farmslot/protocol/client-cache';
import { Methods } from '@farmslot/protocol/rpc/registry';

import { GatewayMethodError } from '../core/method-error.js';
import type { GatewayAuthRuntime } from '../security/auth.js';
import { authorizeGatewayMethod } from '../security/authorization.js';
import type { ClientState } from '../server/client-state.js';

const SIMPLE_RESOURCE_KEY_METHODS: Partial<Record<ResourceKey['family'], string>> = {
  sources: Methods.SOURCES_STATUS,
  'gateway-update': Methods.GATEWAY_STATUS,
  runs: Methods.RUN_LIST,
  slots: Methods.FLEET_STATUS,
  slot: Methods.FLEET_STATUS,
  workers: Methods.TMUX_WORKER_LIST,
  pressure: Methods.RESOURCE_PRESSURE_SNAPSHOT,
  capabilities: Methods.RUNTIME_CAPABILITY_STATUS,
  capability: Methods.RUNTIME_CAPABILITY_STATUS,
  'capability-claims': Methods.RUNTIME_CAPABILITY_CLAIMS,
  workbench: Methods.WORKBENCH_LIST,
  progress: Methods.TASK_PROGRESS,
  'pr-automation': Methods.PR_WATCH_LIST,
  analytics: Methods.ANALYTICS_QUERY,
  clipboard: Methods.DROP_LIST,
  configuration: Methods.CONFIG_PROJECTS,
  decisions: Methods.DECISION_LIST,
  decision: Methods.DECISION_LIST,
  family: Methods.FAMILY_OBSERVABILITY_GET,
  run: Methods.RUN_GET,
  gate: Methods.RUN_GET,
  package: Methods.RUN_GET,
  review: Methods.RUN_GET,
  artifacts: Methods.RUN_GET,
};

const PLANNING_COLLECTION_METHODS: Record<string, string> = {
  backlog: Methods.BACKLOG_LIST,
  roadmap: Methods.ROADMAP_LIST,
  'work-graphs': Methods.WORK_GRAPH_LIST,
  'dispatch-queue': Methods.DISPATCH_QUEUE_LIST,
};

function upstreamMethodForKey(
  key: Extract<ResourceKey, { family: 'upstream' }>,
): string | undefined {
  if (key.integration === 'providers') {
    if (key.queryId.startsWith(`${Methods.RUNNER_MODEL_CATALOG}:`))
      return Methods.RUNNER_MODEL_CATALOG;
    if (key.queryId.startsWith(`${Methods.PROVIDER_ACCOUNTS_SNAPSHOT}:`))
      return Methods.PROVIDER_ACCOUNTS_SNAPSHOT;
    return undefined;
  }
  if (key.integration !== 'github') return undefined;
  if (key.queryId === `${Methods.CONFIG_GITHUB_ACCOUNTS}:{}`) return Methods.CONFIG_GITHUB_ACCOUNTS;
  if (key.queryId.startsWith(`${Methods.PR_LIST}:`)) return Methods.PR_LIST;
  if (key.queryId.startsWith(`${Methods.PR_STATUS}:`)) return Methods.PR_STATUS;
  if (key.queryId.startsWith(`${Methods.PR_FOR_SLOT}:`)) return Methods.PR_FOR_SLOT;
  if (key.queryId.startsWith(`${Methods.PR_REVIEW_COMMENTS}:`)) return Methods.PR_REVIEW_COMMENTS;
  return undefined;
}

function methodForResourceKey(key: ResourceKey): string | undefined {
  // A chat's task progress is only in the workbench; a run's has its own read.
  if (key.family === 'progress' && 'sessionId' in key) return Methods.WORKBENCH_LIST;
  const simple = SIMPLE_RESOURCE_KEY_METHODS[key.family];
  if (simple) return simple;
  if (key.family === 'upstream') return upstreamMethodForKey(key);
  if (key.family === 'node') return 'scope' in key ? Methods.NODES_LIST : Methods.NODE_HEALTH;
  if (key.family === 'assessment') {
    return key.assessmentId === undefined ? Methods.ASSESSMENT_LIST : undefined;
  }
  if (key.family === 'copilot') {
    if (key.ownerId !== 'gateway-copilot') return undefined;
    return key.sessionId === undefined ? Methods.COPILOT_STATUS : Methods.CHAT_SESSION_CONTEXT;
  }
  if (key.family === 'planning') return PLANNING_COLLECTION_METHODS[key.collection];
  return undefined;
}

/** Each migrated key uses its read's authorization, including owner scoping when applicable. */
export function canReadResourceKey(
  runtime: GatewayAuthRuntime,
  state: ClientState,
  key: ResourceKey,
): boolean {
  const method = methodForResourceKey(key);
  if (!method) return false;
  try {
    authorizeGatewayMethod(runtime, state, method);
    return true;
  } catch (error) {
    if (
      error instanceof GatewayMethodError &&
      ['AUTH_REQUIRED', 'AUTH_FORBIDDEN'].includes(error.code)
    )
      return false;
    throw error;
  }
}

/** runner.visibleModels.get shares the owner profile key. Only that principal receives it,
 * with or without a native reader identity. */
export function canReadVisibleModelPreferenceKey(
  runtime: GatewayAuthRuntime,
  state: ClientState,
  key: ResourceKey,
): boolean {
  if (key.family !== 'profiles' || !('scope' in key)) return false;
  try {
    return (
      authorizeGatewayMethod(runtime, state, Methods.RUNNER_VISIBLE_MODELS_GET).id === key.ownerId
    );
  } catch (error) {
    if (
      error instanceof GatewayMethodError &&
      ['AUTH_REQUIRED', 'AUTH_FORBIDDEN'].includes(error.code)
    )
      return false;
    throw error;
  }
}
