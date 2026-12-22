import type { NativeEventInput } from './types.js';

/** Journals a grant the host made for standalone bypass or an autonomous managed worker. */
export function bypassApprovalEvent(
  nativeId: string,
  request: NonNullable<NativeEventInput['request']>,
  data: Record<string, unknown>,
  policy?: 'worker-launch',
): NativeEventInput {
  return {
    type: 'approval.resolved',
    nativeId,
    request,
    data: {
      ...data,
      decision: 'approve',
      automatic: true,
      ...(policy ? { policy } : { approvalMode: 'bypass' }),
    },
  };
}

/**
 * Why Claude Code asked, as evidence on the request's events. Claude Code can ask even under
 * bypass, for example `safetyCheck` when a shell script runs `rm` it could not check.
 */
export function claudeDecisionReason(request: Record<string, unknown>) {
  return {
    ...(typeof request.decision_reason === 'string'
      ? { decisionReason: request.decision_reason }
      : {}),
    ...(typeof request.decision_reason_type === 'string'
      ? { decisionReasonType: request.decision_reason_type }
      : {}),
  };
}

/** Claude's reply to a `can_use_tool` approval request. */
export function claudeApprovalReply(requestId: string, approve: boolean, input: unknown) {
  return {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: approve
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: 'User declined tool execution.' },
    },
  };
}

/** Codex's result for a command, file-change or permissions approval request. */
export function codexApprovalResult(
  method: string,
  approve: boolean,
  params: Record<string, unknown>,
) {
  return method === 'item/permissions/requestApproval'
    ? { permissions: approve ? params.permissions : {}, scope: 'turn' }
    : { decision: approve ? 'accept' : 'decline' };
}
