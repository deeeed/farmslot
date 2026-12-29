import type { EvalTrialStartParams, WorkerTransport } from '@farmslot/protocol';

import {
  assertRunnerTransport,
  isKnownRunner,
  normalizeRunner,
  runnerHasNativeTransport,
} from '../runners/registry.js';

/**
 * The transport a trial runs with: the caller's, else native when the runner it executes supports
 * it. The operator's session-transport default never changes what a trial measures. A trial that
 * names no runner stays in tmux, because its slot picks the runner only at dispatch.
 */
export function trialRunTransport(
  transport: EvalTrialStartParams['transport'],
  runner: string | undefined,
): WorkerTransport {
  const known = isKnownRunner(runner) ? normalizeRunner(runner) : undefined;
  const resolved = transport ?? (known && runnerHasNativeTransport(known) ? 'native' : 'tmux');
  if (known) assertRunnerTransport(known, resolved);
  return resolved;
}
