import { isLeadDrivenRun, type Run } from '@farmslot/protocol';

/** Only a lead-driven run finishes without the project's proof artifacts. */
export function leadDrivenTerminalOptions(
  run: Pick<Run, 'engineState' | 'devInteractiveProfile'>,
): { devInteractiveProfile?: string } {
  return isLeadDrivenRun(run) && run.devInteractiveProfile
    ? { devInteractiveProfile: run.devInteractiveProfile }
    : {};
}
