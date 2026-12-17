// The transport a workspace review runs on when neither its caller nor its workflow policy names one.
import {
  executionNeedsDefaultReviewTransport,
  type PRDefaultTransport,
  type PRExecutionChoice,
  prExecutionChoices,
  type PRExecutionProfile,
  type SessionTransport,
  type WorkerTransport,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { readSessionTransportSettings } from '../methods/session-transport-settings.js';
import { runnerTerminalReviewRefusal } from '../runners/native/review-workspace.js';
import {
  runnerRequiresNativeTransport,
  runnerSupportsNativeTaskReuse,
} from '../runners/registry.js';

import { bindPRExecutionProfilesToPool } from './pool-policy.js';

/**
 * The operator default when the runner can review on it: tmux for a runner without native task
 * reuse, Farmslot Chat for one that refuses terminal review or runs only natively.
 */
export function reviewTransportFor(runner: string, configured: SessionTransport): WorkerTransport {
  const nativeReuse = runnerSupportsNativeTaskReuse(runner);
  if (configured === 'native') return nativeReuse ? 'native' : 'tmux';
  const terminalRefused =
    Boolean(runnerTerminalReviewRefusal(runner)) || runnerRequiresNativeTransport(runner);
  return terminalRefused && nativeReuse ? 'native' : 'tmux';
}

async function readConfiguredTransport(): Promise<SessionTransport> {
  try {
    return (await readSessionTransportSettings()).defaultTransport;
  } catch (error) {
    // A hand-edited, unparseable settings file holds only the reviews that need it, as a
    // configuration refusal, instead of aborting a whole dispatch pass.
    if (!(error instanceof SyntaxError)) throw error;
    throw new GatewayMethodError(
      'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
      'session-transport.json is not valid JSON; save the session transport setting again',
      { details: { cause: error.message } },
    );
  }
}

export type ReviewDefaultTransportReader = (
  profiles: readonly PRExecutionProfile[],
) => Promise<PRDefaultTransport | undefined>;

/**
 * Reads `config.sessionTransport` at most once for the reader's lifetime, and only for profiles
 * that need it: slot policies and declared transports never touch the settings file.
 */
export function reviewDefaultTransportReader(): ReviewDefaultTransportReader {
  let configured: Promise<SessionTransport> | undefined;
  return async (profiles) => {
    if (!executionNeedsDefaultReviewTransport(profiles)) return undefined;
    configured ??= readConfiguredTransport();
    const transport = await configured;
    return (runner) => reviewTransportFor(runner, transport);
  };
}

/** One admission pass: reads the setting only when a workspace profile omits its transport. */
export function readReviewDefaultTransport(
  profiles: readonly PRExecutionProfile[],
): Promise<PRDefaultTransport | undefined> {
  return reviewDefaultTransportReader()(profiles);
}

/** A queued workflow policy's choices, bound to the pool registry with omitted transports filled. */
export async function boundReviewExecutionChoices(
  profile: PRExecutionProfile,
  readDefault: ReviewDefaultTransportReader = reviewDefaultTransportReader(),
): Promise<PRExecutionChoice[]> {
  const [[bound], defaultTransport] = await Promise.all([
    bindPRExecutionProfilesToPool([profile]),
    readDefault([profile]),
  ]);
  return prExecutionChoices(bound, defaultTransport);
}
