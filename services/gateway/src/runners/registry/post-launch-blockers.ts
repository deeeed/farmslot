import type { loadSlotVars } from '../../core/config.js';
import { shellQuote } from '../../core/tmux.js';
import { runRunnerSlotCommand } from '../../host-services/runner-slot-ops.js';
import type { LaunchAckSignalSnapshot } from '../prompt-delivery-evidence.js';
import { buildRunnerObservabilityInstallCommand } from '../runner-observability.js';

import { execRunnerKeys } from './input-transport.js';
import {
  runnerLaunchBlockerAutoActionKey,
  writeRunnerLaunchBlockerSnapshot,
} from './launch-blockers.js';
import type { RunnerLaunchBlocker } from './types.js';

export interface PostLaunchPromptOptions {
  readyTimeoutMs?: number;
  stabilityPolls?: number;
  pollIntervalMs?: number;
  verifyWaitMs?: number;
  maxAttempts?: number;
  blockerSnapshotPath?: string;
  signalPath?: string;
  launchAckSignalPath?: string;
  launchAckBaseline?: LaunchAckSignalSnapshot | null;
  promptAcceptanceBaselineMs?: number | null;
  requirePromptDigest?: boolean;
  acceptExistingLaunchAck?: boolean;
  softAcceptOnHandoffAck?: boolean;
  handoffAckSinceMs?: number;
  /** Bound provider subscription label for typed usage-limit errors. */
  providerAccountLabel?: string | null;
  /** Project runtime dir used to rebuild Codex's isolated trusted hook config. */
  runtimeDir?: string;
}

export interface PostLaunchContext {
  runner: string;
  readyTimeoutMs: number;
  stabilityPolls: number;
  pollIntervalMs: number;
  verifyWaitMs: number;
  maxAttempts: number;
  softAcceptOnHandoffAck: boolean;
  handoffAckSinceMs: number;
  promptAcceptanceBaselineMs: number | null;
  requirePromptDigest: boolean;
  launchAckBaseline: LaunchAckSignalSnapshot | null;
  structuredTaskAccepted?: () => Promise<boolean>;
  opts: PostLaunchPromptOptions;
}

export interface BlockerAttemptCounts {
  workspaceTrust: number;
  grokProject: number;
  codexHooksReview: number;
  codexUpdatePrompt: number;
}

const MAX_BLOCKER_AUTO_ATTEMPTS = 2;

export function formatBlockerSnapshot(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runner: string,
  target: string,
  kind: string,
  summary: string,
  pane: string,
): string {
  return [
    `runner=${runner}`,
    `target=${target}`,
    `repo=${vars.remoteRepo}`,
    `kind=${kind}`,
    `summary=${summary}`,
    `capturedAt=${new Date().toISOString()}`,
    '',
    pane,
  ].join('\n');
}

export async function writeOptionalFailureSnapshot(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  snapshotPath: string | undefined,
  runner: string,
  target: string,
  kind: string,
  summary: string,
  pane: string,
): Promise<string> {
  if (!snapshotPath) return '';
  try {
    await writeRunnerLaunchBlockerSnapshot(
      vars,
      snapshotPath,
      formatBlockerSnapshot(vars, runner, target, kind, summary, pane),
    );
    return ` Snapshot: ${snapshotPath}.`;
  } catch (err) {
    return ` Snapshot write failed: ${(err as Error).message}`;
  }
}

async function sendBlockerKeyOrThrow(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  keySeq: string,
  errorPrefix: string,
): Promise<void> {
  const res = await execRunnerKeys(vars, target, runner, keySeq);
  if (res.exitCode !== 0) {
    throw new Error(`${errorPrefix}: ${res.stderr || res.stdout || `exit ${res.exitCode}`}`);
  }
}

async function resolveCodexHooksReviewBlocker(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  autoActionKey: string,
  logPrefix: string,
  opts: PostLaunchPromptOptions,
  attempts: BlockerAttemptCounts,
): Promise<string> {
  const refreshResult = await runRunnerSlotCommand(
    vars,
    buildRunnerObservabilityInstallCommand(vars, runner, vars.remoteRepo, opts.runtimeDir, {
      accountLabel: opts.providerAccountLabel,
    }),
  );
  if (refreshResult.exitCode !== 0) {
    throw new Error(
      `Failed to refresh trusted Codex hooks for ${target}: ${refreshResult.stderr || refreshResult.stdout || `exit ${refreshResult.exitCode}`}`,
    );
  }
  await sendBlockerKeyOrThrow(
    vars,
    target,
    runner,
    `${shellQuote(autoActionKey)} ${shellQuote('Enter')}`,
    `Failed to trust refreshed Codex repository hooks in ${target}`,
  );
  attempts.codexHooksReview += 1;
  console.log(
    `[${logPrefix}] refreshed and trusted Codex repository hooks for ${target} (${vars.remoteRepo})`,
  );
  return 'auto-resolving hooks-review';
}

export async function tryAutoResolveLaunchBlocker(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  pane: string,
  blocker: RunnerLaunchBlocker | null,
  logPrefix: string,
  opts: PostLaunchPromptOptions,
  attempts: BlockerAttemptCounts,
): Promise<string | null> {
  const autoActionKey = runnerLaunchBlockerAutoActionKey(blocker?.autoAction ?? null, pane);
  if (!blocker || !autoActionKey) return null;
  const keyWithEnter = `${shellQuote(autoActionKey)} ${shellQuote('Enter')}`;

  if (
    (blocker.autoAction === 'cursor-trust-workspace' ||
      blocker.autoAction === 'claude-trust-workspace') &&
    attempts.workspaceTrust < MAX_BLOCKER_AUTO_ATTEMPTS
  ) {
    const keySeq =
      blocker.autoAction === 'claude-trust-workspace' ? keyWithEnter : shellQuote(autoActionKey);
    await sendBlockerKeyOrThrow(
      vars,
      target,
      runner,
      keySeq,
      `Failed to accept ${runner} workspace trust prompt in ${target}`,
    );
    attempts.workspaceTrust += 1;
    console.log(
      `[${logPrefix}] accepted ${runner} workspace trust prompt for ${target} (${vars.remoteRepo})`,
    );
    return 'auto-resolving workspace-trust';
  }

  if (
    blocker.autoAction === 'codex-skip-update' &&
    attempts.codexUpdatePrompt < MAX_BLOCKER_AUTO_ATTEMPTS
  ) {
    await sendBlockerKeyOrThrow(
      vars,
      target,
      runner,
      keyWithEnter,
      `Failed to skip the Codex update prompt in ${target}`,
    );
    attempts.codexUpdatePrompt += 1;
    console.log(`[${logPrefix}] skipped Codex update prompt for ${target}`);
    return 'auto-resolving update-available';
  }

  if (
    blocker.autoAction === 'grok-select-current-project' &&
    attempts.grokProject < MAX_BLOCKER_AUTO_ATTEMPTS
  ) {
    await sendBlockerKeyOrThrow(
      vars,
      target,
      runner,
      shellQuote(autoActionKey),
      `Failed to select current Grok project directory in ${target}`,
    );
    attempts.grokProject += 1;
    console.log(
      `[${logPrefix}] selected current Grok project directory for ${target} (${vars.remoteRepo})`,
    );
    return 'auto-resolving project-directory';
  }

  if (
    blocker.autoAction === 'codex-refresh-hooks-and-trust' &&
    attempts.codexHooksReview < MAX_BLOCKER_AUTO_ATTEMPTS
  ) {
    return resolveCodexHooksReviewBlocker(
      vars,
      target,
      runner,
      autoActionKey,
      logPrefix,
      opts,
      attempts,
    );
  }

  return null;
}

export async function throwFatalLaunchBlocker(
  blocker: RunnerLaunchBlocker,
  ctx: PostLaunchContext,
): Promise<never> {
  if (blocker.kind === 'usage-limit') {
    const { createProviderUsageLimitError } = await import('../usage-limit-error.js');
    const accountLabel = ctx.opts.providerAccountLabel?.trim() || 'ambient';
    throw createProviderUsageLimitError({
      accountLabel,
      provider: ctx.runner === 'codex' ? 'codex' : ctx.runner,
      summary:
        `${blocker.summary} Provider account '${accountLabel}' hit a usage limit. ` +
        `Snapshot: ${ctx.opts.blockerSnapshotPath ?? 'not configured'}.`,
    });
  }
  throw new Error(
    `${blocker.summary} Snapshot: ${ctx.opts.blockerSnapshotPath ?? 'not configured'}. ` +
      `Prompt delivery aborted before the ${ctx.readyTimeoutMs / 1000}s readiness timeout.`,
  );
}
