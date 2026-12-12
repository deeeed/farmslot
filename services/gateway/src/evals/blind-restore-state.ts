// Restore markers, command closeout and the slot repo verdict.
import { quote } from 'shell-quote';

import { NodeLinkFailure } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';

/** Read the slot's swap marker even when neither Git directory is in the checkout. */
export async function readBlindTrialMarker(
  vars: SlotVars,
  source: 'any' | 'swap' = 'any',
): Promise<string | null> {
  const swap = `
    marker() { [ -f "$1" ] && [ ! -L "$1" ] && cat "$1" || exit 2; exit 0; }
    r=$(cd ${quote([vars.remoteRepo])} && pwd -P) || exit 2
    meta="\${r%/*}/.farmslot-blind-evals"
    slot="$meta/"${quote([vars.slotId])}
    for dir in "$meta" "$slot"; do
      if [ -e "$dir" ] || [ -L "$dir" ]; then
        [ -d "$dir" ] && [ -x "$dir" ] || exit 2
      fi
    done
    f="$slot/restore-marker"
    { [ -e "$f" ] || [ -L "$f" ]; } && marker "$f"
  `;
  const git = `
    [ -e "$r/.git" ] || [ -L "$r/.git" ] || exit 1
    git -C "$r" config --local --get-all farmslot.blindRun
    s=$?
    [ "$s" -ne 1 ] && exit "$s"
    d=$(git -C "$r" rev-parse --absolute-git-dir) || exit 2
    f="$d/farmslot-blind-restore"
    { [ -e "$f" ] || [ -L "$f" ]; } && marker "$f"
  `;
  const { readSlotCommand } = await import('../host-services/read-command.js');
  const result = await readSlotCommand(vars, `${swap}\n${source === 'any' ? git : ''}\nexit 1`, {
    cwd: '/',
    timeout: 30_000,
    noRetry: true,
  });
  if (result.exitCode === 1 && !result.stdout && !result.stderr) return null;
  const runId = result.stdout.replace(/\n$/, '');
  if (result.exitCode !== 0 || !runId || /[\s\p{Cc}]/u.test(runId))
    throw new Error(
      `Cannot read the blind trial Git marker: ${result.stderr.trim() || 'invalid marker or read failure'}`,
    );
  return runId;
}

/** The node admitted the restore command but never confirmed how it ended: Git may still move. */
export class BlindRestoreOutcomeUnknownError extends Error {
  constructor(cause: Error) {
    super(`Blind trial Git restore outcome is unknown: ${cause.message}`, { cause });
    this.name = 'BlindRestoreOutcomeUnknownError';
  }
}

/**
 * Rethrow a restore command's failure, as an unknown outcome when the node admitted it: every
 * transport or NodeLink failure past admission leaves the command's closeout unknown.
 */
export async function rethrowRestoreFailure(error: unknown): Promise<never> {
  // Lazy: the transport graph loads only when a restore command actually failed.
  const { NodeTransportUnavailableError } = await import('../fleet/node-rpc.js');
  if (error instanceof NodeLinkFailure && error.details?.admitted !== false)
    throw new BlindRestoreOutcomeUnknownError(error);
  if (error instanceof NodeTransportUnavailableError && error.admitted !== false)
    throw new BlindRestoreOutcomeUnknownError(error);
  throw error;
}

/** Selection reads the saved repo verdict, which may still name this trial's isolated Git. */
export async function refreshRepoVerdict(vars: SlotVars): Promise<void> {
  const { reprobeSlotRepoBlocker } = await import('../methods/slot/slot-tracking.js');
  const probe = await reprobeSlotRepoBlocker(vars).catch((error: unknown) => ({
    readable: false as const,
    error: (error as Error).message,
  }));
  if (!probe.readable)
    console.warn(
      `[blind-trial] ${vars.slotId}: repo verdict not refreshed after restore: ${probe.error}`,
    );
}
