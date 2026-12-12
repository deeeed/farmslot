import {
  isTerminalRunStatus,
  type Run,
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
import { contextPaneId } from '../../runners/session-record.js';
import { getRunWithArchived } from '../../runs/store.js';

import { adoptableCleanupOwner } from './workspace-owners.js';

type SlotLiveAgent = 'present' | 'absent' | 'unknown';
/** What the node said when it could not be read, for the operator. */
type SlotLiveProbe = { live: SlotLiveAgent; cause?: string };

/**
 * Whether a runner process runs under any pane of the slot's tmux session, or under a recorded
 * worker pane that a session rename moved elsewhere. A slot with no such pane has no agent; a
 * failed read is `unknown`, never `absent`.
 */
export async function probeSlotLiveAgent(
  slotId: string,
  recordedPanes: readonly string[] = [],
): Promise<SlotLiveProbe> {
  const vars = await loadSlotVars(slotId);
  const { candidates } = tmuxSessionCandidates(slotId, vars, await loadPoolConfigs());
  const listing = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `list-panes -a -F '${tmuxFieldFormat('#{session_name}', '#{pane_id}', '#{pane_pid}')}' 2>/dev/null`,
    ),
    { cwd: '/', noRetry: true },
  );
  // tmux exits 1 with no server; a healthy node whose last session closed answers that way.
  if (listing.exitCode === 1) return slotSessionsGone(vars, candidates);
  if (listing.exitCode !== 0) return { live: 'unknown' };
  const panes = listing.stdout
    .split('\n')
    .map((line) => splitTmuxFields(line.trim(), 3))
    .filter(
      ([session, paneId, pid]) =>
        session && pid && (candidates.includes(session) || recordedPanes.includes(paneId!)),
    )
    .map(([, , panePid]) => ({ panePid: panePid!, runnerId: null }));
  if (!panes.length) return { live: 'absent' };
  const states = await probeRunnerDescendantPids(vars, panes, { cwd: '/' }, { exec: execOnSlot });
  if (states.includes('present')) return { live: 'present' };
  return { live: states.every((state) => state === 'absent') ? 'absent' : 'unknown' };
}

/** A running server's answer that the session is missing. */
const TMUX_NO_SESSION = /^can't find session/m;
/** The socket is missing. A server can outlive its socket, so this alone proves nothing. */
const TMUX_NO_SOCKET =
  /^(no server running on |error connecting to .*\(No such file or directory\)$)/m;

/** A tmux client or server command line, by bare name or path. */
const TMUX_PROCESS = '^([^ ]*/)?tmux(:| |$)';

const firstLine = (text: string) => text.trim().split('\n')[0]!.slice(0, 160);

/**
 * Every candidate session is confirmed missing: a running server says so, or the socket is gone
 * and no tmux process runs for the node user. Any other answer (a socket permission error) is
 * `unknown`, with tmux's own words as the cause.
 */
async function slotSessionsGone(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  candidates: readonly string[],
): Promise<SlotLiveProbe> {
  let socketMissing = false;
  for (const session of candidates) {
    const probe = await execOnSlot(
      vars,
      tmuxShellSnippet(`has-session -t ${shellQuote(`=${session}`)}`),
      { cwd: '/', noRetry: true },
    );
    if (probe.exitCode === 0) return { live: 'unknown' };
    if (probe.exitCode === 1 && TMUX_NO_SESSION.test(probe.stderr)) continue;
    if (probe.exitCode === 1 && TMUX_NO_SOCKET.test(probe.stderr)) socketMissing = true;
    else
      return {
        live: 'unknown',
        cause: `tmux has-session: ${firstLine(probe.stderr) || `exit ${probe.exitCode}`}`,
      };
  }
  if (!socketMissing) return { live: 'absent' };
  // Full command lines: Linux shows a detached server as `tmux: server`, others keep argv.
  const server = await execOnSlot(vars, `pgrep -u "$(id -u)" -f '${TMUX_PROCESS}'`, {
    cwd: '/',
    noRetry: true,
  });
  if (server.exitCode === 1) return { live: 'absent' };
  return {
    live: 'unknown',
    cause:
      server.exitCode === 0
        ? 'the tmux socket is missing but a tmux process still runs'
        : `tmux process check: ${firstLine(server.stderr) || `exit ${server.exitCode}`}`,
  };
}

/** Worker panes a run recorded, so a worker whose session was renamed away is still found. */
function recordedPanes(run: Run | undefined): string[] {
  return (run?.agentContexts ?? []).flatMap((context) => {
    const paneId = context.target && contextPaneId(context.target);
    return paneId ? [paneId] : [];
  });
}

/**
 * A row's `agent: working` is only an observation. When no live run owns the slot, read the
 * runner process again: a finished run's leftover `working` is cleared, a live process stays.
 * An adopted cleanup owner's worker is probed whatever the row says, as teardown can mark the
 * row idle while that worker still runs.
 */
async function settleSlotAgent(slotId: string): Promise<SlotLiveProbe | null> {
  const row = await readSlotRow(slotId);
  if (!row || row.handoff_run_id) return null;
  const adopted = row.cleanup_run_id ? await adoptableCleanupOwner(row) : null;
  if ((row.cleanup_run_id && !adopted) || (row.agent !== 'working' && !adopted)) return null;
  const owner = typeof row.current_run_id === 'string' ? row.current_run_id : null;
  const run = owner ? await getRunWithArchived(owner) : undefined;
  if (owner && (!run || !isTerminalRunStatus(run.status))) return null;
  const adoptedRun = adopted && adopted !== owner ? await getRunWithArchived(adopted) : undefined;
  const probe = await probeSlotLiveAgent(slotId, [
    ...recordedPanes(run),
    ...recordedPanes(adoptedRun),
  ]);
  if (probe.live !== 'absent' || row.agent !== 'working') return probe;
  const cleared = await updateSlotStatusIf(
    slotId,
    (current) =>
      current.agent === 'working' &&
      current.slot_epoch === row.slot_epoch &&
      (current.current_run_id ?? null) === owner &&
      (current.cleanup_run_id ?? null) === (row.cleanup_run_id ?? null) &&
      !current.handoff_run_id,
    { agent: 'idle' },
  );
  if (cleared)
    console.log(`[slot] ${slotId}: no live agent process; cleared a finished run's working state`);
  return probe;
}

/**
 * The one next step when a live agent process keeps a slot from recovering. `--recover` only
 * resumes a pending journal; without one the plain refresh is the retry.
 */
function liveAgentRefusal(slotId: string, probe: SlotLiveProbe, journal: boolean): string {
  const retry = `\`farmslot slot refresh ${slotId}${journal ? ' --recover' : ''}\``;
  if (probe.live === 'present')
    return `An agent process still runs in slot ${slotId}'s tmux session; stop it, then run ${retry}`;
  return probe.cause
    ? `Slot ${slotId}'s agent process could not be read (${probe.cause}); restore tmux access on its node, then run ${retry}`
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
  const probe = await settleSlotAgent(slotId);
  const status = (await loadFleetStatus(true)).slots.find((slot) => slot.slot === slotId);
  if (probe && probe.live !== 'absent')
    return {
      status,
      refusal: {
        reason: probe.live === 'present' ? 'protected' : 'unknown',
        detail: liveAgentRefusal(slotId, probe, !!workspace.recovery),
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
