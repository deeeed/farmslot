import {
  type DispatchPreviewParams,
  type DispatchPreviewResult,
  isPressureAdmissionRejected,
  type PressureAdmissionDecision,
  type SlotStatus,
} from '@farmslot/protocol';

import { currentSessionOriginator } from '../../security/work-originator.js';

import { capturePressureAdmissionDecisions } from './pressure-admission.js';

/** Authenticated origin for a direct RPC override; 'system' only for trusted
 * in-process callers that never enter through an ingress. */
function sessionPrincipalId(): string {
  const originator = currentSessionOriginator();
  return originator.kind === 'principal' ? originator.principalId : 'system';
}

export function previewPressure(
  params: DispatchPreviewParams,
  slots: SlotStatus[],
  projectSlots: SlotStatus[],
  overridePrincipalId?: string,
) {
  // One deduplicated pressure capture for every machine this preview can
  // touch; the same captured evidence drives auto-selection exclusion and the
  // explicit-slot decision. Override principal: run-engine passes the audit
  // recorded at run.create; direct RPC callers resolve the session originator.
  const explicitSlotMachine = params.slotId
    ? slots.find((s) => s.slot === params.slotId)?.machine
    : undefined;
  return capturePressureAdmissionDecisions(
    [
      ...new Set([
        ...projectSlots.map((s) => s.machine),
        ...(explicitSlotMachine ? [explicitSlotMachine] : []),
      ]),
    ],
    {
      ...(params.pressureOverride
        ? {
            // Wire params never carry the audit principal. Extra JSON fields
            // must not be able to spoof it. Only the internal run-engine path
            // may supply a persisted audit principal.
            override: {
              machine: params.pressureOverride.machine,
              pressureGeneration: params.pressureOverride.pressureGeneration,
              reason: params.pressureOverride.reason,
            },
            principalId: overridePrincipalId ?? sessionPrincipalId(),
          }
        : {}),
    },
  );
}

export function previewWithPressure(
  pressureDecisions?: ReadonlyMap<string, PressureAdmissionDecision>,
  overrideMachine?: string,
) {
  return (result: DispatchPreviewResult, machine: string): DispatchPreviewResult => {
    let decision = pressureDecisions?.get(machine);
    // An override naming a DIFFERENT machine than the selected one is a
    // misdirected operator intent: reject at the boundary regardless of the
    // selected machine's own state (green included). Only the disabled kill
    // switch, the deliberate global bypass, ignores it.
    if (
      decision &&
      overrideMachine &&
      overrideMachine !== machine &&
      !(decision.outcome === 'admitted' && decision.state === 'disabled')
    ) {
      decision = {
        outcome: 'rejected',
        machine,
        state: isPressureAdmissionRejected(decision) ? decision.state : 'stale',
        code: 'PRESSURE_OVERRIDE_MISMATCH',
        reason: `Override is bound to machine ${overrideMachine} but the dispatch selected ${machine}; drop the override or submit one for this machine.`,
        causes: isPressureAdmissionRejected(decision) ? decision.causes : [],
        evidence: decision.evidence,
        overridable: isPressureAdmissionRejected(decision) ? decision.overridable : false,
      };
    }
    return decision ? { ...result, pressureAdmission: decision } : result;
  };
}
