// What a launch would find on the hosts: native builds and free slots.
import { type EvalCaseCoverage, isColdReadySlot, type SlotStatus } from '@farmslot/protocol';

export interface EvalCoverageView {
  status: EvalCaseCoverage['status'] | 'unknown' | 'unpinned' | 'checking';
  label: string;
  detail: string;
}

export function evalCoverageView(result: EvalCaseCoverage): EvalCoverageView {
  const covered = result.hosts.filter((host) => host.status === 'covered');
  const { status } = result;
  return {
    status,
    label:
      status === 'covered'
        ? `Build ready on ${[...new Set(covered.map((host) => host.machine))].join(', ')}`
        : status === 'missing-native-build'
          ? 'Native build missing'
          : 'Build not verified',
    detail: result.hosts
      .map((host) => [host.machine, host.platform, host.detail ?? host.status].filter(Boolean))
      .map((parts) => parts.join(' · '))
      .join('\n'),
  };
}

/** Slots of a project that can take a trial now, and all it has. */
export function evalSlotReadiness(slots: readonly SlotStatus[], project: string) {
  const own = slots.filter((slot) => slot.project === project);
  const free = own.filter((slot) => slot.dispatchable || isColdReadySlot(slot)).length;
  return { free, total: own.length };
}
