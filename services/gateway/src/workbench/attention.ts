// ADR-080 A5.1 attention actions: what a row offers, what the operator is asked, and how one
// answer reaches its target. The target's own method does the work and keeps its own checks.
import {
  decisionNeedsOperator,
  Methods,
  type NativeSessionReadResult,
  type Principal,
  type Run,
  type RunDecision,
  sameWorkbenchAttentionAction,
  type WorkbenchAttention,
  type WorkbenchAttentionAction,
  type WorkbenchAttentionDetail,
  type WorkbenchAttentionResolveParams,
  type WorkbenchAttentionResolveResult,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { nativeSessionRoute } from '../methods/native-session.js';
import { latestHandoff, windowById } from '../runtime-capabilities/shared-devices/windows.js';
import type { RuntimeCapabilityStoreSnapshot } from '../runtime-capabilities/store.js';

type NativeRequestAction = Extract<WorkbenchAttentionAction, { kind: 'native-request' }>;
type QuarantineAction = Extract<WorkbenchAttentionAction, { kind: 'quarantine' }>;

/** What a row's attention is now. `attention` is absent once nothing is waiting. */
export interface LiveAttention {
  attention?: WorkbenchAttention;
  detail?: WorkbenchAttentionDetail;
}

/** The target methods an answer is sent through, bound to the authenticated caller. */
export interface AttentionPorts {
  respond(params: Record<string, unknown>): Promise<unknown>;
  resolveDecision(params: {
    runId: string;
    decisionId: string;
    actionId: string;
  }): Promise<unknown>;
  retryClean(
    params: { slotId: string; physicalId: string },
    expected: { handoffId: string; epoch: number },
  ): Promise<{ outcome: 'clean' | 'quarantined'; reason?: string }>;
}

/**
 * A decision without a payload is fully described by its title and text, so it can be answered
 * here. Any payload is something to review (a PR package, findings, evidence), and the run page
 * binds the answer to the version it showed. The workbench never builds those bindings.
 */
function answerableHere(decision: RunDecision): boolean {
  return !decision.payload && decision.type !== 'retrospective';
}

function runDecisionDetail(decision: RunDecision): WorkbenchAttentionDetail {
  return {
    kind: 'run-decision',
    title: decision.title,
    description: decision.description,
    actions: answerableHere(decision) ? decision.actions : [],
  };
}

export function runAttentionDetail(
  attention: WorkbenchAttention | undefined,
  run: Run | undefined,
  snapshot: RuntimeCapabilityStoreSnapshot,
): WorkbenchAttentionDetail | undefined {
  const action = attention?.action;
  if (action?.kind === 'quarantine')
    return {
      kind: 'quarantine',
      device: action.claimId,
      reason:
        latestHandoff(snapshot, action.claimId)?.quarantine?.reason ?? 'cleanup did not finish',
    };
  const decision = action && run?.decisions.find(decisionNeedsOperator);
  return decision ? runDecisionDetail(decision) : undefined;
}

/** The oldest unanswered request of a chat, read from its host now. */
export async function readNativeAttention(
  ref: { executionNodeId: string; sessionId: string },
  principal: Principal,
): Promise<LiveAttention> {
  const page = (await nativeSessionRoute(
    Methods.NATIVE_SESSION_READ,
    { ...ref, limit: 1 },
    principal,
  )) as NativeSessionReadResult;
  // A request already answered, with its outcome unknown, must not be answered twice.
  const [pending] = page.pendingRequests
    .filter((event) => event.request && !event.responseState)
    .sort((a, b) => a.at.localeCompare(b.at));
  if (!pending?.request) return {};
  const { approvals, questions } = page.session.capabilities;
  return {
    attention: {
      reason: 'pending-request',
      since: pending.at,
      action: {
        kind: 'native-request',
        executionNodeId: ref.executionNodeId,
        sessionId: ref.sessionId,
        generation: pending.generation,
        requestId: pending.request.id,
      },
    },
    detail: { kind: 'native-request', event: pending, capabilities: { approvals, questions } },
  };
}

async function answerRunDecision(
  run: Run | undefined,
  actionId: string | undefined,
  ports: AttentionPorts,
): Promise<void> {
  const decision = run?.decisions.find(decisionNeedsOperator);
  if (!run || !decision || !actionId)
    throw new GatewayMethodError('ATTENTION_CHANGED', 'This decision is no longer waiting');
  if (!answerableHere(decision))
    throw new GatewayMethodError(
      'REVIEW_REQUIRED',
      'This gate has material to review; answer it on the run page',
    );
  if (!decision.actions.some((action) => action.id === actionId))
    throw new GatewayMethodError('INVALID_PARAMS', `This decision offers no action ${actionId}`);
  await ports.resolveDecision({ runId: run.id, decisionId: decision.id, actionId });
}

async function answerQuarantine(
  action: QuarantineAction,
  snapshot: RuntimeCapabilityStoreSnapshot,
  ports: AttentionPorts,
): Promise<WorkbenchAttentionResolveResult> {
  const handoff = latestHandoff(snapshot, action.claimId);
  const window = windowById(snapshot, handoff?.toWindowId ?? handoff?.fromWindowId ?? '');
  if (!window)
    throw new GatewayMethodError('ATTENTION_CHANGED', `${action.claimId} is no longer quarantined`);
  const { outcome, reason } = await ports.retryClean(
    { slotId: window.slotId, physicalId: action.claimId },
    { handoffId: action.handoffId, epoch: action.epoch },
  );
  return outcome === 'clean'
    ? { resolved: true }
    : { resolved: false, reason: reason ?? 'the device is still quarantined' };
}

/**
 * Answers one action. `current` was read for this call: an answer to any other generation,
 * request, gate or epoch, or from a caller who may no longer act, is refused before it is sent.
 */
export async function answerAttention(
  params: WorkbenchAttentionResolveParams,
  current: {
    action?: WorkbenchAttentionAction;
    run?: Run;
    snapshot: RuntimeCapabilityStoreSnapshot;
  },
  ports: AttentionPorts,
): Promise<WorkbenchAttentionResolveResult> {
  const { action } = params;
  if (!sameWorkbenchAttentionAction(action, current.action))
    throw new GatewayMethodError(
      'ATTENTION_CHANGED',
      'What was waiting has changed since it was shown. Read it again before answering.',
    );
  if (action.kind === 'quarantine') return answerQuarantine(action, current.snapshot, ports);
  if (action.kind === 'native-request') await answerNativeRequest(action, params, ports);
  else await answerRunDecision(current.run, params.actionId, ports);
  return { resolved: true };
}

async function answerNativeRequest(
  action: NativeRequestAction,
  params: WorkbenchAttentionResolveParams,
  ports: AttentionPorts,
): Promise<void> {
  // The host compares the request's generation with its live one in the same step it answers.
  await ports.respond({
    executionNodeId: action.executionNodeId,
    sessionId: action.sessionId,
    requestId: action.requestId,
    ...(params.decision ? { decision: params.decision } : { answers: params.answers }),
  });
}
