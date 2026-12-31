import { isLeadDrivenRun, type Run } from '@farmslot/protocol';

/** A task file cannot grant itself what only a lead's run may skip. */
export function assertLeadSettledContract<T extends { leadSettles?: boolean }>(
  run: Pick<Run, 'engineState'>,
  contract: T | undefined,
): T | undefined {
  if (contract?.leadSettles && !isLeadDrivenRun(run))
    throw new Error('Only a lead-driven run may use a terminal contract with `leadSettles`');
  return contract;
}

/** Only a lead-driven run finishes without the project's proof artifacts. */
export function leadDrivenTerminalOptions(
  run: Pick<Run, 'engineState' | 'devInteractiveProfile'>,
): { devInteractiveProfile?: string } {
  return isLeadDrivenRun(run) && run.devInteractiveProfile
    ? { devInteractiveProfile: run.devInteractiveProfile }
    : {};
}
