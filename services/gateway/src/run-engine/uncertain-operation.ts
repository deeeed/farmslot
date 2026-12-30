import type { NativeWorkerOperationUncertainError } from '../runners/native/worker-error.js';

/**
 * Structured marker for recovery: replay must not have to read the runner layer's failure prose
 * to know the prompt may be executing.
 */
export function uncertainOperationOutputs(
  native: NativeWorkerOperationUncertainError | undefined,
): Record<string, unknown> {
  return {
    ...(native ? { nativeWorkerOperationUncertain: native.operation } : {}),
    ...(native?.contextId ? { nativeWorkerOperationUncertainContextId: native.contextId } : {}),
    ...(native?.leaseId ? { nativeWorkerOperationUncertainLeaseId: native.leaseId } : {}),
    ...(!native || native.operation === 'delivery' ? { promptDeliveryUncertain: true } : {}),
  };
}
