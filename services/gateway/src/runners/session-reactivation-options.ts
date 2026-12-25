// What a delivery to a retained worker session needs, and the environment of a process it replaces.
import type { SafetyTier } from '@farmslot/protocol';

import type { loadSlotVars } from '../core/config.js';
import { respawnTmuxWindowWithCommand } from '../core/tmux.js';
import type { BlindTrialWorkerBoundary } from '../evals/blind-git.js';
import { relaunchShellPrefix } from '../evals/trial-recipe-libraries.js';

import { blindLaunchEnvironment } from './launch-command.js';
import type { LaunchAckSignalSnapshot } from './prompt-delivery-evidence.js';
import type {
  RetainedSessionHandoff,
  RunnerPromptMutation,
  RunnerSendRecoveryContext,
} from './registry.js';

type SlotVars = Awaited<ReturnType<typeof loadSlotVars>>;

export interface RunnerSessionReactivationOptions {
  vars: SlotVars;
  runId?: string;
  target: string;
  runnerId: string;
  sessionId?: string | null;
  sessionPath?: string | null;
  model?: string | null;
  prompt: string;
  effort?: string | null;
  safetyTier?: SafetyTier;
  /** 'off' for an autonomous run: a relaunched or resumed model has no question tool. */
  modelQuestions?: 'off';
  /** Optional harness profile id (`pi-stock`, `pi-farmslot-v1`, `pi-farmslot-v1+subagent`). */
  harnessProfileId?: string | null;
  runtimeDir?: string;
  taskDir?: string;
  taskFile?: string;
  replacementReadySignalPath?: string | null;
  replacementReadySignalAttemptId?: string | null;
  replacementReadySignal?: LaunchAckSignalSnapshot | null;
  launchAckSignalPath?: string | null;
  launchAckBaseline?: LaunchAckSignalSnapshot | null;
  acceptExistingLaunchAck?: boolean;
  priorPromptSendAttempted?: boolean;
  onPromptMutationStart?: RunnerPromptMutation;
  onPromptMutationConfirmedUntouched?: RunnerPromptMutation;
  timeoutMs?: number;
  recovery?: RunnerSendRecoveryContext;
  sendLogPrefix?: string;
  forceBusyPoll?: boolean;
  /** A capsule trial's worker; a process this delivery replaces stays inside its boundary. */
  blindTrialBoundary?: BlindTrialWorkerBoundary;
  /** Override the runner's retained handoff for this delivery (extra-review follow-up). */
  handoff?: RetainedSessionHandoff;
}

/** Replaces the retained worker's process; in a capsule trial the new one gets its environment. */
export async function respawnRetained(
  options: RunnerSessionReactivationOptions,
  window: string,
  command: string,
  beforeRespawn: RunnerPromptMutation | undefined,
) {
  const launch = `${await relaunchShellPrefix(options.vars, options.runId)}${command}`;
  return respawnTmuxWindowWithCommand(options.vars, window, launch, {
    preserveWindowAfterExit: true,
    blindEnvironment: options.blindTrialBoundary
      ? blindLaunchEnvironment(options.vars, options.runnerId, options.model)
      : undefined,
    beforeRespawn,
  });
}
