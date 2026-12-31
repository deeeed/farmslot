// ADR-088: what a lead-driven run adds to its worker's launch, and how long each launch part took.
import {
  isLeadDrivenRun,
  type NativeDispatchTimings,
  primaryRoleForFlow,
  type Run,
} from '@farmslot/protocol';

/** Every prepare of the same launch must pass this, or its digest no longer matches. */
export const leadDrivenNativeRole = (
  run: Pick<Run, 'id' | 'flowType' | 'engineState'>,
  role: string,
): { leadDrivenRunId?: string } =>
  isLeadDrivenRun(run) && role === primaryRoleForFlow(run.flowType)
    ? { leadDrivenRunId: run.id }
    : {};

/** Splits a dispatch into named, consecutive parts. */
export function dispatchStopwatch(now: () => number = Date.now) {
  const timings: NativeDispatchTimings = {};
  let last = now();
  return {
    timings,
    mark(part: keyof NativeDispatchTimings): void {
      const at = now();
      timings[part] = (timings[part] ?? 0) + at - last;
      last = at;
    },
  };
}
