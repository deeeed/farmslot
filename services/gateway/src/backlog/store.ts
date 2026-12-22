// backlog-store.ts — durable backlog intake layer with handoff into dispatch queue
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  ARCHIVABLE_BACKLOG_STATUSES,
  assertBacklogLaunchPlan,
  type BacklogAutoDispatchTickParams,
  type BacklogAutoDispatchTickResult,
  type BacklogBlockedItem,
  type BacklogCreateParams,
  type BacklogEnqueueResult,
  type BacklogItem,
  type BacklogLaunchCandidate,
  type BacklogLaunchCandidateProjection,
  type BacklogLaunchPlan,
  type BacklogLaunchSlotPolicy,
  type BacklogListParams,
  type BacklogListResult,
  type BacklogMarkReadyParams,
  type BacklogReconcileRunParams,
  type BacklogReconcileRunResult,
  type BacklogSourceKind,
  type BacklogSpecGetParams,
  type BacklogSpecGetResult,
  type BacklogStatus,
  type BacklogUpcomingParams,
  type BacklogUpcomingResult,
  type BacklogUpdateParams,
  type BacklogUpdateResult,
  type DevInteractiveProfile,
  EDITABLE_BACKLOG_STATUSES,
  Events,
  isResourcePostureWaitPolicy,
  isReviewMode,
  isRunCompletionPolicy,
  isRunPipelineReviewPolicy,
  isSuccessfulRun,
  isTerminalRunStatus,
  normalizeRunTags,
  type OkResult,
  parseGitHubRef,
  pipelineReviewPolicyError,
  PR_BOUND_FLOW_TYPES,
  type QueueItem,
  RESOURCE_POSTURE_WAIT_POLICIES,
  type ResourcePostureWaitPolicy,
  type ReviewMode,
  type ReviewPolicy,
  type ReviewSelection,
  type Run,
  type RunCompletionPolicy,
  type RunPipelineReviewPolicy,
  type RunStatus,
  type ScriptedRunnerConfig,
  type TaskTemplateSelection,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import {
  assertReviewSequence,
  assertWarmReviewContext,
  parseReviewPolicy,
  parseReviewRequestContext,
} from '@farmslot/review-dispatch';

import { loadProjectVars } from '../core/config.js';
import { isolatedTestPath } from '../core/isolated-test-path.js';
import { GatewayMethodError } from '../core/method-error.js';
import type { InternalDispatchQueueAddParams } from '../core/queue-types.js';
import {
  farmslotRoot,
  loadFleetStatus,
  loadPoolConfigs,
  loadProjectConfig,
} from '../fleet/state.js';
import {
  assertTicketRefMatchesProjectRepo,
  JIRA_KEY_RE,
  normalizeTicketRef,
  validateTicketRef,
} from '../methods/dispatch/ticket-ref.js';
import { assertCurrentReviewConfiguration } from '../quality/review-config.js';
import { publishPlanningResources } from '../resources/planning-changes.js';
import {
  normalizeRunner,
  runnerRequiresNativeTransport,
  runnerSupportsModel,
} from '../runners/registry.js';
import { getAllRuns, getRun, persistRunNow, updateRun } from '../runs/store.js';
import { queueTransportDefault } from '../runs/worker-transport-default.js';
import { requireNativeProfileOwner } from '../security/native-worker-owner.js';
import { isWorkOriginator, type WorkOriginator } from '../security/work-originator.js';
import {
  normalizeTaskTemplateSelection,
  resolveWorkerTemplateSelection,
} from '../tasks/worker-template-options.js';

import { selectSoftLinkableBacklogItem } from './direct-link-match.js';
import {
  addItem,
  clearPendingBacklogRefusals,
  getPendingBacklogRefusals,
  getQueueSnapshot,
  isQueueItemStarting,
  type PendingBacklogDispatchRefusal,
  persistQueueNow,
  removeQueueItemInternal,
  tryDispatchNext,
} from './dispatch-queue.js';
import { extractBacklogAcceptanceCriteria, stripBacklogAcceptanceCriteriaSection } from './spec.js';

export { extractBacklogAcceptanceCriteria } from './spec.js';

type BroadcastFn = (event: string, payload: unknown) => void;
type BacklogRecord = BacklogItem & { originator?: WorkOriginator };

function setBacklogOriginator(record: BacklogRecord, originator: WorkOriginator): void {
  Object.defineProperty(record, 'originator', {
    value: structuredClone(originator),
    enumerable: false,
    writable: true,
    configurable: true,
  });
}

const VALID_STATUSES = new Set<BacklogStatus>([
  'candidate',
  'ready',
  'queued',
  'dispatching',
  'running',
  'done',
  'failed',
  'needs-attention',
  'archived',
]);
const VALID_SOURCE_KINDS = new Set<BacklogSourceKind>(['jira', 'github', 'manual']);
const MANUAL_REF_RE = /^MANUAL-\d+$/;
const TERMINAL_STATUSES = new Set<BacklogStatus>(['done', 'failed', 'needs-attention', 'archived']);
const REDISPATCH_AFTER_RUN_RELEASE = new Set<BacklogStatus>([
  'failed',
  'needs-attention',
  'running',
  'queued',
  'dispatching',
]);
const HANDOFF_ACTIVE_STATUSES = new Set<BacklogStatus>(['queued', 'dispatching', 'running']);
const GRAPH_ENQUEUE_ERROR =
  'Backlog item is linked to a work graph; use workGraph.schedulerTick or detach it first';
const BACKLOG_UPDATE_KEYS = new Set([
  'itemId',
  'project',
  'title',
  'sourceKind',
  'sourceRef',
  'sourceUrl',
  'flowType',
  'notes',
  'tags',
  'roadmapItemId',
  'specPath',
  'priority',
  'allowedSlots',
  'autoDispatch',
  'multiPr',
  'runner',
  'model',
  'scripted',
  'effort',
  'taskTemplate',
  'app',
  'prepareProfile',
  'mode',
  'devInteractiveProfile',
  'reviewMode',
  'reviewContext',
  'reviewPolicy',
  'waitPolicy',
  'reviewSequence',
  'reviewSequenceContext',
  'completionPolicy',
  'pipelineReview',
  'skipPrepare',
  'launchPlan',
]);

const DISPATCH_MODES = new Set(['interactive', 'autonomous']);
const DEV_INTERACTIVE_PROFILES = new Set(['lightweight', 'reviewed']);
let _broadcast: BroadcastFn | null = null;
const items: BacklogRecord[] = [];
const itemsById = new Map<string, BacklogRecord>();
let backlogPersistChain: Promise<void> = Promise.resolve();
let backlogMutationTail: Promise<void> = Promise.resolve();
const autoDispatchTickInFlight = new Set<string>();

async function withBacklogMutation<T>(operation: () => Promise<T>): Promise<T> {
  const previous = backlogMutationTail;
  let release!: () => void;
  backlogMutationTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

function shouldUseIsolatedBacklogFile(env: NodeJS.ProcessEnv, argv: readonly string[]): boolean {
  if (env.FARMSLOT_TEST_TMP === '1' || env.NODE_TEST_CONTEXT) return true;
  return argv.some((arg) => /(?:^|[/\\])[^/\\]+\.test\.(?:ts|tsx|js|mjs|cjs)$/.test(arg));
}

function resolveBacklogFile(): string {
  const paths = currentFarmPaths('gateway');
  if (
    paths.layout === 'legacy' &&
    !paths.envOverrides.includes('FARMSLOT_BACKLOG_FILE') &&
    shouldUseIsolatedBacklogFile(process.env, process.argv)
  ) {
    return isolatedTestPath('farmslot-test-backlog', '.json');
  }
  return paths.state.backlogFile;
}

function BACKLOG_FILE(): string {
  return resolveBacklogFile();
}
function BACKLOG_SPEC_ROOT(): string {
  return currentFarmPaths('gateway').state.backlogSpecs;
}

export function initBacklogStore(broadcast: BroadcastFn): void {
  _broadcast = broadcast;
}

export function isOrphanedBacklogQueueItem(queueItem: QueueItem): boolean {
  return (
    queueItem.status !== 'dispatching' &&
    Boolean(queueItem.backlogItemId) &&
    !itemsById.has(queueItem.backlogItemId!)
  );
}

export function listOrphanedBacklogQueueItems(): QueueItem[] {
  return getQueueSnapshot().filter((queueItem) => isOrphanedBacklogQueueItem(queueItem));
}

export async function removeOrphanBacklogQueueItem(params: { itemId: string }): Promise<OkResult> {
  const queueItem = getQueueSnapshot().find((candidate) => candidate.id === params.itemId);
  if (!queueItem) throw new Error(`Queue item not found: ${params.itemId}`);
  if (!isOrphanedBacklogQueueItem(queueItem)) {
    throw new Error(
      'Cannot remove queue item as orphan: backlog record exists or item is not backlog-linked',
    );
  }
  removeQueueItemInternal(queueItem.id, 'orphan-remove');
  await persistQueueNow();
  return { ok: true };
}

function isPersistedShipped(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeShipped(raw: Record<string, unknown>): NonNullable<BacklogItem['shipped']> {
  return {
    ...(typeof raw.prRef === 'string' && raw.prRef ? { prRef: raw.prRef } : {}),
    ...(typeof raw.note === 'string' && raw.note ? { note: raw.note } : {}),
    closedAt: typeof raw.closedAt === 'string' ? raw.closedAt : new Date(0).toISOString(),
  };
}

async function persist(): Promise<void> {
  await mkdir(path.dirname(BACKLOG_FILE()), { recursive: true });
  const tmpFile = `${BACKLOG_FILE()}.tmp`;
  const storedItems = items.map((item) => ({
    ...item,
    ...(item.originator ? { originator: item.originator } : {}),
  }));
  await writeFile(tmpFile, JSON.stringify(storedItems, null, 2), 'utf-8');
  await rename(tmpFile, BACKLOG_FILE());
}

function enqueuePersist(reason: string): Promise<void> {
  backlogPersistChain = backlogPersistChain
    .catch(() => undefined)
    .then(() => persist())
    .catch((err) => {
      console.error(`[backlog] persist failed after ${reason}: ${(err as Error).message}`);
      throw err;
    });
  return backlogPersistChain;
}

function schedulePersist(reason: string): void {
  enqueuePersist(reason).catch(() => undefined);
}

async function persistNow(reason: string): Promise<void> {
  await enqueuePersist(reason);
}

export async function flushBacklogForTests(): Promise<void> {
  await persistNow('test-flush');
}

function broadcastBacklog(): void {
  publishPlanningResources('backlog');
  _broadcast?.(Events.BACKLOG_UPDATED, {
    items: listBacklogItems({ includeArchived: true }).items,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter(
    (entry): entry is string => typeof entry === 'string' && entry.length > 0,
  );
  return out.length > 0 ? out : undefined;
}

function normalizeOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

// Run shape an item hands to every run it dispatches (same values as on run.create).
function normalizeCompletionPolicy(value: unknown): RunCompletionPolicy | undefined {
  if (value === undefined || value === null) return undefined;
  if (isRunCompletionPolicy(value)) return value;
  throw new Error(
    `completionPolicy must be 'default' or 'artifact-only', not ${JSON.stringify(value)}`,
  );
}

function normalizePipelineReview(value: unknown): RunPipelineReviewPolicy | undefined {
  if (value === undefined || value === null) return undefined;
  if (isRunPipelineReviewPolicy(value)) return value;
  throw new Error(`pipelineReview must be 'default' or 'none', not ${JSON.stringify(value)}`);
}

function normalizeSkipPrepare(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'boolean') return value;
  throw new Error(`skipPrepare must be a boolean, not ${JSON.stringify(value)}`);
}

// Only command mode persists: scenario mode is a checkout-local validation aid behind
// FARMSLOT_ENABLE_SCRIPTED_SCENARIOS.
function normalizePersistedScripted(value: unknown): ScriptedRunnerConfig | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const mode = Reflect.get(value, 'mode');
  const commandRef = Reflect.get(value, 'commandRef');
  const timeoutMs = Reflect.get(value, 'timeoutMs');
  if (mode !== 'command' || typeof commandRef !== 'string' || !commandRef) return undefined;
  return {
    mode,
    commandRef,
    ...(typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
  };
}

/** ADR-054 dispatch preset. `project-default` is not a policy — omit it instead. */
function normalizeWaitPolicy(value: unknown): ResourcePostureWaitPolicy | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('waitPolicy must be a string');
  const normalized = value.trim();
  if (!normalized) return undefined;
  if (!isResourcePostureWaitPolicy(normalized)) {
    throw new Error(
      `waitPolicy must be one of ${RESOURCE_POSTURE_WAIT_POLICIES.join(', ')} (got "${normalized}")`,
    );
  }
  return normalized;
}

function normalizeExecutionHint(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const normalized = value.trim();
  if (!normalized) throw new Error(`${field} cannot be empty`);
  return normalized;
}

function normalizeRunnerHint(value: unknown): string | undefined {
  const runner = normalizeExecutionHint(value, 'runner');
  return runner ? normalizeRunner(runner) : undefined;
}

function normalizeDispatchMode(value: unknown): BacklogItem['mode'] | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !DISPATCH_MODES.has(value)) {
    throw new Error('mode must be interactive or autonomous');
  }
  return value as BacklogItem['mode'];
}

function normalizeDevInteractiveProfile(value: unknown): DevInteractiveProfile | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !DEV_INTERACTIVE_PROFILES.has(value)) {
    throw new Error('devInteractiveProfile must be lightweight or reviewed');
  }
  return value as DevInteractiveProfile;
}

function normalizeBacklogTaskTemplate(
  flowType: BacklogItem['flowType'],
  value: unknown,
): TaskTemplateSelection | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error('taskTemplate must be an object');
  return normalizeTaskTemplateSelection(flowType, {
    fileName: normalizeExecutionHint(value.fileName, 'taskTemplate.fileName') ?? '',
    variant:
      value.variant === null || value.variant === undefined
        ? null
        : normalizeExecutionHint(value.variant, 'taskTemplate.variant'),
  });
}

function normalizePrimaryReviewMode(value: unknown): ReviewMode | undefined {
  if (value == null) return undefined;
  if (!isReviewMode(value)) throw new Error('reviewMode must be warm or cold');
  return value;
}

function normalizeReviewPolicy(value: unknown): ReviewPolicy | undefined {
  return value == null ? undefined : parseReviewPolicy(value);
}

function normalizeRequestedReviewPlan(value: unknown): ReviewSelection[] | undefined {
  return normalizePendingReviewPlan(value);
}

function normalizePendingReviewPlan(value: unknown): ReviewSelection[] | undefined {
  if (value === undefined || value === null) return undefined;
  assertReviewSequence(value, { maxRows: 5 });
  return value.length ? structuredClone(value) : undefined;
}

function assertExecutionHintsCompatible(item: BacklogItem): void {
  if (item.reviewSequence) assertWarmReviewContext(item.reviewSequence, item.reviewSequenceContext);
  if (item.multiPr && item.launchPlan) {
    // Launch-plan roll-up has its own completion semantics (all candidates
    // succeeded => done) that the multi-PR ready-after-run rule would fight.
    throw new Error('multiPr cannot be combined with launchPlan');
  }
  if (item.multiPr && item.workGraphId) {
    // Graph-linked items may only be enqueued by the graph scheduler, and the
    // node terminalizes on run completion — a multi-PR item's ready-after-slice
    // next slice would be unschedulable (manual enqueue is graph-blocked).
    throw new Error('multiPr cannot be combined with work-graph linkage');
  }
  if (item.runner && item.model && !runnerSupportsModel(item.runner, item.model)) {
    throw new Error(`model ${item.model} is not compatible with runner ${item.runner}`);
  }
  const pipelineReviewError = pipelineReviewPolicyError(item);
  if (pipelineReviewError) throw new Error(pipelineReviewError);
  if (item.taskTemplate) {
    normalizeBacklogTaskTemplate(item.flowType, item.taskTemplate);
  }
  for (const candidate of item.launchPlan?.candidates ?? []) {
    const runner = candidate.runner ?? item.runner;
    const model = candidate.model ?? item.model;
    if (runner && model && !runnerSupportsModel(runner, model)) {
      throw new Error(`model ${model} is not compatible with runner ${runner}`);
    }
  }
}

function normalizeOptionalSpecPath(value: unknown): string | undefined {
  const specPath = normalizeOptionalString(value);
  if (!specPath) return undefined;
  if (specPath.includes('\0')) throw new Error('specPath cannot contain null bytes');
  return specPath;
}

function resolveSpecPath(specPath: string): string {
  const resolved = path.resolve(farmslotRoot(), specPath);
  const root = path.resolve(BACKLOG_SPEC_ROOT());
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error('specPath must stay within the configured backlog spec directory');
  }
  return resolved;
}

async function readBacklogSpecMarkdown(item: BacklogItem): Promise<string | null> {
  if (!item.specPath) return null;
  return readFile(resolveSpecPath(item.specPath), 'utf-8');
}

async function assertBacklogSpecReady(item: BacklogItem): Promise<void> {
  if (!item.specPath) return;
  // Markdown specs are allowed on any sourceKind (manual, jira, github).
  // Tracker identity (Jira key / GH issue) stays on sourceRef; the markdown
  // file is additive AC/context and is injected into initialContext for all
  // kinds. Structured ticketData remains manual-only so jira/github still
  // fetch live ticket payloads at run time.
  const markdown = await readBacklogSpecMarkdown(item);
  const acceptanceCriteria = extractBacklogAcceptanceCriteria(markdown ?? '');
  if (acceptanceCriteria.length === 0) {
    throw new Error(
      `Markdown-backed backlog specs require a non-empty ## Acceptance Criteria section: ${item.specPath}`,
    );
  }
}

/** What a work graph writes when it places an item in a lane, on any candidate. */
const PLACEMENT_UPDATE_KEYS = new Set(['itemId', 'priority', 'allowedSlots']);

/**
 * Runs before the update touches the live item: the check reads a file, and a
 * persist already in flight would write a half-applied update to disk.
 * Finished items keep accepting edits after their spec file is gone.
 */
async function assertUpdateKeepsSpecReady(
  item: BacklogItem,
  params: BacklogUpdateParams,
): Promise<void> {
  const specPath =
    params.specPath === undefined ? item.specPath : normalizeOptionalSpecPath(params.specPath);
  const placementOnly = Object.keys(params).every((key) => PLACEMENT_UPDATE_KEYS.has(key));
  if (
    item.status === 'ready' ||
    (item.status === 'candidate' && !placementOnly) ||
    specPath !== item.specPath
  ) {
    await assertBacklogSpecReady({ ...item, specPath });
  }
}

function normalizeStoredItem(raw: unknown): BacklogRecord | null {
  assertCurrentReviewConfiguration(raw, 'backlog');
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === 'string' && raw.id ? raw.id : null;
  const project = typeof raw.project === 'string' && raw.project ? raw.project : null;
  const title = typeof raw.title === 'string' && raw.title ? raw.title : null;
  const sourceKind = typeof raw.sourceKind === 'string' ? raw.sourceKind : null;
  const sourceRef = typeof raw.sourceRef === 'string' && raw.sourceRef ? raw.sourceRef : null;
  const flowType = typeof raw.flowType === 'string' && raw.flowType ? raw.flowType : null;
  const status = typeof raw.status === 'string' ? raw.status : null;
  const createdAt = typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : null;
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null;
  if (
    !id ||
    !project ||
    !title ||
    !sourceKind ||
    !VALID_SOURCE_KINDS.has(sourceKind as BacklogSourceKind) ||
    !sourceRef ||
    !flowType ||
    !status ||
    !VALID_STATUSES.has(status as BacklogStatus) ||
    !createdAt ||
    !updatedAt
  ) {
    return null;
  }
  const tags = normalizeRunTags(normalizeStringArray(raw.tags));
  const roadmapItemId = normalizeOptionalString(raw.roadmapItemId);
  const rawSpecPath = normalizeOptionalString(raw.specPath);
  const specPath = rawSpecPath && !rawSpecPath.includes('\0') ? rawSpecPath : undefined;
  const workGraphId = normalizeOptionalString(raw.workGraphId);
  const workNodeId = normalizeOptionalString(raw.workNodeId);
  const runner = normalizeOptionalString(raw.runner)
    ? normalizeRunner(normalizeOptionalString(raw.runner))
    : undefined;
  const model = normalizeOptionalString(raw.model);
  const effort = normalizeOptionalString(raw.effort);
  const parsedFlowType = flowType as BacklogItem['flowType'];
  const taskTemplate = normalizeBacklogTaskTemplate(parsedFlowType, raw.taskTemplate);
  const app = normalizeOptionalString(raw.app);
  const prepareProfile = normalizeOptionalString(raw.prepareProfile);
  const mode = normalizeDispatchMode(raw.mode);
  const devInteractiveProfile = normalizeDevInteractiveProfile(raw.devInteractiveProfile);
  const reviewPolicy = normalizeReviewPolicy(raw.reviewPolicy);
  const reviewMode = normalizePrimaryReviewMode(raw.reviewMode);
  const reviewContext =
    raw.reviewContext == null ? undefined : parseReviewRequestContext(raw.reviewContext, 1);
  const waitPolicy = normalizeWaitPolicy(raw.waitPolicy);
  const reviewSequence = normalizePendingReviewPlan(raw.reviewSequence);
  const reviewSequenceContext =
    raw.reviewSequenceContext == null
      ? undefined
      : parseReviewRequestContext(raw.reviewSequenceContext, reviewSequence?.length ?? 0);
  const scripted = normalizePersistedScripted(raw.scripted);
  const completionPolicy = normalizeCompletionPolicy(raw.completionPolicy);
  const pipelineReview = normalizePipelineReview(raw.pipelineReview);
  const skipPrepare = normalizeSkipPrepare(raw.skipPrepare);
  const launchPlan = normalizeLaunchPlan(raw.launchPlan);
  const launchPlanState = isRecord(raw.launchPlanState)
    ? {
        launchGroupId: normalizeOptionalString(raw.launchPlanState.launchGroupId) ?? '',
        ...(normalizeOptionalString(raw.launchPlanState.baselineRunId)
          ? { baselineRunId: normalizeOptionalString(raw.launchPlanState.baselineRunId) }
          : {}),
        ...(normalizeOptionalString(raw.launchPlanState.baselineQueueItemId)
          ? {
              baselineQueueItemId: normalizeOptionalString(raw.launchPlanState.baselineQueueItemId),
            }
          : {}),
        candidates: Array.isArray(raw.launchPlanState.candidates)
          ? raw.launchPlanState.candidates
              .filter(isRecord)
              .map((candidate): BacklogLaunchCandidateProjection | null => {
                const candidateId = normalizeOptionalString(candidate.candidateId);
                const status = normalizeOptionalString(candidate.status);
                if (!candidateId || !status) return null;
                return {
                  candidateId,
                  status: status as BacklogLaunchCandidateProjection['status'],
                  ...(normalizeOptionalString(candidate.queueItemId)
                    ? { queueItemId: normalizeOptionalString(candidate.queueItemId) }
                    : {}),
                  ...(normalizeOptionalString(candidate.runId)
                    ? { runId: normalizeOptionalString(candidate.runId) }
                    : {}),
                  ...(typeof candidate.attempt === 'number' &&
                  Number.isFinite(candidate.attempt) &&
                  candidate.attempt >= 0
                    ? { attempt: candidate.attempt }
                    : {}),
                  ...(normalizeOptionalString(candidate.slotId)
                    ? { slotId: normalizeOptionalString(candidate.slotId) }
                    : {}),
                  ...(normalizeOptionalString(candidate.waitingReason)
                    ? { waitingReason: normalizeOptionalString(candidate.waitingReason) }
                    : {}),
                };
              })
              .filter((candidate): candidate is BacklogLaunchCandidateProjection =>
                Boolean(candidate),
              )
          : [],
      }
    : undefined;
  const normalized: BacklogRecord = {
    id,
    project,
    title,
    sourceKind: sourceKind as BacklogSourceKind,
    sourceRef,
    ...(typeof raw.sourceUrl === 'string' && raw.sourceUrl ? { sourceUrl: raw.sourceUrl } : {}),
    flowType: parsedFlowType,
    status: status as BacklogStatus,
    ...(typeof raw.notes === 'string' ? { notes: raw.notes } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(roadmapItemId ? { roadmapItemId } : {}),
    ...(specPath ? { specPath } : {}),
    ...(workGraphId ? { workGraphId } : {}),
    ...(workNodeId ? { workNodeId } : {}),
    priority: typeof raw.priority === 'number' && Number.isFinite(raw.priority) ? raw.priority : 10,
    ...(normalizeStringArray(raw.allowedSlots)
      ? { allowedSlots: normalizeStringArray(raw.allowedSlots) }
      : {}),
    ...(typeof raw.autoDispatch === 'boolean' ? { autoDispatch: raw.autoDispatch } : {}),
    ...(raw.multiPr === true ? { multiPr: true } : {}),
    ...(runner ? { runner } : {}),
    ...(model ? { model } : {}),
    ...(scripted ? { scripted } : {}),
    ...(effort ? { effort } : {}),
    ...(taskTemplate ? { taskTemplate } : {}),
    ...(app ? { app } : {}),
    ...(prepareProfile ? { prepareProfile } : {}),
    ...(mode ? { mode } : {}),
    ...(devInteractiveProfile ? { devInteractiveProfile } : {}),
    ...(reviewPolicy ? { reviewPolicy } : {}),
    ...(reviewMode ? { reviewMode } : {}),
    ...(reviewContext ? { reviewContext } : {}),
    ...(waitPolicy ? { waitPolicy } : {}),
    ...(reviewSequence ? { reviewSequence } : {}),
    ...(reviewSequenceContext ? { reviewSequenceContext } : {}),
    ...(completionPolicy ? { completionPolicy } : {}),
    ...(pipelineReview ? { pipelineReview } : {}),
    ...(skipPrepare !== undefined ? { skipPrepare } : {}),
    ...(launchPlan ? { launchPlan } : {}),
    ...(launchPlanState?.launchGroupId ? { launchPlanState } : {}),
    createdAt,
    updatedAt,
    ...(typeof raw.queuedQueueItemId === 'string'
      ? { queuedQueueItemId: raw.queuedQueueItemId }
      : {}),
    ...(typeof raw.runId === 'string' ? { runId: raw.runId } : {}),
    ...(typeof raw.lastObservedRunStatus === 'string'
      ? { lastObservedRunStatus: raw.lastObservedRunStatus as RunStatus }
      : {}),
    ...(isPersistedShipped(raw.shipped) ? { shipped: sanitizeShipped(raw.shipped) } : {}),
    ...(typeof raw.lastDispatchAttempt === 'string'
      ? { lastDispatchAttempt: raw.lastDispatchAttempt }
      : {}),
    ...(typeof raw.lastDispatchError === 'string'
      ? { lastDispatchError: raw.lastDispatchError }
      : {}),
  };
  if (isWorkOriginator(raw.originator)) setBacklogOriginator(normalized, raw.originator);
  return normalized;
}

function ensureLaunchPlanState(item: BacklogItem): NonNullable<BacklogItem['launchPlanState']> {
  if (!item.launchPlan) throw new Error('launchPlanState requires launchPlan');
  if (!item.launchPlanState) {
    item.launchPlanState = {
      launchGroupId: `${item.id}:${item.launchPlan.id}`,
      candidates: item.launchPlan.candidates.map((candidate) => ({
        candidateId: candidate.id,
        status: 'planned',
      })),
    };
  }
  return item.launchPlanState;
}

function projectionForCandidate(
  item: BacklogItem,
  candidateId: string,
): BacklogLaunchCandidateProjection | null {
  const state = item.launchPlanState;
  if (!state) return null;
  let projection = state.candidates.find((candidate) => candidate.candidateId === candidateId);
  if (!projection) {
    projection = { candidateId, status: 'planned' };
    state.candidates.push(projection);
  }
  return projection;
}

function statusFromRun(run: Run): BacklogLaunchCandidateProjection['status'] {
  if (run.status === 'done')
    return isSuccessfulRun(run)
      ? 'succeeded'
      : run.metrics.outcome === 'failure'
        ? 'failed'
        : 'blocked';
  if (run.status === 'failed') return 'failed';
  if (run.status === 'cancelled') return 'cancelled';
  if (run.status === 'human-gating') return 'gated';
  if (run.status === 'blocked') return 'blocked';
  return 'running';
}

function rollUpLaunchPlanStatus(item: BacklogItem): void {
  const projections = item.launchPlanState?.candidates ?? [];
  if (projections.length === 0) return;
  if (projections.some((candidate) => candidate.status === 'failed')) item.status = 'failed';
  else if (
    projections.some(
      (candidate) => candidate.status === 'cancelled' || candidate.status === 'blocked',
    )
  ) {
    item.status = 'needs-attention';
  } else if (projections.every((candidate) => candidate.status === 'succeeded')) {
    item.status = 'done';
  } else if (
    projections.some((candidate) => candidate.status === 'running' || candidate.status === 'gated')
  ) {
    item.status = 'running';
  } else if (projections.some((candidate) => candidate.status === 'queued')) {
    item.status = 'queued';
  }
}

function applyLaunchPlanRunObservation(item: BacklogItem, run: Run): boolean {
  if (!item.launchPlan || !run.launchCandidateId) return false;
  // The observation must belong to THIS plan and name a real candidate — a
  // foreign-plan or unknown-candidate event must not reach projectionForCandidate
  // (which would lazily inject a bogus projection for it).
  if (run.launchPlanId !== item.launchPlan.id) return false;
  if (!item.launchPlan.candidates.some((candidate) => candidate.id === run.launchCandidateId)) {
    return false;
  }
  const previous = JSON.stringify({
    status: item.status,
    state: item.launchPlanState,
    runId: item.runId,
  });
  ensureLaunchPlanState(item);
  const projection = projectionForCandidate(item, run.launchCandidateId);
  if (!projection) return false;
  // Ownership by monotonic per-candidate attempt. A candidate is owned by the run
  // markBacklogRunStarted linked to it (projection.runId / projection.attempt). Each
  // (re)enqueue stamps the candidate's run with a strictly higher launchAttempt than
  // the projection, so a re-enqueued run's first update — which can arrive before
  // markBacklogRunStarted transfers ownership — is recognized as a takeover, while a
  // late echo from a superseded run (a lower attempt) is dropped. Attempts are
  // clock-independent and persisted on the projection, so same-instant re-enqueues,
  // clock rollback, and restart are all handled. Legacy runs/projections without an
  // attempt default to 0 and behave leniently.
  if ((run.launchAttempt ?? 0) < (projection.attempt ?? 0)) {
    return false;
  }
  projection.runId = run.id;
  projection.attempt = Math.max(projection.attempt ?? 0, run.launchAttempt ?? 0);
  projection.slotId = run.slotId ?? undefined;
  delete projection.queueItemId;
  projection.status = statusFromRun(run);
  if (run.launchCandidateId === launchCandidateByRole(item, 'baseline')?.id) {
    // Reaching here means this run's attempt passed the ownership guard above for
    // the baseline candidate, so it is authoritative and also owns the item's
    // top-level run link. An older baseline echo was already dropped by the guard.
    item.runId = run.id;
    item.lastObservedRunStatus = run.status;
    item.launchPlanState!.baselineRunId = run.id;
    delete item.queuedQueueItemId;
  }
  rollUpLaunchPlanStatus(item);
  const changed =
    previous !==
    JSON.stringify({
      status: item.status,
      state: item.launchPlanState,
      runId: item.runId,
    });
  if (changed) item.updatedAt = new Date().toISOString();
  return changed;
}

interface ReleaseBacklogRunLinkOptions {
  /**
   * The released run ended blocked and was archived as such: leave the item's
   * status and observed run status alone instead of requeueing it, so an
   * operator closing a blocked run does not silently re-dispatch the work.
   */
  keepNeedsAttention?: boolean;
}

function releaseBacklogRunLink(
  item: BacklogItem,
  runId: string,
  options: ReleaseBacklogRunLinkOptions = {},
): boolean {
  let touched = false;
  if (item.launchPlanState) {
    if (item.launchPlanState.baselineRunId === runId) {
      delete item.launchPlanState.baselineRunId;
      touched = true;
    }
    for (const projection of item.launchPlanState.candidates) {
      if (projection.runId !== runId) continue;
      delete projection.runId;
      if (projection.status !== 'planned') {
        projection.status = 'planned';
      }
      touched = true;
    }
  }
  if (item.runId !== runId) {
    if (touched) {
      if (item.status !== 'done' && item.status !== 'archived') {
        rollUpLaunchPlanStatus(item);
      }
      item.updatedAt = new Date().toISOString();
    }
    return touched;
  }

  delete item.runId;
  delete item.lastDispatchError;
  touched = true;
  const holdAsBlocked = options.keepNeedsAttention === true;
  if (holdAsBlocked) {
    // The run's blocked observation normally parked the item already; if that
    // broadcast was lost, park it now rather than leave a runId-less item at
    // running/queued where nothing would ever repair it.
    if (!TERMINAL_STATUSES.has(item.status)) item.status = 'needs-attention';
  } else {
    delete item.lastObservedRunStatus;
    if (REDISPATCH_AFTER_RUN_RELEASE.has(item.status)) item.status = 'ready';
  }
  if (item.launchPlanState && item.status !== 'done' && item.status !== 'archived') {
    rollUpLaunchPlanStatus(item);
  }
  item.updatedAt = new Date().toISOString();
  return touched;
}

function shouldApplyLinkedRunObservation(item: BacklogItem, run: Run): boolean {
  if (!TERMINAL_STATUSES.has(item.status)) return true;
  if (item.status === 'done' || item.status === 'archived') return false;
  if (item.status === 'needs-attention' || item.status === 'failed') {
    // Launch-plan candidate runs are gated per-candidate by the attempt guard in
    // applyLaunchPlanRunObservation; the item-level terminal status a failed
    // candidate caused must not block another candidate's replay from being
    // observed. item.runId tracks only the baseline, so the
    // own-run replay clause below never matches a comparison candidate.
    if (
      item.launchPlan &&
      run.launchCandidateId &&
      run.launchPlanId === item.launchPlan.id &&
      item.launchPlan.candidates.some((candidate) => candidate.id === run.launchCandidateId)
    ) {
      return true;
    }
    // Apply when the run reaches a terminal state, or when the item's OWN linked
    // run has been re-activated to a non-terminal status — a replay. Without the
    // latter, replaying a failed run leaves the backlog item stuck at failed
    // while the run is actually running again (UI discrepancy).
    return isTerminalRunStatus(run.status) || item.runId === run.id;
  }
  return false;
}

function applyRunObservation(item: BacklogItem, run: Run): boolean {
  if (item.launchPlan && run.launchCandidateId) return applyLaunchPlanRunObservation(item, run);
  const previousStatus = item.status;
  const previousRunId = item.runId;
  const previousObservedStatus = item.lastObservedRunStatus;
  item.runId = run.id;
  item.lastObservedRunStatus = run.status;
  if (run.status === 'cancelled' && run.redirectedToRunId) return false;
  if (['done', 'failed', 'cancelled', 'blocked'].includes(run.status)) {
    delete item.queuedQueueItemId;
  }
  if (isSuccessfulRun(run)) {
    // Multi-PR items span several slices: one merged run must not auto-close
    // the whole item. Return it to ready and clear the run
    // link — enqueue rejects run-linked items, so keeping runId would leave a
    // "ready" item that cannot dispatch. Provenance stays in
    // lastObservedRunStatus; final closure is the explicit close-shipped call.
    if (item.multiPr) {
      item.status = 'ready';
      delete item.runId;
    } else {
      item.status = 'done';
    }
  } else if (run.resultDecisionReceipt?.action === 'close-result') {
    // A closed result is not a failure: the item needs a person (ADR-065 Amendment 7).
    item.status = 'needs-attention';
  } else if (
    run.status === 'failed' ||
    (run.status === 'done' && run.metrics.outcome === 'failure')
  )
    item.status = 'failed';
  else if (run.status === 'cancelled' || run.status === 'blocked' || run.status === 'done')
    item.status = 'needs-attention';
  else item.status = 'running';
  const changed =
    previousStatus !== item.status ||
    previousRunId !== item.runId ||
    previousObservedStatus !== item.lastObservedRunStatus;
  if (changed) item.updatedAt = new Date().toISOString();
  return changed;
}

async function reconcileBacklogLinks(): Promise<boolean> {
  let changed = false;
  const pendingRefusals = getPendingBacklogRefusals();
  if (pendingRefusals.length > 0) {
    let refusalChanged = false;
    for (const refusal of pendingRefusals) {
      const target = itemsById.get(refusal.backlogItemId);
      if (target && applyBacklogQueueDispatchRefusal(target, refusal)) {
        refusalChanged = true;
        changed = true;
      }
    }
    if (refusalChanged) {
      await persistNow('backlog-reconcile-dispatch-refusals');
    }
    await clearPendingBacklogRefusals(pendingRefusals.map((refusal) => refusal.queueItemId));
  }
  const queueItems = getQueueSnapshot();
  const queueByBacklogId = new Map<string, QueueItem>();
  const queueByCandidate = new Map<string, QueueItem>();
  for (const queueItem of queueItems) {
    if (queueItem.status === 'cancelled') continue;
    if (queueItem.backlogItemId) queueByBacklogId.set(queueItem.backlogItemId, queueItem);
    if (queueItem.backlogItemId && queueItem.launchPlanId && queueItem.launchCandidateId) {
      queueByCandidate.set(
        launchCandidateKey(
          queueItem.backlogItemId,
          queueItem.launchPlanId,
          queueItem.launchCandidateId,
        ),
        queueItem,
      );
    }
  }
  const allRuns = getAllRuns();
  const runsById = new Map(allRuns.map((run) => [run.id, run]));
  const pendingReconcileRunByBacklogId = new Map<string, Run>();
  const runByCandidate = new Map<string, Run>();
  for (const run of allRuns) {
    if (run.backlogItemId && run.launchPlanId && run.launchCandidateId) {
      runByCandidate.set(
        launchCandidateKey(run.backlogItemId, run.launchPlanId, run.launchCandidateId),
        run,
      );
    } else if (run.backlogItemId && run.backlogReconcilePending) {
      const current = pendingReconcileRunByBacklogId.get(run.backlogItemId);
      if (!current || run.createdAt > current.createdAt) {
        pendingReconcileRunByBacklogId.set(run.backlogItemId, run);
      }
    }
  }

  for (const item of items) {
    if (item.launchPlan) {
      ensureLaunchPlanState(item);
      let baselineRun: Run | undefined;
      for (const candidate of item.launchPlan.candidates) {
        const projection = projectionForCandidate(item, candidate.id);
        const key = launchCandidateKey(item.id, item.launchPlan.id, candidate.id);
        const run = runByCandidate.get(key);
        if (run) {
          if (candidate.role === 'baseline') baselineRun = run;
          if (applyLaunchPlanRunObservation(item, run)) changed = true;
          continue;
        }
        if (projection?.runId && !runsById.has(projection.runId)) {
          if (releaseBacklogRunLink(item, projection.runId)) changed = true;
          continue;
        }
        const queued = queueByCandidate.get(key);
        if (queued && projection && projection.queueItemId !== queued.id) {
          projection.status = 'queued';
          projection.queueItemId = queued.id;
          if (candidate.role === 'baseline') {
            item.queuedQueueItemId = queued.id;
            item.launchPlanState!.baselineQueueItemId = queued.id;
          }
          changed = true;
        }
      }
      if (baselineRun && (await materializeMissingComparisonCandidates(item, baselineRun))) {
        changed = true;
      }
      rollUpLaunchPlanStatus(item);
      continue;
    }
    if (item.runId) {
      const run = runsById.get(item.runId);
      if (run) {
        const observationChanged = run.backlogReconcilePending
          ? applyRunObservation(item, run)
          : shouldApplyLinkedRunObservation(item, run) && applyRunObservation(item, run);
        if (observationChanged) {
          changed = true;
          if (run.backlogReconcilePending) {
            await persistNow('backlog-reconcile-run-settled-on-load');
          }
        }
        if (run.backlogReconcilePending) {
          const settledRun = updateRun(run.id, { backlogReconcilePending: undefined });
          await persistRunNow(settledRun, 'backlog-reconcile-run-settled-on-load');
        }
      } else if (REDISPATCH_AFTER_RUN_RELEASE.has(item.status)) {
        if (releaseBacklogRunLink(item, item.runId)) changed = true;
      } else if (!TERMINAL_STATUSES.has(item.status)) {
        item.status = 'needs-attention';
        item.lastDispatchError = `Linked run ${item.runId} was not found after restart`;
        delete item.runId;
        delete item.lastObservedRunStatus;
        item.updatedAt = new Date().toISOString();
        changed = true;
      }
      continue;
    }

    let pendingRun = pendingReconcileRunByBacklogId.get(item.id);
    if (item.multiPr && pendingRun) {
      const settledRun = updateRun(pendingRun.id, { backlogReconcilePending: undefined });
      await persistRunNow(settledRun, 'backlog-reconcile-run-incompatible-multi-pr');
      pendingRun = undefined;
    }
    const queued = queueByBacklogId.get(item.id);
    if (queued) {
      if (item.status !== 'queued' || item.queuedQueueItemId !== queued.id) {
        item.status = 'queued';
        item.queuedQueueItemId = queued.id;
        item.updatedAt = new Date().toISOString();
        delete item.lastDispatchError;
        changed = true;
      }
      if (pendingRun) {
        await persistNow('backlog-reconcile-run-superseded-by-queue');
        const settledRun = updateRun(pendingRun.id, {
          backlogItemId: undefined,
          backlogReconcilePending: undefined,
        });
        await persistRunNow(settledRun, 'backlog-reconcile-run-superseded-by-queue');
      }
      continue;
    }

    // Only an explicit write-ahead repair marker can restore a missing
    // projection. Ordinary historical backlinks are not ownership: an item may
    // have been restored and requeued after that run completed.
    if (pendingRun) {
      if (applyRunObservation(item, pendingRun)) {
        changed = true;
        await persistNow('backlog-reconcile-run-recovered');
      }
      const settledRun = updateRun(pendingRun.id, { backlogReconcilePending: undefined });
      await persistRunNow(settledRun, 'backlog-reconcile-run-recovered');
      continue;
    }

    if (item.queuedQueueItemId && (item.status === 'queued' || item.status === 'dispatching')) {
      item.status = 'needs-attention';
      item.lastDispatchError = `Linked queue item ${item.queuedQueueItemId} was not found after restart`;
      delete item.queuedQueueItemId;
      item.updatedAt = new Date().toISOString();
      changed = true;
    }
  }

  return changed;
}

/**
 * Clear the ADR-053 repair marker on any run NO backlog item claims.
 *
 * Every branch of `reconcileBacklogLinks` walks from a backlog ITEM, so a marked
 * run whose item is gone — deleted, or never linked at all — is reached by none
 * of them. Its marker would stand forever, and `archiveRun`/`deleteRun` refuse a
 * marked run, so the run could never be evicted and the cleanup sweep would skip
 * it on every pass. There is nothing left to reconcile against either: no item
 * means no projection to rebuild, which is exactly why the marker is meaningless
 * here and safe to drop.
 *
 * Runs whose item WAS found are already settled by those branches, so this only
 * ever sees orphans. It runs on EVERY load path, including the one where the
 * backlog file does not exist — a fleet with no backlog at all is precisely
 * where an orphan marker would otherwise be immortal.
 */
async function clearUnclaimedReconcileMarkers(): Promise<void> {
  const claimedRunIds = new Set<string>();
  for (const item of items) {
    if (item.runId) claimedRunIds.add(item.runId);
    for (const projection of item.launchPlanState?.candidates ?? []) {
      if (projection.runId) claimedRunIds.add(projection.runId);
    }
  }
  for (const run of getAllRuns()) {
    if (!run.backlogReconcilePending) continue;
    if (claimedRunIds.has(run.id)) continue;
    if (run.backlogItemId && items.some((item) => item.id === run.backlogItemId)) continue;
    const settledRun = updateRun(run.id, { backlogReconcilePending: undefined });
    await persistRunNow(settledRun, 'backlog-reconcile-unclaimed-marker-cleared');
  }
}

export async function loadBacklog(): Promise<void> {
  items.length = 0;
  itemsById.clear();
  try {
    const raw = await readFile(BACKLOG_FILE(), 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('backlog file must contain an array');
    for (const entry of parsed) {
      const normalized = normalizeStoredItem(entry);
      if (normalized) {
        items.push(normalized);
        itemsById.set(normalized.id, normalized);
      }
    }
    console.log(`[backlog] loaded ${items.length} items from disk`);

    if (await reconcileBacklogLinks()) schedulePersist('load-reconcile');
    await clearUnclaimedReconcileMarkers();
    const orphans = listOrphanedBacklogQueueItems();
    if (orphans.length > 0) {
      console.warn(
        `[backlog] ${orphans.length} queue item(s) reference missing backlog records; remove explicitly from the queue or Doctor`,
      );
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      // No backlog file is the strongest form of "no item claims this run", so
      // the sweep matters MORE here, not less.
      await clearUnclaimedReconcileMarkers();
      const orphans = listOrphanedBacklogQueueItems();
      if (orphans.length > 0) {
        console.warn(
          `[backlog] backlog file missing with ${orphans.length} orphaned queue item(s); remove explicitly from the queue or Doctor`,
        );
      }
      return;
    }
    throw new Error(`[backlog] failed to load backlog: ${(err as Error).message}`);
  }
}

function sortedBacklog(source: readonly BacklogItem[]): BacklogItem[] {
  return [...source].sort(
    (a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt),
  );
}

export function listBacklogItems(params: BacklogListParams = {}): BacklogListResult {
  const tagFilter = normalizeRunTags(params.tags);
  const filtered = items.filter((item) => {
    if (params.project && item.project !== params.project) return false;
    if (params.status && item.status !== params.status) return false;
    if (tagFilter.length > 0) {
      const itemTags = new Set(normalizeRunTags(item.tags));
      if (!tagFilter.every((tag) => itemTags.has(tag))) return false;
    }
    if (!params.includeArchived && params.status !== 'archived' && item.status === 'archived') {
      return false;
    }
    return true;
  });
  return { items: sortedBacklog(filtered).map(publicBacklogItem) };
}

function publicBacklogItem(record: BacklogRecord): BacklogItem {
  return structuredClone(record);
}

function cloneBacklogRecord(record: BacklogRecord): BacklogRecord {
  const clone: BacklogRecord = structuredClone(record);
  if (record.originator) setBacklogOriginator(clone, record.originator);
  return clone;
}

function restampBacklogRecord(record: BacklogRecord, originator: WorkOriginator | undefined): void {
  if (originator) setBacklogOriginator(record, originator);
}

function requireBacklogOriginator(record: BacklogRecord): WorkOriginator {
  if (!record.originator) {
    throw new Error(
      `Backlog item '${record.sourceRef || record.id}' has no WorkOriginator; ` +
        'the post-provenance record is corrupt and cannot dispatch.',
    );
  }
  return structuredClone(record.originator);
}

function nextManualRef(): string {
  let max = 0;
  for (const item of items) {
    const match = item.sourceRef.match(/^MANUAL-(\d+)$/);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `MANUAL-${String(max + 1).padStart(6, '0')}`;
}

function normalizeManualRef(ref: string): string {
  const normalized = ref.trim().toUpperCase();
  const match = normalized.match(/^MANUAL-(\d+)$/);
  if (!match) return normalized;
  return `MANUAL-${String(Number(match[1])).padStart(6, '0')}`;
}

function normalizeAllowedSlots(value: string[] | null | undefined): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const unique = [...new Set(value.map((slot) => slot.trim()).filter(Boolean))];
  if (unique.length === 0) throw new Error('allowedSlots must contain at least one slot when set');
  return unique;
}

function cloneLaunchPlan(plan: BacklogLaunchPlan): BacklogLaunchPlan {
  return {
    ...plan,
    candidates: plan.candidates.map((candidate) => ({
      ...candidate,
      ...(candidate.variant !== undefined ? { variant: candidate.variant.trim() } : {}),
      slotPolicy:
        candidate.slotPolicy.kind === 'exact'
          ? { kind: 'exact', slotId: candidate.slotPolicy.slotId }
          : candidate.slotPolicy.kind === 'pool'
            ? { kind: 'pool', allowedSlots: [...candidate.slotPolicy.allowedSlots] }
            : {
                kind: 'spread',
                ...(candidate.slotPolicy.allowedSlots
                  ? { allowedSlots: [...candidate.slotPolicy.allowedSlots] }
                  : {}),
              },
    })),
  };
}

function normalizeLaunchPlan(value: unknown): BacklogLaunchPlan | undefined {
  if (value === undefined || value === null) return undefined;
  assertBacklogLaunchPlan(value);
  return cloneLaunchPlan(value);
}

function slotsForLaunchPolicy(policy: BacklogLaunchSlotPolicy): string[] | undefined {
  if (policy.kind === 'exact') return [policy.slotId];
  if (policy.kind === 'pool') return policy.allowedSlots;
  return policy.allowedSlots;
}

function launchCandidateByRole(item: BacklogItem, role: BacklogLaunchCandidate['role']) {
  return item.launchPlan?.candidates.find((candidate) => candidate.role === role);
}

type SlotOwnership = { id: string; project: string };

async function loadSlotOwnership(): Promise<SlotOwnership[]> {
  const configuredSlots = (await loadPoolConfigs()).flatMap((pool) => pool.slots);
  if (configuredSlots.length > 0) return configuredSlots;
  return (await loadFleetStatus()).slots.map((slot) => ({ id: slot.slot, project: slot.project }));
}

function assertSlotsBelongToProject(
  slots: SlotOwnership[],
  project: string,
  allowedSlots?: string[],
): void {
  if (!allowedSlots || allowedSlots.length === 0) return;
  for (const slotId of allowedSlots) {
    const slot = slots.find((candidate) => candidate.id === slotId);
    if (!slot) throw new Error(`allowed slot not found: ${slotId}`);
    if (slot.project !== project) {
      throw new Error(`allowed slot ${slotId} belongs to project ${slot.project}, not ${project}`);
    }
  }
}

async function assertAllowedSlotsBelongToProject(item: BacklogItem): Promise<void> {
  const slots = await loadSlotOwnership();
  assertSlotsBelongToProject(slots, item.project, item.allowedSlots);
  for (const candidate of item.launchPlan?.candidates ?? []) {
    assertSlotsBelongToProject(slots, item.project, slotsForLaunchPolicy(candidate.slotPolicy));
  }
}

async function normalizeSourceFields(
  sourceKind: BacklogSourceKind,
  sourceRef: string | undefined,
  flowType: BacklogItem['flowType'],
  project: string,
): Promise<string> {
  await loadProjectVars(project);
  if (sourceKind === 'manual') {
    if (PR_BOUND_FLOW_TYPES.has(flowType)) {
      throw new Error(`Manual backlog items cannot use PR-bound flow '${flowType}'`);
    }
    if (!sourceRef?.trim()) return nextManualRef();
    const normalized = normalizeManualRef(sourceRef);
    if (!MANUAL_REF_RE.test(normalized)) {
      throw new Error('Manual backlog sourceRef must use MANUAL-<numeric-sequence>');
    }
    return normalized;
  }

  const normalized = normalizeTicketRef(sourceRef ?? '');
  validateTicketRef(normalized, flowType);
  const projectConfig = await loadProjectConfig(project);
  assertTicketRefMatchesProjectRepo(normalized, project, projectConfig?.ci?.repo);
  if (sourceKind === 'jira' && !JIRA_KEY_RE.test(normalized)) {
    throw new Error('Jira backlog items require a Jira key or Jira URL sourceRef');
  }
  if (sourceKind === 'github' && !parseGitHubRef(normalized)) {
    throw new Error('GitHub backlog items require a GitHub issue/PR ref or URL sourceRef');
  }
  return normalized;
}

export async function createBacklogItem(
  params: BacklogCreateParams,
  originator: WorkOriginator,
  options: { allowUnreadySpec?: boolean } = {},
): Promise<{ item: BacklogItem }> {
  return withBacklogMutation(async () => {
    if (!params.project?.trim()) throw new Error('Backlog item project is required');
    if (!params.title?.trim()) throw new Error('Backlog item title is required');
    if (!VALID_SOURCE_KINDS.has(params.sourceKind)) throw new Error('Invalid backlog source kind');
    const sourceRef = await normalizeSourceFields(
      params.sourceKind,
      params.sourceRef,
      params.flowType,
      params.project,
    );
    const allowedSlots = normalizeAllowedSlots(params.allowedSlots);
    const tags = normalizeRunTags(params.tags);
    const roadmapItemId = normalizeOptionalString(params.roadmapItemId);
    const specPath = normalizeOptionalSpecPath(params.specPath);
    const runner = normalizeRunnerHint(params.runner);
    const model = normalizeExecutionHint(params.model, 'model');
    const effort = normalizeExecutionHint(params.effort, 'effort');
    const taskTemplate = normalizeBacklogTaskTemplate(params.flowType, params.taskTemplate);
    const app = normalizeOptionalString(params.app);
    const prepareProfile = normalizeOptionalString(params.prepareProfile);
    const mode = normalizeDispatchMode(params.mode);
    const devInteractiveProfile = normalizeDevInteractiveProfile(params.devInteractiveProfile);
    const reviewPolicy = normalizeReviewPolicy(params.reviewPolicy);
    const reviewMode = normalizePrimaryReviewMode(params.reviewMode);
    const reviewContext =
      params.reviewContext == null ? undefined : parseReviewRequestContext(params.reviewContext, 1);
    const waitPolicy = normalizeWaitPolicy(params.waitPolicy);
    const reviewSequence = normalizeRequestedReviewPlan(params.reviewSequence);
    const reviewSequenceContext =
      params.reviewSequenceContext == null
        ? undefined
        : parseReviewRequestContext(params.reviewSequenceContext, reviewSequence?.length ?? 0);
    const launchPlan = normalizeLaunchPlan(params.launchPlan);
    const completionPolicy = normalizeCompletionPolicy(params.completionPolicy);
    const pipelineReview = normalizePipelineReview(params.pipelineReview);
    const skipPrepare = normalizeSkipPrepare(params.skipPrepare);
    const now = new Date().toISOString();
    const item: BacklogRecord = {
      id: randomUUID(),
      project: params.project.trim(),
      title: params.title.trim(),
      sourceKind: params.sourceKind,
      sourceRef,
      ...(params.sourceUrl?.trim() ? { sourceUrl: params.sourceUrl.trim() } : {}),
      flowType: params.flowType,
      status: params.status === 'ready' ? 'ready' : 'candidate',
      ...(params.notes !== undefined ? { notes: params.notes } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      ...(roadmapItemId ? { roadmapItemId } : {}),
      ...(specPath ? { specPath } : {}),
      priority: params.priority ?? 10,
      ...(allowedSlots ? { allowedSlots } : {}),
      ...(typeof params.autoDispatch === 'boolean' ? { autoDispatch: params.autoDispatch } : {}),
      ...(params.multiPr === true ? { multiPr: true } : {}),
      ...(runner ? { runner } : {}),
      ...(model ? { model } : {}),
      ...(params.scripted ? { scripted: params.scripted } : {}),
      ...(effort ? { effort } : {}),
      ...(taskTemplate ? { taskTemplate } : {}),
      ...(app ? { app } : {}),
      ...(prepareProfile ? { prepareProfile } : {}),
      ...(mode ? { mode } : {}),
      ...(devInteractiveProfile ? { devInteractiveProfile } : {}),
      ...(reviewPolicy ? { reviewPolicy } : {}),
      ...(reviewMode ? { reviewMode } : {}),
      ...(reviewContext ? { reviewContext } : {}),
      ...(waitPolicy ? { waitPolicy } : {}),
      ...(reviewSequence ? { reviewSequence } : {}),
      ...(reviewSequenceContext ? { reviewSequenceContext } : {}),
      ...(completionPolicy ? { completionPolicy } : {}),
      ...(pipelineReview ? { pipelineReview } : {}),
      ...(skipPrepare !== undefined ? { skipPrepare } : {}),
      ...(launchPlan ? { launchPlan } : {}),
      createdAt: now,
      updatedAt: now,
    };
    setBacklogOriginator(item, originator);
    assertExecutionHintsCompatible(item);
    await assertAllowedSlotsBelongToProject(item);
    if (!options.allowUnreadySpec) await assertBacklogSpecReady(item);
    items.push(item);
    itemsById.set(item.id, item);
    schedulePersist('create');
    broadcastBacklog();
    return { item: publicBacklogItem(item) };
  });
}

function getItem(itemId: string): BacklogItem {
  const item = itemsById.get(itemId);
  if (!item) throw new Error(`Backlog item not found: ${itemId}`);
  return item;
}

export function getBacklogItemSnapshot(itemId: string): BacklogItem | null {
  const item = items.find((candidate) => candidate.id === itemId);
  return item ? publicBacklogItem(item) : null;
}

export function mutateBacklogItemForTests(
  itemId: string,
  mutation: (item: BacklogItem) => void,
): BacklogItem {
  if (!shouldUseIsolatedBacklogFile(process.env, process.argv)) {
    throw new Error('mutateBacklogItemForTests is available only in an isolated test runtime');
  }
  const item = getItem(itemId);
  mutation(item);
  return publicBacklogItem(item);
}

export function listBacklogItemSnapshots(): BacklogItem[] {
  return items.map(publicBacklogItem);
}

export function backlogRecordOriginator(itemId: string): WorkOriginator | undefined {
  const originator = items.find((item) => item.id === itemId)?.originator;
  return originator ? structuredClone(originator) : undefined;
}

function assertBacklogItemWorkNodeLink(params: {
  itemId: string;
  graphId: string;
  nodeId: string;
}): BacklogItem {
  const item = getItem(params.itemId);
  if (item.workGraphId !== params.graphId || item.workNodeId !== params.nodeId) {
    throw new Error(
      `Backlog item ${params.itemId} is not linked to work graph ${params.graphId}/${params.nodeId}`,
    );
  }
  return item;
}

export function assertBacklogItemAttachedToWorkNode(params: {
  itemId: string;
  graphId: string;
  nodeId: string;
}): void {
  assertBacklogItemWorkNodeLink(params);
}

export async function attachBacklogItemToWorkNode(
  params: {
    itemId: string;
    graphId: string;
    nodeId: string;
  },
  originator?: WorkOriginator,
): Promise<BacklogItem> {
  return withBacklogMutation(async () => {
    const item = getItem(params.itemId);
    if (
      item.workGraphId &&
      (item.workGraphId !== params.graphId || item.workNodeId !== params.nodeId)
    ) {
      throw new Error(
        `Backlog item ${params.itemId} is already linked to work graph ${item.workGraphId}`,
      );
    }
    if (item.multiPr) {
      throw new Error('cannot attach a multi-PR backlog item to a work-graph node');
    }
    item.workGraphId = params.graphId;
    item.workNodeId = params.nodeId;
    item.updatedAt = new Date().toISOString();
    restampBacklogRecord(item, originator);
    await persistNow('work-graph-attach');
    broadcastBacklog();
    return publicBacklogItem(item);
  });
}

export async function detachBacklogItemFromWorkNode(
  params: {
    itemId: string;
    graphId: string;
    nodeId: string;
  },
  originator?: WorkOriginator,
): Promise<BacklogItem> {
  return withBacklogMutation(async () => {
    const item = assertBacklogItemWorkNodeLink(params);
    delete item.workGraphId;
    delete item.workNodeId;
    item.updatedAt = new Date().toISOString();
    restampBacklogRecord(item, originator);
    await persistNow('work-graph-detach');
    broadcastBacklog();
    return publicBacklogItem(item);
  });
}

export async function updateBacklogItem(
  params: BacklogUpdateParams,
  originator?: WorkOriginator,
): Promise<BacklogUpdateResult> {
  return withBacklogMutation(async () => {
    const unknownKeys = Object.keys(params).filter((key) => !BACKLOG_UPDATE_KEYS.has(key));
    if (unknownKeys.length > 0) {
      throw new Error('backlog.update cannot mutate lifecycle, run linkage, or dispatch errors');
    }
    const itemIndex = items.findIndex((candidate) => candidate.id === params.itemId);
    if (itemIndex < 0) throw new Error(`Backlog item not found: ${params.itemId}`);
    const item = items[itemIndex]!;
    await assertUpdateKeepsSpecReady(item, params);
    const snapshot = cloneBacklogRecord(item);
    const nextProject = params.project === undefined ? item.project : params.project.trim();
    const nextSourceKind = params.sourceKind ?? item.sourceKind;
    const nextFlowType = params.flowType ?? item.flowType;
    const flowChanged = nextFlowType !== item.flowType;
    if (!nextProject) throw new Error('Backlog item project is required');
    if (!VALID_SOURCE_KINDS.has(nextSourceKind)) throw new Error('Invalid backlog source kind');
    try {
      if (nextProject !== item.project) {
        if (item.workGraphId || item.workNodeId) {
          throw new Error('Cannot change project while the backlog item is linked to a work graph');
        }
        if (item.runId || item.queuedQueueItemId) {
          throw new Error(
            'Cannot change project while the backlog item is linked to a queue or run',
          );
        }
        if (!EDITABLE_BACKLOG_STATUSES.has(item.status)) {
          throw new Error(`Cannot change project while backlog item is ${item.status}`);
        }
        item.project = nextProject;
        delete item.allowedSlots;
        delete item.taskTemplate;
        delete item.app;
        delete item.prepareProfile;
        delete item.scripted;
        delete item.launchPlan;
        delete item.launchPlanState;
      }
      if (params.title !== undefined) {
        if (!params.title.trim()) throw new Error('Backlog item title is required');
        item.title = params.title.trim();
      }
      if (
        params.sourceKind !== undefined ||
        params.sourceRef !== undefined ||
        params.flowType !== undefined
      ) {
        item.sourceKind = nextSourceKind;
        item.flowType = nextFlowType;
        item.sourceRef = await normalizeSourceFields(
          nextSourceKind,
          params.sourceRef ?? item.sourceRef,
          nextFlowType,
          nextProject,
        );
        if (flowChanged) {
          if (params.taskTemplate === undefined) delete item.taskTemplate;
          if (params.mode === undefined) delete item.mode;
          if (params.devInteractiveProfile === undefined) delete item.devInteractiveProfile;
        }
      } else if (nextProject !== snapshot.project) {
        item.sourceRef = await normalizeSourceFields(
          nextSourceKind,
          item.sourceRef,
          nextFlowType,
          nextProject,
        );
      }
      if (params.sourceUrl !== undefined) {
        if (params.sourceUrl === null || !params.sourceUrl.trim()) delete item.sourceUrl;
        else item.sourceUrl = params.sourceUrl.trim();
      }
      if (params.notes !== undefined) {
        if (params.notes === null) delete item.notes;
        else item.notes = params.notes;
      }
      if (params.tags !== undefined) {
        const tags = params.tags === null ? [] : normalizeRunTags(params.tags);
        if (tags.length === 0) delete item.tags;
        else item.tags = tags;
      }
      if (params.roadmapItemId !== undefined) {
        const roadmapItemId =
          params.roadmapItemId === null ? undefined : normalizeOptionalString(params.roadmapItemId);
        if (!roadmapItemId) delete item.roadmapItemId;
        else item.roadmapItemId = roadmapItemId;
      }
      if (params.specPath !== undefined) {
        const specPath =
          params.specPath === null ? undefined : normalizeOptionalSpecPath(params.specPath);
        if (!specPath) delete item.specPath;
        else item.specPath = specPath;
      }
      if (params.priority !== undefined) item.priority = params.priority;
      if (params.allowedSlots !== undefined) {
        if (params.allowedSlots === null) delete item.allowedSlots;
        else item.allowedSlots = normalizeAllowedSlots(params.allowedSlots);
      }
      if (params.autoDispatch !== undefined) item.autoDispatch = params.autoDispatch;
      if (params.multiPr !== undefined) {
        if (params.multiPr === null || params.multiPr === false) delete item.multiPr;
        else item.multiPr = true;
      }
      if (params.runner !== undefined) {
        const runner = params.runner === null ? undefined : normalizeRunnerHint(params.runner);
        if (runner) item.runner = runner;
        else delete item.runner;
      }
      if (params.model !== undefined) {
        const model =
          params.model === null ? undefined : normalizeExecutionHint(params.model, 'model');
        if (model) item.model = model;
        else delete item.model;
      }
      if (params.scripted !== undefined) {
        if (params.scripted === null) delete item.scripted;
        else item.scripted = params.scripted;
      }
      if (params.effort !== undefined) {
        const effort =
          params.effort === null ? undefined : normalizeExecutionHint(params.effort, 'effort');
        if (effort) item.effort = effort;
        else delete item.effort;
      }
      if (params.taskTemplate !== undefined) {
        const taskTemplate =
          params.taskTemplate === null
            ? undefined
            : normalizeBacklogTaskTemplate(item.flowType, params.taskTemplate);
        if (taskTemplate) item.taskTemplate = taskTemplate;
        else delete item.taskTemplate;
      } else if (item.taskTemplate) {
        item.taskTemplate = normalizeBacklogTaskTemplate(item.flowType, item.taskTemplate);
      }
      if (params.app !== undefined) {
        const app = params.app === null ? undefined : normalizeOptionalString(params.app);
        if (app) item.app = app;
        else delete item.app;
      }
      if (params.prepareProfile !== undefined) {
        const prepareProfile =
          params.prepareProfile === null
            ? undefined
            : normalizeOptionalString(params.prepareProfile);
        if (prepareProfile) item.prepareProfile = prepareProfile;
        else delete item.prepareProfile;
      }
      if (params.mode !== undefined) {
        const mode = params.mode === null ? undefined : normalizeDispatchMode(params.mode);
        if (mode) item.mode = mode;
        else delete item.mode;
      }
      if (params.devInteractiveProfile !== undefined) {
        const devInteractiveProfile =
          params.devInteractiveProfile === null
            ? undefined
            : normalizeDevInteractiveProfile(params.devInteractiveProfile);
        if (devInteractiveProfile) item.devInteractiveProfile = devInteractiveProfile;
        else delete item.devInteractiveProfile;
      }
      if (params.waitPolicy !== undefined) {
        const waitPolicy =
          params.waitPolicy === null ? undefined : normalizeWaitPolicy(params.waitPolicy);
        if (waitPolicy) item.waitPolicy = waitPolicy;
        else delete item.waitPolicy;
      }
      if (params.reviewMode !== undefined) {
        const mode = normalizePrimaryReviewMode(params.reviewMode);
        if (mode) item.reviewMode = mode;
        else delete item.reviewMode;
      }
      if (params.reviewContext !== undefined) {
        if (params.reviewContext === null) delete item.reviewContext;
        else item.reviewContext = parseReviewRequestContext(params.reviewContext, 1);
      }
      if (params.reviewPolicy !== undefined) {
        const reviewPolicy =
          params.reviewPolicy === null ? undefined : normalizeReviewPolicy(params.reviewPolicy);
        if (reviewPolicy) item.reviewPolicy = reviewPolicy;
        else delete item.reviewPolicy;
      }
      if (params.reviewSequence !== undefined) {
        const reviewSequence =
          params.reviewSequence === null
            ? undefined
            : normalizeRequestedReviewPlan(params.reviewSequence);
        if (reviewSequence) item.reviewSequence = reviewSequence;
        else delete item.reviewSequence;
      }
      if (params.reviewSequenceContext !== undefined) {
        if (params.reviewSequenceContext === null) delete item.reviewSequenceContext;
        else
          item.reviewSequenceContext = parseReviewRequestContext(
            params.reviewSequenceContext,
            item.reviewSequence?.length ?? 0,
          );
      }
      if (params.completionPolicy !== undefined) {
        const completionPolicy = normalizeCompletionPolicy(params.completionPolicy);
        if (completionPolicy) item.completionPolicy = completionPolicy;
        else delete item.completionPolicy;
      }
      if (params.pipelineReview !== undefined) {
        const pipelineReview = normalizePipelineReview(params.pipelineReview);
        if (pipelineReview) item.pipelineReview = pipelineReview;
        else delete item.pipelineReview;
      }
      if (params.skipPrepare !== undefined) {
        const skipPrepare = normalizeSkipPrepare(params.skipPrepare);
        if (skipPrepare !== undefined) item.skipPrepare = skipPrepare;
        else delete item.skipPrepare;
      }
      if (params.launchPlan !== undefined) {
        if (params.launchPlan === null) {
          delete item.launchPlan;
          delete item.launchPlanState;
        } else {
          item.launchPlan = normalizeLaunchPlan(params.launchPlan);
          delete item.launchPlanState;
        }
      }
      assertExecutionHintsCompatible(item);
      if (
        params.project !== undefined ||
        params.allowedSlots !== undefined ||
        params.launchPlan !== undefined
      ) {
        await assertAllowedSlotsBelongToProject(item);
      }
      item.updatedAt = new Date().toISOString();
      restampBacklogRecord(item, originator);
    } catch (err) {
      items[itemIndex] = snapshot;
      itemsById.set(snapshot.id, snapshot);
      throw err;
    }
    schedulePersist('update');
    broadcastBacklog();
    return { item: publicBacklogItem(item) };
  });
}

export async function deleteBacklogItem(itemId: string): Promise<OkResult> {
  return withBacklogMutation(async () => {
    const idx = items.findIndex((candidate) => candidate.id === itemId);
    if (idx < 0) throw new Error(`Backlog item not found: ${itemId}`);
    const item = items[idx];
    const hasQueueLink = getQueueSnapshot().some(
      (queueItem) => queueItem.backlogItemId === itemId && queueItem.status !== 'cancelled',
    );
    const runs = getAllRuns();
    const runById = new Map(runs.map((run) => [run.id, run]));
    const linkedRun = item.runId ? runById.get(item.runId) : undefined;
    const hasActiveItemRunLink = Boolean(
      item.runId && (!linkedRun || !isTerminalRunStatus(linkedRun.status)),
    );
    const hasActiveRunLink = runs.some(
      (run) => run.backlogItemId === itemId && !isTerminalRunStatus(run.status),
    );
    if (item.workGraphId || item.workNodeId) {
      throw new Error('Cannot delete backlog item linked to a work graph');
    }
    if (hasQueueLink || hasActiveItemRunLink || hasActiveRunLink) {
      throw new Error('Cannot delete backlog item linked to active queue/run');
    }
    items.splice(idx, 1);
    itemsById.delete(item.id);
    for (const stale of getQueueSnapshot().filter(
      (queueItem) => queueItem.backlogItemId === itemId && queueItem.status === 'cancelled',
    )) {
      removeQueueItemInternal(stale.id, 'backlog-delete-purge-cancelled');
    }
    schedulePersist('delete');
    broadcastBacklog();
    return { ok: true };
  });
}

export async function markBacklogItemReady(
  params: BacklogMarkReadyParams,
  originator?: WorkOriginator,
): Promise<{ item: BacklogItem }> {
  return withBacklogMutation(async () => {
    const item = getItem(params.itemId);
    await normalizeSourceFields(item.sourceKind, item.sourceRef, item.flowType, item.project);
    await assertBacklogSpecReady(item);
    item.status = 'ready';
    item.updatedAt = new Date().toISOString();
    delete item.runId;
    delete item.lastObservedRunStatus;
    delete item.lastDispatchError;
    restampBacklogRecord(item, originator);
    schedulePersist('mark-ready');
    broadcastBacklog();
    return { item: publicBacklogItem(item) };
  });
}

export async function archiveBacklogItem(
  params: {
    itemId: string;
  },
  originator?: WorkOriginator,
): Promise<{ item: BacklogItem }> {
  return withBacklogMutation(async () => {
    const item = getItem(params.itemId);
    if (!ARCHIVABLE_BACKLOG_STATUSES.has(item.status)) {
      throw new Error(`Cannot archive backlog item in status ${item.status}`);
    }
    item.status = 'archived';
    delete item.queuedQueueItemId;
    item.updatedAt = new Date().toISOString();
    restampBacklogRecord(item, originator);
    schedulePersist('archive');
    broadcastBacklog();
    return { item: publicBacklogItem(item) };
  });
}

export async function closeShippedBacklogItem(
  params: {
    itemId: string;
    prRef?: string;
    note?: string;
  },
  originator?: WorkOriginator,
): Promise<{ item: BacklogItem }> {
  return withBacklogMutation(async () => {
    const item = getItem(params.itemId);
    if (item.status === 'done' || item.status === 'archived') {
      throw new GatewayMethodError(
        'BACKLOG_ALREADY_TERMINAL',
        `Backlog item ${item.sourceRef ?? item.id} is already ${item.status}.`,
        { userAction: 'Nothing to close. Inspect items with `farmslot backlog list`.' },
      );
    }
    if (item.status === 'running' || item.status === 'dispatching') {
      throw new GatewayMethodError(
        'BACKLOG_ITEM_ACTIVE',
        `Backlog item ${item.sourceRef ?? item.id} has an active run (${item.runId ?? 'unknown'}).`,
        {
          userAction: `Cancel it first with \`farmslot run cancel ${item.runId ?? '<runId>'}\`, then re-run close-shipped.`,
        },
      );
    }
    // Remove any pending queue row — reconcile would otherwise force the item
    // back to queued (and auto-dispatch could still pick it up) after close.
    if (item.queuedQueueItemId) {
      if (isQueueItemStarting(item.queuedQueueItemId)) {
        // Queue→run handoff is in flight: the row is dispatching but the run
        // does not exist yet. Removing it now would strand an untracked run.
        throw new GatewayMethodError(
          'BACKLOG_ITEM_ACTIVE',
          `Backlog item ${item.sourceRef ?? item.id} is mid-dispatch.`,
          {
            userAction:
              'Wait for the run to appear (`farmslot run list --active`), cancel it with `farmslot run cancel <runId>`, then re-run close-shipped.',
          },
        );
      }
      removeQueueItemInternal(item.queuedQueueItemId, 'close-shipped');
      await persistQueueNow();
      delete item.queuedQueueItemId;
    }
    item.status = 'done';
    delete item.runId;
    delete item.lastObservedRunStatus;
    delete item.lastDispatchError;
    item.shipped = {
      ...(params.prRef ? { prRef: params.prRef } : {}),
      ...(params.note ? { note: params.note } : {}),
      closedAt: new Date().toISOString(),
    };
    delete item.queuedQueueItemId;
    item.updatedAt = new Date().toISOString();
    restampBacklogRecord(item, originator);
    schedulePersist('close-shipped');
    broadcastBacklog();
    return { item: publicBacklogItem(item) };
  });
}

export async function getBacklogSpec(params: BacklogSpecGetParams): Promise<BacklogSpecGetResult> {
  const item = getItem(params.itemId);
  if (!item.specPath) throw new Error(`Backlog item has no attached spec: ${params.itemId}`);
  const absolute = resolveSpecPath(item.specPath);
  const content = await readFile(absolute, 'utf-8');
  return {
    itemId: item.id,
    path: item.specPath,
    content,
    hash: createHash('sha256').update(content).digest('hex'),
  };
}

export async function markBacklogItemNeedsAttention(params: {
  itemId: string;
  reason: string;
  clearQueueLink?: boolean;
}): Promise<{ item: BacklogItem }> {
  return withBacklogMutation(async () => {
    const item = getItem(params.itemId);
    item.status = 'needs-attention';
    item.lastDispatchError = params.reason;
    if (params.clearQueueLink) delete item.queuedQueueItemId;
    item.updatedAt = new Date().toISOString();
    await persistNow('work-graph-needs-attention');
    broadcastBacklog();
    return { item: publicBacklogItem(item) };
  });
}

function applyBacklogQueueDispatchRefusal(
  item: BacklogRecord,
  refusal: PendingBacklogDispatchRefusal,
): boolean {
  if (item.status === 'done' || item.status === 'archived') return false;
  if (item.launchPlan && refusal.launchCandidateId) {
    if (refusal.launchPlanId && refusal.launchPlanId !== item.launchPlan.id) return false;
    ensureLaunchPlanState(item);
    const projection =
      item.launchPlanState!.candidates.find(
        (candidate) => candidate.queueItemId === refusal.queueItemId,
      ) ?? projectionForCandidate(item, refusal.launchCandidateId);
    if (!projection) return false;
    if (
      projection.runId ||
      (projection.queueItemId && projection.queueItemId !== refusal.queueItemId)
    ) {
      return false;
    }
    delete projection.queueItemId;
    projection.status = 'blocked';
    projection.waitingReason = refusal.reason;
    if (item.launchPlanState!.baselineQueueItemId === refusal.queueItemId) {
      delete item.launchPlanState!.baselineQueueItemId;
    }
    if (item.queuedQueueItemId === refusal.queueItemId) delete item.queuedQueueItemId;
    item.lastDispatchError = refusal.reason;
    rollUpLaunchPlanStatus(item);
    item.updatedAt = new Date().toISOString();
    return true;
  }
  if (item.runId || (item.queuedQueueItemId && item.queuedQueueItemId !== refusal.queueItemId)) {
    return false;
  }
  item.status = 'needs-attention';
  item.lastDispatchError = refusal.reason;
  if (item.queuedQueueItemId === refusal.queueItemId) delete item.queuedQueueItemId;
  if (item.launchPlanState) {
    if (item.launchPlanState.baselineQueueItemId === refusal.queueItemId) {
      delete item.launchPlanState.baselineQueueItemId;
    }
    for (const projection of item.launchPlanState.candidates) {
      if (projection.queueItemId === refusal.queueItemId) {
        delete projection.queueItemId;
        projection.status = 'blocked';
        projection.waitingReason = refusal.reason;
      }
    }
  }
  item.updatedAt = new Date().toISOString();
  return true;
}

/**
 * Propagate a non-retryable queue dispatch refusal (such as AUTH_FORBIDDEN)
 * back to its linked backlog item so Command Center surfaces `needs-attention`
 * and the exact actionable error instead of an endless waiting-list retry.
 */
export async function markBacklogQueueDispatchFailed(
  refusal: PendingBacklogDispatchRefusal,
): Promise<boolean> {
  return withBacklogMutation(async () => {
    const item = itemsById.get(refusal.backlogItemId);
    if (!item || !applyBacklogQueueDispatchRefusal(item, refusal)) return false;
    await persistNow('dispatch-queue-non-retryable-failure');
    broadcastBacklog();
    return true;
  });
}

function backlogItemRequiresNativeRunner(item: BacklogItem): boolean {
  if (runnerRequiresNativeTransport(item.runner)) return true;
  return (
    item.launchPlan?.candidates.some((candidate) =>
      runnerRequiresNativeTransport(candidate.runner ?? item.runner),
    ) ?? false
  );
}

export function assertBacklogItemNativeOwner(
  item: BacklogItem,
  originator: WorkOriginator | undefined,
): void {
  if (!backlogItemRequiresNativeRunner(item)) return;
  requireNativeProfileOwner(originator?.kind === 'principal' ? originator.principalId : undefined);
}

/** Fail fast before enqueue side effects (such as archiving prior runs) when native ownership fails. */
export function assertBacklogItemNativeOwnerForEnqueue(
  itemId: string,
  originator?: WorkOriginator,
): void {
  const item = itemsById.get(itemId);
  if (!item) return;
  assertBacklogItemNativeOwner(item, originator ?? item.originator);
}

function launchCandidateKey(
  backlogItemId: string,
  launchPlanId: string,
  candidateId: string,
): string {
  return JSON.stringify([backlogItemId, launchPlanId, candidateId]);
}

async function materializeMissingComparisonCandidates(
  item: BacklogRecord,
  baselineRun: Run,
): Promise<boolean> {
  if (!item.launchPlan) return false;
  let changed = false;
  for (const comparison of item.launchPlan.candidates.filter(
    (candidate) => candidate.role === 'comparison',
  )) {
    const existingProjection = projectionForCandidate(item, comparison.id);
    if (
      existingProjection?.queueItemId ||
      existingProjection?.runId ||
      existingProjection?.status === 'blocked' ||
      existingProjection?.status === 'failed' ||
      existingProjection?.status === 'cancelled'
    ) {
      continue;
    }
    // The baseline is this row's parent, so the candidate takes its transport where the runner can.
    const comparisonQueueItem = addItem(
      await buildBacklogQueueParams(
        item,
        { workGraphId: item.workGraphId, workNodeId: item.workNodeId },
        comparison,
        baselineRun,
      ),
      requireBacklogOriginator(item),
    );
    reserveCandidateAttempt(item, comparisonQueueItem);
    if (existingProjection) {
      existingProjection.status = 'queued';
      existingProjection.queueItemId = comparisonQueueItem.id;
      changed = true;
    }
    await persistQueueNow();
  }
  return changed;
}

async function buildInitialContext(item: BacklogItem): Promise<string> {
  const specMarkdown = await readBacklogSpecMarkdown(item);
  return [
    specMarkdown?.trim() ? `Backlog markdown spec (${item.specPath}):\n${specMarkdown.trim()}` : '',
    item.notes?.trim() ? `## Backlog notes\n\n${item.notes.trim()}` : '',
    `## Backlog source: ${item.sourceKind} ${item.sourceRef}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

async function buildManualTicketData(
  item: BacklogItem,
): Promise<QueueItem['ticketData'] | undefined> {
  if (item.sourceKind !== 'manual') return undefined;
  const specMarkdown = await readBacklogSpecMarkdown(item);
  const acceptanceCriteria = specMarkdown ? extractBacklogAcceptanceCriteria(specMarkdown) : [];
  // ACs render via {{ACCEPTANCE_CRITERIA}}; keeping the spec's own AC section
  // in the description duplicates the list in TASK.md — and its `- [ ]` lines
  // are live checkboxes that skew step numbering for checklist consumers.
  const description = specMarkdown ? stripBacklogAcceptanceCriteriaSection(specMarkdown) : '';
  return {
    source: 'manual',
    title: item.title,
    description: description || item.notes?.trim() || item.title,
    acceptanceCriteria,
    affectedArea: '',
    stepsToReproduce: [],
    screenshots: [],
    labels: normalizeRunTags(['backlog', ...(item.tags ?? [])]),
    comments: [],
    linkedTickets: [],
  };
}

async function resolveBacklogTaskTemplate(
  item: BacklogItem,
): Promise<TaskTemplateSelection | undefined> {
  if (!item.taskTemplate) return undefined;
  const projectVars = await loadProjectVars(item.project);
  const selectedTemplate = await resolveWorkerTemplateSelection(
    projectVars,
    item.flowType,
    item.taskTemplate,
  );
  return {
    fileName: selectedTemplate.fileName,
    variant: selectedTemplate.variant,
  };
}

function queueFieldsForSlotPolicy(policy: BacklogLaunchSlotPolicy): {
  slotId?: string;
  allowedSlots?: string[];
} {
  if (policy.kind === 'exact') return { slotId: policy.slotId, allowedSlots: [policy.slotId] };
  if (policy.kind === 'pool') return { allowedSlots: policy.allowedSlots };
  return policy.allowedSlots ? { allowedSlots: policy.allowedSlots } : {};
}

// Next monotonic attempt for a launch-plan candidate. Persisted per-candidate on the
// projection (launchPlanState), so it survives restart and is independent of the wall
// clock — each (re)enqueue produces a strictly higher value than the current owner.
// Next attempt for a candidate — PURE: it does not mutate the projection, so a
// build that never produces a queue row (e.g. addItem rejects an active run)
// cannot leave the counter ahead of reality. The high-water mark is reserved
// only after a queue row is actually created, via reserveCandidateAttempt.
function nextCandidateAttempt(item: BacklogItem, candidateId: string): number {
  ensureLaunchPlanState(item);
  return (projectionForCandidate(item, candidateId)?.attempt ?? 0) + 1;
}

// Reserve the candidate's high-water mark AFTER its queue row exists, so a late
// echo from the old owner is rejected by attempt before the retry starts. Called
// post-addItem; addItem dedup can return an existing (lower-attempt) row, so use
// max to never regress.
function reserveCandidateAttempt(item: BacklogItem, queueItem: QueueItem): void {
  if (!queueItem.launchCandidateId || queueItem.launchAttempt == null) return;
  const projection = projectionForCandidate(item, queueItem.launchCandidateId);
  if (projection) projection.attempt = Math.max(projection.attempt ?? 0, queueItem.launchAttempt);
}

async function buildBacklogQueueParams(
  item: BacklogItem,
  options: { workGraphId?: string; workNodeId?: string; archivedPriorRunIds?: string[] },
  candidate?: BacklogLaunchCandidate,
  baselineRun?: Run,
): Promise<InternalDispatchQueueAddParams> {
  const slotFields = candidate ? queueFieldsForSlotPolicy(candidate.slotPolicy) : {};
  const isComparison = candidate?.role === 'comparison';
  const taskTemplate = candidate ? undefined : await resolveBacklogTaskTemplate(item);
  return {
    backlogItemId: item.id,
    workGraphId: options.workGraphId,
    workNodeId: options.workNodeId,
    archivedPriorRunIds: options.archivedPriorRunIds,
    launchPlanId: item.launchPlan?.id,
    launchCandidateId: candidate?.id,
    launchGroupId: item.launchPlanState?.launchGroupId,
    launchSlotPolicy: candidate?.slotPolicy.kind,
    launchAttempt: candidate ? nextCandidateAttempt(item, candidate.id) : undefined,
    label: candidate
      ? `Backlog: ${item.title} — ${candidate.label ?? candidate.id}`
      : `Backlog: ${item.title}`,
    flowType: item.flowType,
    project: item.project,
    ticketOrPr: item.sourceRef,
    familyId: isComparison ? (baselineRun?.familyId ?? baselineRun?.id) : undefined,
    parentRunId: isComparison ? baselineRun?.id : undefined,
    familyRootTicketOrPr: isComparison ? item.sourceRef : undefined,
    lane: isComparison ? 'comparison' : undefined,
    variant: isComparison ? candidate.variant?.trim() : undefined,
    priority: item.priority,
    tags: item.tags,
    initialContext: await buildInitialContext(item),
    ticketData: await buildManualTicketData(item),
    allowedSlots: candidate ? slotFields.allowedSlots : item.allowedSlots,
    slotId: slotFields.slotId,
    runner: candidate?.runner ?? item.runner,
    model: candidate?.model ?? item.model,
    scripted: item.scripted,
    completionPolicy: item.completionPolicy,
    pipelineReview: item.pipelineReview,
    ...(item.skipPrepare !== undefined ? { skipPrepare: item.skipPrepare } : {}),
    effort: candidate?.effort ?? item.effort,
    taskTemplate,
    app: item.app,
    prepareProfile: item.prepareProfile,
    mode: item.mode,
    devInteractiveProfile: item.devInteractiveProfile,
    reviewPolicy: item.reviewPolicy,
    reviewMode: item.reviewMode,
    reviewContext: item.reviewContext,
    waitPolicy: item.waitPolicy,
    reviewSequence: item.reviewSequence,
    reviewSequenceContext: item.reviewSequenceContext,
    // Backlog handoff persists queue+backlog links before dispatch can consume the queue item.
    autoDispatch: false,
  };
}

async function assertAutoDispatchEligible(item: BacklogItem): Promise<void> {
  // A multi-PR item returns to ready after every merged slice; auto-dispatch
  // would re-run the same spec in a loop until close-shipped. Each slice is
  // an explicit operator enqueue.
  if (item.multiPr) throw new Error('multi-PR items require explicit enqueue per slice');
  if (!item.autoDispatch) throw new Error('item autoDispatch is disabled');
  const projectConfig = await loadProjectConfig(item.project);
  if (!projectConfig?.backlog?.autoDispatch?.enabled) {
    throw new Error('project backlog auto-dispatch is disabled');
  }
  if (!item.allowedSlots || item.allowedSlots.length === 0) {
    throw new Error('auto-dispatch requires explicit allowedSlots');
  }
  await assertAllowedSlotsBelongToProject(item);
}

export async function enqueueBacklogItem(
  params: {
    itemId: string;
    auto?: boolean;
  },
  options: {
    workGraphId?: string;
    workNodeId?: string;
    dispatchOriginator?: WorkOriginator;
    /** Failed runs of this multi-PR item archived just before (standing-rerun.ts). */
    archivedPriorRunIds?: string[];
  } = {},
  originator?: WorkOriginator,
): Promise<BacklogEnqueueResult> {
  return withBacklogMutation(async () => {
    const item = getItem(params.itemId);
    if (item.status !== 'ready')
      throw new Error(`Cannot enqueue backlog item in status ${item.status}`);
    if (
      item.workGraphId &&
      (item.workGraphId !== options.workGraphId || item.workNodeId !== options.workNodeId)
    ) {
      throw new Error(GRAPH_ENQUEUE_ERROR);
    }
    if (item.queuedQueueItemId || item.runId)
      throw new Error('Backlog item is already linked to queue/run');
    const attemptedAt = new Date().toISOString();
    item.lastDispatchAttempt = attemptedAt;
    const dispatchOriginator =
      options.dispatchOriginator ?? originator ?? requireBacklogOriginator(item);
    try {
      // Fail fast on native-owner mismatch before mutating or queueing doomed rows.
      assertBacklogItemNativeOwner(item, dispatchOriginator);
      // Stored legacy live loops stay readable; queueing them needs an operator repair first.
      if (item.reviewSequence) assertReviewSequence(item.reviewSequence, { maxRows: 5 });
      await assertAllowedSlotsBelongToProject(item);
      if (params.auto) await assertAutoDispatchEligible(item);
      item.sourceRef = await normalizeSourceFields(
        item.sourceKind,
        item.sourceRef,
        item.flowType,
        item.project,
      );
      await assertBacklogSpecReady(item);
      if (item.status !== 'ready' || item.queuedQueueItemId || item.runId) {
        throw new Error('Backlog item changed while enqueue validation was running');
      }
      for (const stale of getQueueSnapshot().filter(
        (queueItem) => queueItem.backlogItemId === item.id && queueItem.status === 'cancelled',
      )) {
        removeQueueItemInternal(stale.id, 'backlog-enqueue-purge-cancelled');
      }
      const baselineCandidate = item.launchPlan ? launchCandidateByRole(item, 'baseline') : null;
      if (item.launchPlan) ensureLaunchPlanState(item);
      const existingQueueItem = getQueueSnapshot().find(
        (queueItem) =>
          (baselineCandidate
            ? queueItem.backlogItemId === item.id &&
              queueItem.launchPlanId === item.launchPlan?.id &&
              queueItem.launchCandidateId === baselineCandidate.id
            : queueItem.backlogItemId === item.id) &&
          (queueItem.status === 'queued' || queueItem.status === 'dispatching'),
      );
      if (existingQueueItem) {
        item.status = 'queued';
        item.queuedQueueItemId = existingQueueItem.id;
        if (baselineCandidate) {
          const projection = projectionForCandidate(item, baselineCandidate.id);
          if (projection) {
            projection.status = 'queued';
            projection.queueItemId = existingQueueItem.id;
          }
          item.launchPlanState!.baselineQueueItemId = existingQueueItem.id;
        }
        delete item.lastDispatchError;
        item.updatedAt = new Date().toISOString();
        restampBacklogRecord(item, originator);
        await persistNow('enqueue-existing');
        broadcastBacklog();
        return { item: publicBacklogItem(item), queueItem: existingQueueItem };
      }
      const queueParams = await buildBacklogQueueParams(
        item,
        options,
        baselineCandidate ?? undefined,
      );
      const queueItem = addItem(queueParams, dispatchOriginator, {
        transportDefault: await queueTransportDefault(queueParams),
      });
      reserveCandidateAttempt(item, queueItem);
      await persistQueueNow();
      item.status = 'queued';
      item.queuedQueueItemId = queueItem.id;
      if (baselineCandidate) {
        const projection = projectionForCandidate(item, baselineCandidate.id);
        if (projection) {
          projection.status = 'queued';
          projection.queueItemId = queueItem.id;
        }
        item.launchPlanState!.baselineQueueItemId = queueItem.id;
      }
      delete item.lastDispatchError;
      item.updatedAt = new Date().toISOString();
      restampBacklogRecord(item, originator);
      await persistNow('enqueue');
      broadcastBacklog();
      tryDispatchNext().catch((err) => {
        console.error(`[backlog] queued item auto-dispatch failed: ${(err as Error).message}`);
      });
      return { item: publicBacklogItem(item), queueItem };
    } catch (err) {
      item.lastDispatchError = (err as Error).message;
      item.updatedAt = new Date().toISOString();
      restampBacklogRecord(item, originator);
      await persistNow('enqueue-failed');
      broadcastBacklog();
      throw err;
    }
  });
}

/** `workNode` is the owning step: only its work graph may dequeue a linked item. */
export async function dequeueBacklogItem(
  params: { itemId: string },
  originator?: WorkOriginator,
  workNode?: { graphId: string; nodeId: string },
): Promise<{ item: BacklogItem }> {
  return withBacklogMutation(async () => {
    const item = workNode
      ? assertBacklogItemWorkNodeLink({ itemId: params.itemId, ...workNode })
      : getItem(params.itemId);
    if (!workNode && (item.workGraphId || item.workNodeId)) {
      throw new Error(
        'Backlog item is linked to a work graph; use work graph controls to cancel queued work',
      );
    }
    if (item.status !== 'queued' && item.status !== 'dispatching') {
      throw new Error(`Cannot dequeue backlog item in status ${item.status}`);
    }
    const linkedRun = item.runId ? getAllRuns().find((run) => run.id === item.runId) : undefined;
    if (linkedRun && !isTerminalRunStatus(linkedRun.status)) {
      throw new Error(`Cannot dequeue backlog item with active run ${linkedRun.id}`);
    }
    const linkedQueueItems = getQueueSnapshot().filter(
      (queueItem) => queueItem.backlogItemId === item.id,
    );
    if (linkedQueueItems.some((queueItem) => isQueueItemStarting(queueItem.id))) {
      throw new Error('Cannot dequeue backlog item while dispatch is in progress');
    }
    for (const queueItem of linkedQueueItems) {
      removeQueueItemInternal(queueItem.id, 'backlog-dequeue');
    }
    if (item.launchPlan && item.launchPlanState) {
      for (const projection of item.launchPlanState.candidates) {
        if (projection.status === 'queued') projection.status = 'planned';
        delete projection.queueItemId;
      }
      delete item.launchPlanState.baselineQueueItemId;
    }
    delete item.queuedQueueItemId;
    delete item.runId;
    delete item.lastObservedRunStatus;
    item.status = 'ready';
    delete item.lastDispatchError;
    item.updatedAt = new Date().toISOString();
    restampBacklogRecord(item, originator);
    await persistQueueNow();
    schedulePersist('dequeue');
    broadcastBacklog();
    return { item: publicBacklogItem(item) };
  });
}

function block(item: BacklogRecord, reason: string): BacklogBlockedItem {
  return { item: publicBacklogItem(item), reason };
}

async function blockedReasonForReadyItem(item: BacklogRecord): Promise<string | null> {
  try {
    if (item.status !== 'ready') return `status is ${item.status}`;
    if (item.queuedQueueItemId || item.runId) return 'already linked to queue/run';
    if (item.workGraphId) return GRAPH_ENQUEUE_ERROR;
    assertBacklogItemNativeOwner(item, item.originator);
    await assertAutoDispatchEligible(item);
    await normalizeSourceFields(item.sourceKind, item.sourceRef, item.flowType, item.project);
    await assertBacklogSpecReady(item);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

export async function autoDispatchBacklogReady(
  params: BacklogAutoDispatchTickParams = {},
): Promise<BacklogAutoDispatchTickResult> {
  const tickKey = params.project ?? '*';
  const overlapsGlobal = tickKey === '*' && autoDispatchTickInFlight.size > 0;
  const overlapsProject = tickKey !== '*' && autoDispatchTickInFlight.has('*');
  if (overlapsGlobal || overlapsProject || autoDispatchTickInFlight.has(tickKey)) {
    return { enqueued: [], blocked: [] };
  }
  autoDispatchTickInFlight.add(tickKey);
  const enqueued: BacklogEnqueueResult[] = [];
  const blocked: BacklogBlockedItem[] = [];
  try {
    const candidates = sortedBacklog(
      items.filter(
        (item) =>
          item.status === 'ready' &&
          !item.workGraphId &&
          (!params.project || item.project === params.project),
      ),
    );
    for (const item of candidates) {
      const reason = await blockedReasonForReadyItem(item);
      if (reason) {
        blocked.push(block(item, reason));
        continue;
      }
      try {
        enqueued.push(await enqueueBacklogItem({ itemId: item.id, auto: true }));
      } catch (err) {
        blocked.push(block(item, (err as Error).message));
      }
    }
    return { enqueued, blocked };
  } finally {
    autoDispatchTickInFlight.delete(tickKey);
  }
}

export async function upcomingBacklogItems(
  params: BacklogUpcomingParams = {},
): Promise<BacklogUpcomingResult> {
  const ready = sortedBacklog(
    items.filter(
      (item) =>
        item.status === 'ready' &&
        !item.workGraphId &&
        (!params.project || item.project === params.project),
    ),
  );
  const limited = ready.slice(0, params.limit ?? ready.length);
  const blocked: BacklogBlockedItem[] = [];
  const eligible: BacklogItem[] = [];
  for (const item of limited) {
    const reason = await blockedReasonForReadyItem(item);
    if (reason) blocked.push(block(item, reason));
    else eligible.push(publicBacklogItem(item));
  }
  return { ready: eligible, blocked };
}

/**
 * Shared non-launch "run started" transition for queue handoff and direct soft-link.
 * Keeps status/runId/lastObservedRunStatus/queued clear + persist + broadcast in one place.
 */
async function applyRunStartToItem(
  item: BacklogItem,
  run: Run,
  persistReason: string,
): Promise<void> {
  item.status = 'running';
  item.runId = run.id;
  item.lastObservedRunStatus = 'monitoring';
  delete item.queuedQueueItemId;
  item.updatedAt = new Date().toISOString();
  await persistNow(persistReason);
  broadcastBacklog();
}

export async function markBacklogRunStarted(queueItem: QueueItem, run: Run): Promise<void> {
  const backlogItemId = queueItem.backlogItemId;
  if (!backlogItemId) return;
  await withBacklogMutation(async () => {
    const item = items.find((candidate) => candidate.id === backlogItemId);
    if (!item) return;
    if (TERMINAL_STATUSES.has(item.status)) return;
    if (item.launchPlan && queueItem.launchCandidateId) {
      // The queue row must belong to the item's CURRENT plan and name a real
      // candidate — a row from a since-replaced plan must not inject a bogus
      // candidate into the new plan state (mirrors applyLaunchPlanRunObservation).
      if (queueItem.launchPlanId !== item.launchPlan.id) return;
      if (!item.launchPlan.candidates.some((c) => c.id === queueItem.launchCandidateId)) return;
      ensureLaunchPlanState(item);
      item.launchPlanState!.launchGroupId =
        queueItem.launchGroupId ?? item.launchPlanState!.launchGroupId;
      const projection = projectionForCandidate(item, queueItem.launchCandidateId);
      if (projection) {
        projection.status = 'running';
        projection.runId = run.id;
        projection.attempt = queueItem.launchAttempt ?? run.launchAttempt ?? projection.attempt;
        projection.slotId = run.slotId ?? queueItem.slotId;
        delete projection.queueItemId;
      }
      if (queueItem.launchCandidateId === launchCandidateByRole(item, 'baseline')?.id) {
        item.runId = run.id;
        item.lastObservedRunStatus = run.status;
        item.launchPlanState!.baselineRunId = run.id;
        delete item.queuedQueueItemId;
        await materializeMissingComparisonCandidates(item, run);
      }
      rollUpLaunchPlanStatus(item);
      item.updatedAt = new Date().toISOString();
      // Await durable backlog write so queue-row drop after handoff cannot race
      // a crash that leaves needs-attention without item.runId.
      await persistNow('launch-run-started');
      broadcastBacklog();
      return;
    }
    await applyRunStartToItem(item, run, 'run-started');
  });
}

/**
 * A multi-PR item advances only through its linked run. Its other runs stay unarchived
 * between nights, and replaying one would put a second live run on the ticket.
 */
export function supersededMultiPrRunReplayRefusal(
  run: Pick<Run, 'id' | 'backlogItemId'>,
): string | null {
  const item = run.backlogItemId
    ? items.find((candidate) => candidate.id === run.backlogItemId)
    : undefined;
  if (!item?.multiPr || (item.runId === run.id && !item.queuedQueueItemId)) return null;
  return (
    `Run ${run.id.slice(0, 8)} is an earlier run of multi-PR backlog item ${item.sourceRef}; ` +
    'replaying it would start a second run on the ticket. Start a new run from the item instead.'
  );
}

export function isValidManualBacklogRunHandoff(
  backlogItemId: string | undefined,
  ticketOrPr: string,
  project: string,
): boolean {
  const normalizedRef = normalizeManualRef(ticketOrPr);
  if (!backlogItemId || !MANUAL_REF_RE.test(normalizedRef)) return false;
  const item = items.find((candidate) => candidate.id === backlogItemId);
  return Boolean(
    item &&
    item.sourceKind === 'manual' &&
    item.sourceRef === normalizedRef &&
    item.project === project &&
    HANDOFF_ACTIVE_STATUSES.has(item.status),
  );
}

/** Outcome of matching a direct run.create to a backlog item by sourceRef. */
export type DirectRunBacklogLinkResult =
  | { action: 'linked'; itemId: string; initialContext: string }
  | { action: 'warned'; itemId: string; reason: string }
  | { action: 'none' };

/**
 * Soft-link a directly-created run to a backlog item whose sourceRef matches
 * ticketOrPr in the same project. Operators often call run.create with a TAT-*
 * (or other Jira/GitHub) key that already sits on the board; without this link
 * the item stays candidate/ready with no runId while the run proceeds.
 *
 * MANUAL-* still requires the backlog enqueue handoff path. Queue-claimed
 * creates already set run.backlogItemId and call markBacklogRunStarted — skip
 * those. When a match exists but cannot be linked (active queue/run, graph,
 * launch plan, non-linkable status), log a warning naming the item.
 */
export async function linkDirectRunToMatchingBacklog(
  run: Run,
): Promise<DirectRunBacklogLinkResult> {
  if (run.backlogItemId) return { action: 'none' };
  const ticketOrPr = run.ticketOrPr?.trim();
  if (!ticketOrPr || !run.project?.trim()) return { action: 'none' };

  return withBacklogMutation(async () => {
    const matches = items.filter(
      (item) => item.project === run.project && item.sourceRef === ticketOrPr,
    );
    if (matches.length === 0) return { action: 'none' as const };

    const byCreated = (a: BacklogItem, b: BacklogItem) => a.createdAt.localeCompare(b.createdAt);

    const linkable = selectSoftLinkableBacklogItem(matches, run);

    if (linkable) {
      const initialContext = await buildInitialContext(linkable);
      await applyRunStartToItem(linkable, run, 'direct-run-soft-link');
      console.log(
        `[backlog] soft-linked run ${run.id.slice(0, 8)} to backlog item ${linkable.id} ` +
          `(${linkable.sourceRef}) via sourceRef match on run.create`,
      );
      return { action: 'linked' as const, itemId: linkable.id, initialContext };
    }

    const [primary] = matches.sort(byCreated);
    if (!primary) return { action: 'none' as const };

    // Internally-chained creates (comparison-lane trials / parent-child
    // successors) often re-use ticketOrPr without backlogItemId. When the
    // board item is already linked that is expected, not an operator mistake —
    // skip the noisy warn.
    if (run.parentRunId || run.lane === 'comparison') {
      return { action: 'none' as const };
    }

    const reason = primary.workGraphId
      ? 'item is work-graph linked; use workGraph.schedulerTick'
      : primary.launchPlan
        ? 'item has a launch plan; use backlog.enqueue'
        : primary.runId
          ? `item already linked to run ${primary.runId}`
          : primary.queuedQueueItemId
            ? `item already queued (${primary.queuedQueueItemId})`
            : `item status is ${primary.status}`;
    console.warn(
      `[backlog] run.create ticketOrPr=${ticketOrPr} matches backlog item ${primary.id} ` +
        `(${primary.sourceRef}, status=${primary.status}) but was not linked: ${reason}`,
    );
    return { action: 'warned' as const, itemId: primary.id, reason };
  });
}

/**
 * Repair a missing backlog/run handoff for an existing run.
 *
 * The durable run backlink is written before the backlog projection. If the
 * process stops between those writes, load-time backlog reconciliation can
 * recover from run.backlogItemId instead of leaving an item linked to a run
 * that does not point back.
 */
export async function reconcileBacklogRun(
  params: BacklogReconcileRunParams,
  originator?: WorkOriginator,
): Promise<BacklogReconcileRunResult> {
  const reject = (message: string, userAction?: string): never => {
    throw new GatewayMethodError('BACKLOG_RECONCILE_REJECTED', message, { userAction });
  };
  if (!params.itemId?.trim()) reject('backlog.reconcileRun requires itemId');
  if (!params.runId?.trim()) reject('backlog.reconcileRun requires runId');

  return withBacklogMutation(async () => {
    const item = getItem(params.itemId);
    const run = getRun(params.runId);
    if (!run) {
      throw new GatewayMethodError('BACKLOG_RECONCILE_REJECTED', `Run not found: ${params.runId}`, {
        userAction: 'List runs and pass the full run id.',
      });
    }
    if (item.status === 'archived') reject('Cannot reconcile an archived backlog item');
    if (item.multiPr) {
      reject('Multi-PR backlog items intentionally do not retain one authoritative run');
    }
    if (!item.sourceRef.trim() || !run.ticketOrPr?.trim()) {
      reject('Backlog item and run must both have a source reference');
    }
    if (item.project !== run.project) {
      reject(
        `Backlog project ${item.project} does not match run project ${run.project ?? '(none)'}`,
      );
    }
    if (item.sourceRef !== run.ticketOrPr) {
      reject(
        `Backlog sourceRef ${item.sourceRef} does not match run ticketOrPr ${run.ticketOrPr ?? '(none)'}`,
      );
    }
    if (run.parentRunId || run.lane !== 'production') {
      reject('Only a root production run can be reconciled to a backlog item');
    }
    if (run.launchPlanId || run.launchCandidateId || run.launchGroupId) {
      reject('Launch-plan candidate runs must reconcile through their candidate handoff');
    }
    if (item.launchPlan) {
      reject('Launch-plan backlog items must reconcile through their candidate handoff');
    }
    if (item.queuedQueueItemId) {
      reject(`Backlog item is already queued (${item.queuedQueueItemId})`);
    }
    if (item.runId && item.runId !== run.id) {
      reject(`Backlog item is already linked to run ${item.runId}`);
    }
    if (run.backlogItemId && run.backlogItemId !== item.id) {
      reject(`Run is already linked to backlog item ${run.backlogItemId}`);
    }
    const competingRun = getAllRuns().find(
      (candidate) => candidate.id !== run.id && candidate.backlogItemId === item.id,
    );
    if (competingRun) {
      reject(`Backlog item is already linked from run ${competingRun.id}`);
    }
    if (run.workGraphId && run.workGraphId !== item.workGraphId) {
      reject(`Run belongs to work graph ${run.workGraphId}, not ${item.workGraphId}`);
    }
    if (run.workNodeId && run.workNodeId !== item.workNodeId) {
      reject(`Run belongs to work node ${run.workNodeId}, not ${item.workNodeId}`);
    }
    if (run.status === 'cancelled' && run.redirectedToRunId) {
      reject(`Run redirects to successor ${run.redirectedToRunId}; reconcile that run`);
    }

    const linkedRun = updateRun(run.id, {
      backlogItemId: item.id,
      backlogReconcilePending: true,
      ...(item.workGraphId ? { workGraphId: item.workGraphId } : {}),
      ...(item.workNodeId ? { workNodeId: item.workNodeId } : {}),
    });
    await persistRunNow(linkedRun, 'backlog-reconcile-run-link');

    // This is an explicit operator repair, not a potentially stale background
    // event. The selected run becomes authoritative after all ownership and
    // identity checks above, even when the item currently has a terminal state.
    applyRunObservation(item, linkedRun);
    restampBacklogRecord(item, originator);
    await persistNow('backlog-reconcile-run');
    const settledRun = updateRun(linkedRun.id, { backlogReconcilePending: undefined });
    await persistRunNow(settledRun, 'backlog-reconcile-run-settled');
    broadcastBacklog();
    return {
      item: getBacklogItemSnapshot(item.id)!,
      run: settledRun,
    };
  });
}

/**
 * Returns the settle promise so ADR-053's transition router can await it before
 * ticking the work graph, and **propagates failure** — a router that cannot tell a
 * failed settle from a successful one would tick the scheduler against stale
 * backlog state while reporting `ok`. Fire-and-forget callers must attach their own
 * `.catch`.
 *
 * ⚠ Do not add a trailing `.catch` here. Swallowing the rejection would make
 * ADR-053's `backlog-settle` effect report success on failure, and the work-graph
 * tick would then schedule against a backlog that never settled.
 */
export async function markBacklogRunObserved(run: Run): Promise<void> {
  if (run.archivedAt) return;
  await withBacklogMutation(async () => {
    const item =
      items.find((candidate) => candidate.runId === run.id) ??
      (run.backlogItemId
        ? items.find((candidate) => candidate.id === run.backlogItemId)
        : undefined);
    if (!item) return;
    // Historical-echo guard — scoped to multi-PR items only. They are the sole
    // items that return to `ready` and get re-dispatched per slice, so a late
    // RUN_UPDATED from a finished slice could otherwise clear the next slice's
    // queue/run link or reset the item (including resurrecting a failed slice).
    // A multi-PR item advances ONLY through its own currently-linked run
    // (item.runId === run.id); while it holds any queue or run link, an
    // observation from a different run is a stale echo and is dropped
    // regardless of that run's status. Every other item goes terminal and is
    // already protected by shouldApplyLinkedRunObservation. Launch-plan items
    // are never multi-PR (assertExecutionHintsCompatible), so their candidate
    // observation path is intentionally untouched here.
    if (
      (item.multiPr || run.engineState?.publishGate?.humanPublicationAdoption) &&
      item.runId !== run.id &&
      (item.queuedQueueItemId != null || item.runId != null)
    ) {
      return;
    }
    if (!shouldApplyLinkedRunObservation(item, run)) return;
    if (applyRunObservation(item, run)) {
      // Awaited, not scheduled: `schedulePersist` drops the write's rejection, so a
      // failed backlog write would still resolve this promise and ADR-053's
      // `backlog-settle` effect would report `ok` — ticking the scheduler and skipping
      // `backlogReconcilePending` while the durable file still holds pre-cancel state.
      await persistNow('run-observed');
      broadcastBacklog();
    }
  });

  // A cancel publishes its terminal run before this awaited settle. Clear the
  // write-ahead marker only after the backlog mutation above is durable; eviction
  // rejects marked runs, so a failed settle cannot discard the only repair source.
  const storedRun = getRun(run.id);
  if (storedRun?.backlogReconcilePending) {
    const settledRun = updateRun(run.id, { backlogReconcilePending: undefined });
    await persistRunNow(settledRun, 'backlog-run-observed-settled');
  }
}

export async function markBacklogRunReleased(
  runId: string,
  options: ReleaseBacklogRunLinkOptions = {},
): Promise<string[]> {
  return withBacklogMutation(async () => {
    let changed = false;
    const graphIds = new Set<string>();
    for (const item of items) {
      if (!releaseBacklogRunLink(item, runId, options)) continue;
      changed = true;
      if (item.workGraphId) graphIds.add(item.workGraphId);
    }
    if (changed) {
      schedulePersist('run-deleted');
      broadcastBacklog();
    }
    return [...graphIds];
  });
}
