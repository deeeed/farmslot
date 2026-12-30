// The resume window a native host stop opens for the worker of a run its monitor still holds.
import type { Run } from '@farmslot/protocol';

export function assertHostLossResumable(run: Run | undefined): void {
  const wait = run?.waitingForOperator;
  if (run?.status !== 'monitoring' || wait?.cause !== 'native-host-stopped')
    throw new Error('Native worker recovery requires a run waiting after its native host stopped');
  if (wait.resumeBy && !(Date.now() < Date.parse(wait.resumeBy)))
    throw new Error(`The native worker could be resumed only until ${wait.resumeBy}`);
}
