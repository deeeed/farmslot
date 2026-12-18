import {
  isSuccessfulRun,
  isTerminalRunStatus,
  isWorkNodeSession,
  normalizeRunTags,
  projectSessionNodeStatus,
  type Run,
  WORK_SESSION_LABEL_MAX,
  WORK_SESSION_ROLES,
  type WorkGraphSessionNodeSpec,
  type WorkNode,
  type WorkNodeSession,
  type WorkReferenceStatus,
  type WorkSessionLifecycleState,
} from '@farmslot/protocol';

import { invalidWorkGraphParams } from './interactive-edges.js';

export function isBacklogNode(node: WorkNode): boolean {
  return node.kind === 'backlog';
}

export function isReferenceNode(node: WorkNode): boolean {
  return node.kind === 'reference';
}

export function isSessionNode(node: WorkNode): boolean {
  return node.kind === 'session';
}

export function referenceStatusToNodeStatus(status: WorkReferenceStatus): WorkNode['status'] {
  if (status === 'satisfied') return 'succeeded';
  if (status === 'waived') return 'skipped';
  if (status === 'failed') return 'failed';
  if (status === 'blocked') return 'needs-attention';
  return 'waiting';
}

export function syncReferenceNode(node: WorkNode, now: string): void {
  if (!isReferenceNode(node)) return;
  const status = node.reference?.status ?? 'unknown';
  node.status = referenceStatusToNodeStatus(status);
  node.waitingOn =
    status === 'pending' || status === 'unknown' || status === 'blocked'
      ? [
          {
            kind: 'upstream',
            detail: `Waiting on ${node.reference?.kind ?? 'external'} reference ${
              node.reference?.ref ?? node.id
            }`,
          },
        ]
      : [];
  node.updatedAt = now;
}

function optionalText(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > max || /[\r\n]/.test(value))
    invalidWorkGraphParams(`session.${name} must be a single line of at most ${max} characters`);
  return value.trim() || undefined;
}

type SessionPatch = Partial<Pick<WorkGraphSessionNodeSpec, 'slotId' | 'runId' | 'role' | 'label'>>;

function normalizeSessionPatch(patch: SessionPatch): SessionPatch {
  if (patch.role !== undefined && !WORK_SESSION_ROLES.includes(patch.role))
    invalidWorkGraphParams(`session.role must be one of ${WORK_SESSION_ROLES.join(', ')}`);
  const label = optionalText(patch.label, 'label', WORK_SESSION_LABEL_MAX);
  const slotId = optionalText(patch.slotId, 'slotId', 200);
  const runId = optionalText(patch.runId, 'runId', 200);
  return {
    ...(patch.role ? { role: patch.role } : {}),
    ...(label ? { label } : {}),
    ...(slotId ? { slotId } : {}),
    ...(runId ? { runId } : {}),
  };
}

/** Validated session binding for a new node; identity is immutable afterwards. */
export function normalizeSessionSpec(spec: unknown): WorkNodeSession {
  if (!isWorkNodeSession(spec))
    invalidWorkGraphParams(
      'Session work nodes require session.nativeSessionId and executionNodeId',
    );
  const nativeSessionId = optionalText(spec.nativeSessionId, 'nativeSessionId', 200)!;
  const executionNodeId = optionalText(spec.executionNodeId, 'executionNodeId', 200)!;
  return { nativeSessionId, executionNodeId, ...normalizeSessionPatch(spec) };
}

/** Applies a binding patch to a session node; returns false for non-session nodes. */
export function patchSessionNode(node: WorkNode, patch: SessionPatch | undefined): void {
  if (patch === undefined) return;
  if (!isSessionNode(node) || !node.session)
    invalidWorkGraphParams('Only session nodes can update session data');
  const next = normalizeSessionPatch(patch);
  for (const key of ['slotId', 'runId', 'role', 'label'] as const) {
    if (key in patch) {
      if (next[key] === undefined) delete node.session[key];
      else Object.assign(node.session, { [key]: next[key] });
    }
  }
}

export interface SessionObservation {
  state: WorkSessionLifecycleState;
  pendingRequest: boolean;
  observedAt: string;
}

/**
 * Projects a session node's status from the last gateway-observed session state and its
 * bound run. Returns true for session nodes so the scheduler skips dispatch logic for them.
 */
export function syncSessionNode(
  node: WorkNode,
  findRun: (runId: string) => Run | undefined,
  now: string,
): boolean {
  if (!isSessionNode(node) || !node.session) return false;
  const session = node.session;
  const run = session.runId ? findRun(session.runId) : undefined;
  if (run) session.observedRunStatus = run.status;
  const status = projectSessionNodeStatus({
    sessionState: session.observedState,
    pendingRequest: session.pendingRequest,
    runStatus: run?.status,
    runSucceeded: run && isTerminalRunStatus(run.status) ? isSuccessfulRun(run) : undefined,
  });
  const waitingOn: WorkNode['waitingOn'] =
    status === 'gated' ? [{ kind: 'policy', detail: 'Session is waiting on the operator' }] : [];
  if (node.status !== status || node.waitingOn.length !== waitingOn.length) {
    node.status = status;
    node.waitingOn = waitingOn;
    node.updatedAt = now;
  }
  return true;
}

/** `family-done` outcome of a session node, read from its projected status. */
export function sessionNodeOutcome(node: WorkNode): 'success' | 'failure' | null {
  if (node.status === 'succeeded') return 'success';
  if (node.status === 'failed' || node.status === 'skipped') return 'failure';
  return null;
}

export function sessionNodeTags(tags: readonly string[] | undefined): string[] | undefined {
  const normalized = normalizeRunTags(tags ? [...tags] : undefined);
  return normalized.length ? normalized : undefined;
}
