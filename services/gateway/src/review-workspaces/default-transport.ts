// The transport a workspace review runs on when neither its caller nor its workflow policy names one.
import {
  type PRDefaultTransport,
  type PRExecutionChoice,
  prExecutionChoices,
  type PRExecutionProfile,
  type SessionTransport,
  type WorkerTransport,
} from '@farmslot/protocol';

import { readSessionTransportSettings } from '../methods/session-transport-settings.js';
import { runnerSupportsNativeTaskReuse } from '../runners/registry.js';

import { bindPRExecutionProfilesToPool } from './pool-policy.js';

/** The operator default, or tmux for a runner that cannot reuse a native review task. */
export function reviewTransportFor(runner: string, configured: SessionTransport): WorkerTransport {
  return configured === 'native' && !runnerSupportsNativeTaskReuse(runner) ? 'tmux' : configured;
}

/** Reads `config.sessionTransport` once for every choice of one admission pass. */
export async function readReviewDefaultTransport(): Promise<PRDefaultTransport> {
  const { defaultTransport } = await readSessionTransportSettings();
  return (runner) => reviewTransportFor(runner, defaultTransport);
}

/** A queued workflow policy's choices, bound to the pool registry with omitted transports filled. */
export async function boundReviewExecutionChoices(
  profile: PRExecutionProfile,
): Promise<PRExecutionChoice[]> {
  const [[bound], defaultTransport] = await Promise.all([
    bindPRExecutionProfilesToPool([profile]),
    readReviewDefaultTransport(),
  ]);
  return prExecutionChoices(bound, defaultTransport);
}
