import Ajv from 'ajv';

import {
  assertPRMonitorConfig,
  assertPRRepairExecutionProfile,
  monitoredPRKey,
  type PRMonitor,
  type PRMonitorIncident,
} from '@farmslot/protocol';

import { ownerGenerationSchema, samePrincipalOwner } from '../security/work-originator.js';

import type { PRMonitorStoreData } from './store.js';

const timestamp = {
  type: 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$',
};
const text = { type: 'string', minLength: 1 };
const counter = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const signal = {
  type: 'object',
  additionalProperties: false,
  required: ['key', 'revision', 'kind', 'summary', 'url'],
  properties: {
    key: text,
    revision: text,
    kind: { enum: ['review', 'feedback', 'check', 'conflict'] },
    summary: text,
    url: text,
    checkName: text,
    reviewedCommit: text,
  },
};

const ajv = new Ajv();
const validate = ajv.compile<PRMonitorStoreData>({
  type: 'object',
  additionalProperties: false,
  required: ['version', 'revision', 'monitors'],
  properties: {
    version: { const: 1 },
    revision: counter,
    projectPolicies: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'ownerId',
          'project',
          'revision',
          'enabled',
          'activatedAt',
          'updatedAt',
          'config',
        ],
        properties: {
          ownerId: text,
          ownerGeneration: ownerGenerationSchema,
          project: text,
          revision: { ...counter, minimum: 1 },
          enabled: { type: 'boolean' },
          activatedAt: timestamp,
          updatedAt: timestamp,
          config: { type: 'object' },
        },
      },
    },
    publicationEnrollments: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['ownerId', 'project', 'runId', 'prKey', 'monitorId'],
        properties: {
          ownerId: text,
          ownerGeneration: ownerGenerationSchema,
          project: text,
          runId: text,
          prKey: text,
          monitorId: text,
        },
      },
    },
    monitors: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id',
          'revision',
          'ownerId',
          'config',
          'lifecycle',
          'createdAt',
          'updatedAt',
          'originatingRunIds',
          'incidents',
        ],
        properties: {
          id: text,
          revision: { ...counter, minimum: 1 },
          observationGeneration: counter,
          ownerId: text,
          ownerGeneration: ownerGenerationSchema,
          config: { type: 'object' },
          lifecycle: { enum: ['active', 'paused', 'stopped', 'finished'] },
          createdAt: timestamp,
          updatedAt: timestamp,
          originatingRunIds: { type: 'array', uniqueItems: true, items: text },
          observationError: text,
          nextCheckAt: timestamp,
          observation: {
            type: 'object',
            additionalProperties: false,
            required: [
              'checkedAt',
              'headSha',
              'title',
              'author',
              'state',
              'draft',
              'mergeability',
              'reviewDecision',
              'signals',
            ],
            properties: {
              checkedAt: timestamp,
              headSha: text,
              title: text,
              author: text,
              state: { enum: ['open', 'closed', 'merged'] },
              draft: { type: 'boolean' },
              mergeability: { enum: ['mergeable', 'conflicting', 'unknown'] },
              reviewDecision: {
                enum: ['approved', 'changes-requested', 'review-required', 'unknown'],
              },
              signals: { type: 'array', items: signal },
              checks: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['key', 'name', 'status', 'url'],
                  properties: {
                    key: text,
                    name: text,
                    url: text,
                    status: {
                      enum: ['passed', 'failed', 'pending', 'cancelled', 'skipped', 'unknown'],
                    },
                  },
                },
              },
              repairAccess: {
                type: 'object',
                additionalProperties: false,
                required: ['allowed'],
                properties: {
                  allowed: { type: 'boolean' },
                  reason: text,
                  headRepository: text,
                  headBranch: text,
                },
              },
            },
          },
          incidents: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'signal', 'firstObservedAt', 'lastObservedAt', 'attemptCount'],
              properties: {
                id: text,
                signal,
                firstObservedAt: timestamp,
                lastObservedAt: timestamp,
                resolvedAt: timestamp,
                acknowledgedAt: timestamp,
                snoozedUntil: timestamp,
                handledAt: timestamp,
                attemptCount: counter,
                repairChainId: text,
                repairChainClosedAt: timestamp,
                queueItemId: text,
                runId: text,
                waitingReason: text,
                resumeCondition: text,
                lastAttemptAt: timestamp,
              },
            },
          },
          repairs: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: [
                'id',
                'mode',
                'state',
                'project',
                'execution',
                'headSha',
                'incidentIds',
                'createdAt',
              ],
              properties: {
                id: text,
                mode: { enum: ['automatic', 'manual'] },
                state: {
                  enum: ['pending', 'queued', 'running', 'blocked', 'finished', 'cancelled'],
                },
                project: text,
                execution: { type: 'object' },
                tier: { enum: ['tier-a', 'tier-b', 'tier-c'] },
                escalationReason: text,
                workspaceId: text,
                headSha: text,
                incidentIds: { type: 'array', items: text, minItems: 1, uniqueItems: true },
                createdAt: timestamp,
                completedAt: timestamp,
                queueItemId: text,
                runId: text,
                waitingReason: text,
                nextAdmissionAt: timestamp,
              },
            },
          },
          longTermMonitoring: {
            type: 'object',
            additionalProperties: false,
            required: ['handedOffAt'],
            properties: {
              handedOffAt: timestamp,
              sourceRunId: text,
              releasedSlotId: text,
              autoTransition: { type: 'boolean' },
            },
          },
          repairWorkspace: {
            type: 'object',
            additionalProperties: false,
            required: [
              'workspaceId',
              'machine',
              'tier',
              'checkoutPath',
              'headSha',
              'headBranch',
              'state',
              'diskBytes',
              'createdAt',
              'lastUsedAt',
            ],
            properties: {
              workspaceId: text,
              machine: text,
              tier: { enum: ['tier-a', 'tier-b'] },
              checkoutPath: text,
              headSha: text,
              headBranch: text,
              state: { enum: ['active', 'idle', 'pruning', 'pruned'] },
              diskBytes: counter,
              createdAt: timestamp,
              lastUsedAt: timestamp,
              idleExpiresAt: timestamp,
              prunedAt: timestamp,
            },
          },
        },
      },
    },
    recoveryBoundaries: { type: 'object', additionalProperties: { type: 'string' } },
  },
});

export function decodeMonitorStore(value: unknown): PRMonitorStoreData {
  if (!validate(value)) {
    throw new Error(`Invalid PR monitor store: ${ajv.errorsText(validate.errors)}`);
  }
  const ids = new Set<string>();
  const policies = new Set<string>();
  for (const policy of value.projectPolicies ?? []) {
    const { autoHandoffToLongTermMonitoring, ...monitorConfig } = policy.config;
    if (
      autoHandoffToLongTermMonitoring !== undefined &&
      typeof autoHandoffToLongTermMonitoring !== 'boolean'
    ) {
      throw new Error('Project policy autoHandoffToLongTermMonitoring must be a boolean');
    }
    assertPRMonitorConfig({
      ...monitorConfig,
      project: policy.project,
      pr: { host: monitorConfig.account?.host, repo: 'validation/validation', number: 1 },
    });
    const key = JSON.stringify([policy.ownerId, policy.ownerGeneration ?? 0, policy.project]);
    if (policies.has(key)) throw new Error('Duplicate project monitoring policy');
    policies.add(key);
  }
  const subscriptions = new Set<string>();
  for (const monitor of value.monitors) {
    assertPRMonitorConfig(monitor.config);
    const repairIds = new Set<string>();
    for (const repair of monitor.repairs ?? []) {
      assertPRRepairExecutionProfile(repair.execution);
      if (
        repairIds.has(repair.id) ||
        repair.incidentIds.some((id) => !monitor.incidents.some((incident) => incident.id === id))
      )
        throw new Error('Invalid repair request identity or incident reference');
      repairIds.add(repair.id);
    }
    const config = monitor.config;
    const key = JSON.stringify([
      monitoredPRKey(config.pr),
      monitor.ownerId,
      monitor.ownerGeneration ?? 0,
      config.teamId ?? null,
      config.account.host.toLowerCase(),
      config.account.login.toLowerCase(),
    ]);
    if (ids.has(monitor.id) || subscriptions.has(key))
      throw new Error('Duplicate PR monitor identity');
    ids.add(monitor.id);
    subscriptions.add(key);
    if (
      new Set(monitor.incidents.map((incident) => incident.id)).size !== monitor.incidents.length
    ) {
      throw new Error('Duplicate PR monitor incident identity');
    }
  }
  const enrollments = new Set<string>();
  for (const entry of value.publicationEnrollments ?? []) {
    const key = JSON.stringify([
      entry.ownerId,
      entry.ownerGeneration ?? 0,
      entry.project,
      entry.runId,
      entry.prKey,
    ]);
    if (
      enrollments.has(key) ||
      !value.monitors.some(
        (monitor) =>
          monitor.id === entry.monitorId &&
          samePrincipalOwner(monitor, entry) &&
          monitoredPRKey(monitor.config.pr) === entry.prKey,
      )
    )
      throw new Error('Invalid publication enrollment receipt');
    enrollments.add(key);
  }
  return value;
}

function buildRepairHistoryMap(
  monitors: readonly PRMonitor[],
  historyKey: (monitor: PRMonitor, incident: PRMonitorIncident) => string,
) {
  const history = new Map<
    string,
    { runs: Set<string>; lastAttemptAt?: string; handledAt?: string }
  >();
  for (const monitor of monitors) {
    for (const incident of monitor.incidents) {
      const key = historyKey(monitor, incident);
      const entry = history.get(key) ?? { runs: new Set<string>() };
      for (const repair of monitor.repairs ?? [])
        if (repair.runId && repair.incidentIds.includes(incident.id)) entry.runs.add(repair.runId);
      if (
        incident.lastAttemptAt &&
        (!entry.lastAttemptAt || incident.lastAttemptAt > entry.lastAttemptAt)
      )
        entry.lastAttemptAt = incident.lastAttemptAt;
      if (incident.handledAt && (!entry.handledAt || incident.handledAt > entry.handledAt))
        entry.handledAt = incident.handledAt;
      history.set(key, entry);
    }
  }
  return history;
}

function applyHistoryToMonitor(
  monitor: PRMonitor,
  history: Map<string, { runs: Set<string>; lastAttemptAt?: string; handledAt?: string }>,
  historyKey: (monitor: PRMonitor, incident: PRMonitorIncident) => string,
): boolean {
  // Execution history belongs to these known incident revisions even while provider
  // observations are stale. Fresh provider reads must not erase repair limits or handling.
  const manual = monitor.repairs?.some(
    (repair) =>
      repair.mode === 'manual' && repair.state !== 'finished' && repair.state !== 'cancelled',
  );
  let changed = false;
  for (const incident of monitor.incidents) {
    const entry = history.get(historyKey(monitor, incident));
    if (!entry) continue;
    if (entry.runs.size > incident.attemptCount) {
      incident.attemptCount = entry.runs.size;
      changed = true;
    }
    if (
      entry.lastAttemptAt &&
      (!incident.lastAttemptAt || incident.lastAttemptAt < entry.lastAttemptAt)
    ) {
      incident.lastAttemptAt = entry.lastAttemptAt;
      changed = true;
    }
    if (
      !manual &&
      !incident.handledAt &&
      entry.handledAt &&
      (incident.signal.kind === 'review' || incident.signal.kind === 'feedback')
    ) {
      incident.handledAt = entry.handledAt;
      incident.waitingReason = 'This feedback revision was handled by a prior authorized repair';
      changed = true;
    }
  }
  return changed;
}

/** Share execution deduplication, never credentials, report contents or another owner's run links. */
export function reconcileMonitorRepairHistory(
  data: PRMonitorStoreData,
  touch: (monitor: PRMonitor) => void,
): void {
  // Subscriptions can first observe different attempts in the same failure
  // chain. Join their chains only where the same incident proves overlap.
  // Check names alone would also join failures after confirmed recovery.
  const parents = new Map<string, string>();
  const root = (key: string): string => {
    const parent = parents.get(key);
    if (!parent || parent === key) return key;
    const result = root(parent);
    parents.set(key, result);
    return result;
  };
  const incidentKey = (monitor: PRMonitor, id: string) =>
    `${monitoredPRKey(monitor.config.pr)}:${id}`;
  for (const monitor of data.monitors) {
    for (const incident of monitor.incidents) {
      if (!incident.repairChainId) continue;
      const member = root(incidentKey(monitor, incident.id));
      const chain = root(incidentKey(monitor, incident.repairChainId));
      if (member !== chain) parents.set(member, chain);
    }
  }
  const historyKey = (monitor: PRMonitor, incident: PRMonitorIncident) =>
    root(incidentKey(monitor, incident.id));
  const history = buildRepairHistoryMap(data.monitors, historyKey);
  for (const monitor of data.monitors) {
    if (applyHistoryToMonitor(monitor, history, historyKey)) touch(monitor);
  }
}
