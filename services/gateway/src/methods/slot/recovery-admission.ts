import {
  isTerminalRunStatus,
  slotRecoveryEligibility,
  type SlotRecoveryRefusal,
  type SlotStatus,
  type SlotWorkspace,
} from '@farmslot/protocol';

import { execOnSlot, loadSlotVars, readSlotRow, updateSlotStatusIf } from '../../core/index.js';
import { shellQuote, tmuxSessionCandidates, tmuxShellSnippet } from '../../core/tmux.js';
import { splitTmuxFields, tmuxFieldFormat } from '../../core/tmux-fields.js';
import { loadFleetStatus, loadPoolConfigs } from '../../fleet/state.js';
import { probeRunnerDescendantPids } from '../../runners/session-process.js';
import { getRunWithArchived } from '../../runs/store.js';

type SlotLiveAgent = 'present' | 'absent' | 'unknown';

/**
 * Whether a runner process runs under any pane of the slot's tmux session. A slot with no such
 * session has no agent; a failed read is `unknown`, never `absent`.
 */
async function probeSlotLiveAgent(slotId: string): Promise<SlotLiveAgent> {
  const vars = await loadSlotVars(slotId);
  const { candidates } = tmuxSessionCandidates(slotId, vars, await loadPoolConfigs());
  const listing = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `list-panes -a -F '${tmuxFieldFormat('#{session_name}', '#{pane_pid}')}' 2>/dev/null`,
    ),
    { cwd: '/', noRetry: true },
  );
  // tmux exits 1 with no server; a healthy node whose last session closed answers that way.
  if (listing.exitCode === 1)
    return (await slotSessionsGone(vars, candidates)) ? 'absent' : 'unknown';
  if (listing.exitCode !== 0) return 'unknown';
  const panes = listing.stdout
    .split('\n')
    .map((line) => splitTmuxFields(line.trim(), 2))
    .filter(([session, pid]) => session && pid && candidates.includes(session))
    .map(([, panePid]) => ({ panePid: panePid!, runnerId: null }));
  if (!panes.length) return 'absent';
  const states = await probeRunnerDescendantPids(vars, panes, { cwd: '/' }, { exec: execOnSlot });
  if (states.includes('present')) return 'present';
  return states.every((state) => state === 'absent') ? 'absent' : 'unknown';
}

/** tmux's own answer that the server or session is gone. A socket it cannot open for another
 * reason (permission, a wrong owner) also exits 1 and proves nothing. */
const TMUX_GONE =
  /no server running|can't find session|error connecting to .*\(No such file or directory\)/;

/** Every candidate session is confirmed missing by tmux itself, not merely unreadable. */
async function slotSessionsGone(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  candidates: readonly string[],
): Promise<boolean> {
  for (const session of candidates) {
    const probe = await execOnSlot(
      vars,
      tmuxShellSnippet(`has-session -t ${shellQuote(`=${session}`)}`),
      { cwd: '/', noRetry: true },
    );
    if (probe.exitCode !== 1 || !TMUX_GONE.test(probe.stderr)) return false;
  }
  return true;
}

/**
 * A row's `agent: working` is only an observation. When no live run owns the slot, read the
 * runner process again: a finished run's leftover `working` is cleared, a live process stays.
 */
async function settleSlotAgent(slotId: string): Promise<SlotLiveAgent | null> {
  const row = await readSlotRow(slotId);
  if (row?.agent !== 'working' || row.cleanup_run_id || row.handoff_run_id) return null;
  const owner = typeof row.current_run_id === 'string' ? row.current_run_id : null;
  const run = owner ? await getRunWithArchived(owner) : undefined;
  if (owner && (!run || !isTerminalRunStatus(run.status))) return null;
  const live = await probeSlotLiveAgent(slotId);
  if (live !== 'absent') return live;
  const cleared = await updateSlotStatusIf(
    slotId,
    (current) =>
      current.agent === 'working' &&
      current.slot_epoch === row.slot_epoch &&
      (current.current_run_id ?? null) === owner &&
      !current.cleanup_run_id &&
      !current.handoff_run_id,
    { agent: 'idle' },
  );
  if (cleared)
    console.log(`[slot] ${slotId}: no live agent process; cleared a finished run's working state`);
  return live;
}

/**
 * The one next step when a live agent process keeps a slot from recovering. `--recover` only
 * resumes a pending journal; without one the plain refresh is the retry.
 */
function liveAgentRefusal(slotId: string, live: SlotLiveAgent, journal: boolean): string {
  const retry = `\`farmslot slot refresh ${slotId}${journal ? ' --recover' : ''}\``;
  return live === 'present'
    ? `An agent process still runs in slot ${slotId}'s tmux session; stop it, then run ${retry}`
    : `Slot ${slotId}'s agent process could not be read; once its node answers, run ${retry}`;
}

/**
 * The fleet row recovery acts on, and why it may not, for every recovery entry (refresh, idle
 * return). Its agent state comes from the live process first, so a finished run cannot keep it.
 * A live or unreadable process refuses even where eligibility exempts a terminal owner's journal.
 */
export async function slotRecoveryAdmission(
  slotId: string,
  workspace: SlotWorkspace,
): Promise<{
  status: SlotStatus | undefined;
  refusal?: { reason: SlotRecoveryRefusal; detail: string };
}> {
  const live = await settleSlotAgent(slotId);
  const status = (await loadFleetStatus(true)).slots.find((slot) => slot.slot === slotId);
  if (live === 'present' || live === 'unknown')
    return {
      status,
      refusal: {
        reason: live === 'present' ? 'protected' : 'unknown',
        detail: liveAgentRefusal(slotId, live, !!workspace.recovery),
      },
    };
  const eligibility = slotRecoveryEligibility(
    status ? { ...status, workspace, workspaceError: undefined } : undefined,
  );
  if (eligibility.allowed) return { status };
  return {
    status,
    refusal: {
      reason: eligibility.reason ?? 'protected',
      detail: eligibility.detail ?? 'Slot is protected',
    },
  };
}
