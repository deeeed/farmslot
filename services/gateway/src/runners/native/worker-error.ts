import { isNativeHostVersionSkewError } from '@farmslot/agent-runtime/native/host-unavailable';

export { isNativeHostVersionSkewError };

export interface NativeWorkerUncertainTarget {
  contextId?: string;
  leaseId?: string;
}

export class NativeWorkerOperationUncertainError extends Error {
  override name = 'NativeWorkerOperationUncertainError';
  readonly contextId?: string;
  readonly leaseId?: string;
  constructor(
    readonly operation: 'launch' | 'delivery' | 'handoff' | 'observation' | 'stop',
    message: string,
    cause: unknown,
    target?: NativeWorkerUncertainTarget,
  ) {
    super(message, { cause });
    if (target?.contextId) this.contextId = target.contextId;
    if (target?.leaseId) this.leaseId = target.leaseId;
  }
}

/** Uses the existing claim-refusal contract so failure cleanup cannot release a foreign slot. */
export class NativeSlotOwnershipError extends Error {
  readonly code = 'SLOT_CLAIM_REFUSED';
}

/** Host-journaled evidence that a stopped reviewer has no user context to resume. */
export class NativeReviewerEmptyThreadError extends Error {
  constructor() {
    super('the stopped reviewer never received input; starting a fresh reviewer');
    this.name = 'NativeReviewerEmptyThreadError';
  }
}
