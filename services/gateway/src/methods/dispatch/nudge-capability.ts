// Whether the worker already in a slot can take a nudge from the requesting run.
import {
  type FlowType,
  nativeWorkerBindingIsHeld,
  primaryRoleForFlow,
  type SlotStatus,
  type WorkerTransport,
} from '@farmslot/protocol';

import { runnerSupportsNativeTaskReuse, runnerSupportsTmuxNudges } from '../../runners/registry.js';

/** A nudge cannot cross transports; an omitted `transport` (no run exists yet) checks the worker alone. */
export function canNudgeSlotWorker(slot: SlotStatus, transport?: WorkerTransport): boolean {
  const primaryRole = slot.currentFlowType
    ? primaryRoleForFlow(slot.currentFlowType as FlowType)
    : null;
  const nativeWorker = slot.agentContexts?.find(
    (context) => (!primaryRole || context.role === primaryRole) && context.nativeSession,
  );
  if (transport && transport !== (nativeWorker ? 'native' : 'tmux')) return false;
  if (!nativeWorker) return runnerSupportsTmuxNudges(slot.runner);
  return Boolean(
    nativeWorkerBindingIsHeld(nativeWorker.nativeSession) &&
    nativeWorker.nativeSession?.generation &&
    !nativeWorker.nativeSession.recovery &&
    runnerSupportsNativeTaskReuse(nativeWorker.runner ?? slot.runner),
  );
}
