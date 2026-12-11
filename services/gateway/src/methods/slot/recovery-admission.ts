import {
  isTerminalRunStatus,
  slotRecoveryEligibility,
  type SlotRecoveryRefusal,
  type SlotStatus,
  type SlotWorkspace,
} from '@farmslot/protocol';

import { execOnSlot, loadSlotVars, readSlotRow, updateSlotStatusIf } from '../../core/index.js';
import { tmuxSessionCandidates, tmuxShellSnippet } from '../../core/tmux.js';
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

/** The one next step when a live agent process keeps a slot from recovering. */
function liveAgentRefusal(slotId: string, live: SlotLiveAgent): string {
  return live === 'present'
    ? `An agent process still runs in slot ${slotId}'s tmux session; stop it, then run \`farmslot slot refresh ${slotId} --recover\``
    : `Slot ${slotId}'s agent process could not be read; once its node answers, run \`farmslot slot refresh ${slotId} --recover\``;
}

/**
 * The fleet row recovery acts on, and why it may not, for every recovery entry (refresh, idle
 * return). Its agent state comes from the live process first, so a finished run cannot keep it.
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
  const eligibility = slotRecoveryEligibility(
    status ? { ...status, workspace, workspaceError: undefined } : undefined,
  );
  if (eligibility.allowed) return { status };
  const detail =
    live && live !== 'absent' && status?.agent === 'working'
      ? liveAgentRefusal(slotId, live)
      : (eligibility.detail ?? 'Slot is protected');
  return { status, refusal: { reason: eligibility.reason ?? 'protected', detail } };
}
