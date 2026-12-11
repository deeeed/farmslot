import type { NativeEventInput } from './types.js';

/** Journals a grant the host made because the session runs in bypass. */
export function bypassApprovalEvent(
  nativeId: string,
  request: NonNullable<NativeEventInput['request']>,
  data: Record<string, unknown>,
): NativeEventInput {
  return {
    type: 'approval.resolved',
    nativeId,
    request,
    data: { ...data, decision: 'approve', automatic: true, approvalMode: 'bypass' },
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
