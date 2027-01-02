import { randomUUID } from 'node:crypto';

import {
  cancelledRunHoldReason,
  DEFAULT_BRANCH,
  Events,
  isTerminalRunStatus,
  type Run,
} from '@farmslot/protocol';

import {
  execOnSlot,
  loadProjectVars,
  loadSlotVars,
  markSlotStatusIf,
  ownsRunSlotCleanup,
  readSlotRow,
  resetSlotIf,
  type RunCleanupIntent,
  runCleanupToken,
  SLOT_CLEANUP_STOP_UNCONFIRMED,
  SLOT_PHASE_RELEASING,
  SLOT_RELEASING_SINCE,
  slotReleasingFenceFields,
  updateSlotStatusIf,
} from '../core/index.js';
import { slotRealpath } from '../core/slot-io.js';
import {
  DEVSERVER_LOG_WINDOW_NAME,
  resolveTmuxSession,
  shellQuote,
  splitTmuxFields,
  tmuxFieldFormat,
  tmuxShellSnippet,
} from '../core/tmux.js';
import type { ResourceShutdownOutcome } from '../fleet/slot-cleanup.js';
import { closeoutReleasedRun } from '../fleet/slot-command-closeout.js';
import { releaseSlotDeviceClaims } from '../fleet/slot-device-claims.js';
import {
  activeRunOnSlotReason,
  isActiveSlotHolder,
  slotPinIsRequestOnly,
} from '../methods/dispatch/slot-scoring.js';
import { resolveDevServerLogPath } from '../methods/slot/prepare-devserver-log.js';
import { reapSlotPrepareScopeOrWindow } from '../prepare/prepare-window-reap.js';
import {
  findActiveGateHeldRunForSlot,
  findGateParkedRunForSlot,
} from '../run-engine/gate-held-lifecycle.js';
import {
  beginTerminalTeardown,
  endTerminalTeardown,
  isTerminalTeardownInFlight,
} from '../run-engine/terminal-teardown-registry.js';
import { assertNativeSlotReplacementOwner } from '../runners/native/worker.js';
import { NativeSlotOwnershipError } from '../runners/native/worker-error.js';
import {
  cleanupSlotRunnerRuntimes,
  exitClosedRunUnrecordedWorker,
  quiescentHistoricalWorkerPanes,
  stopRunOwnedTmuxWorkers,
} from '../runners/owned-stop.js';
import { archiveRunnerSessionsForSlotRelease } from '../runners/session-archive.js';
import { isShellProcessCommand, probeRunnerDescendantPid } from '../runners/session-process.js';
import { contextPaneId } from '../runners/session-record.js';
import { getRun, getRunWithArchived, listRuns, updateRun } from '../runs/store.js';
import { unwatchSlot } from '../tasks/watcher.js';

import { reapRunBackgroundProcesses } from './background-process-reap.js';
import { reapSlotBrowserSession } from './browser-session-reap.js';
import {
  cleanupHoldRunId,
  occupiedHoldRetryable,
  processInSlotRepoReason,
  UNREADABLE_CENSUS_REASON,
} from './cleanup-hold.js';
import {
  checkoutlessArgsPids,
  checkoutlessPids,
  isWithinPath,
  parseLsofNames,
  parseProcessCensus,
  type ProcessCensusRow,
} from './process-census.js';
import {
  retryHoldOnceStopped,
  settleShutdown,
  SHUTDOWN_HOOK_SETTLE_GRACE_MS,
  stopUnconfirmed,
  UnconfirmedStops,
} from './unconfirmed-stops.js';

export interface RunSlotCleanupFence {
  before: Readonly<Record<string, unknown>> | null;
  token?: string;
}

export class RunOwnedResourceCleanupError extends Error {}

/**
 * Recheck a durable hold through the same guarded cleanup that created it. With
 * `expectedRunId`, only that run's hold is retried.
 */
export async function retryOccupiedRunSlot(
  slotId: string,
  expectedRunId?: string,
): Promise<boolean> {
  if (isTerminalTeardownInFlight(slotId)) return false;
  const before = await readSlotRow(slotId);
  const runId = before ? cleanupHoldRunId(before) : undefined;
  if (!before || runId === undefined) return false; // An unidentified foreign hold grants no cleanup authority.
  if (expectedRunId !== undefined && runId !== expectedRunId) return false;
  const run = await getRunWithArchived(runId);
  if (!occupiedHoldRetryable(slotId, before, run)) return false;
  if (isTerminalTeardownInFlight(slotId)) return false;
  beginTerminalTeardown(slotId);
  try {
    const current = await readSlotRow(slotId);
    if (
      current?.slot_epoch !== before.slot_epoch ||
      current?.phase !== 'occupied' ||
      current[SLOT_CLEANUP_STOP_UNCONFIRMED] === true ||
      !ownsRunSlotCleanup(current, run.id)
    )
      return false;
    const { releaseCompletedRunSlot } = await import('../methods/run/lifecycle-control.js');
    return (await releaseCompletedRunSlot(run)).released;
  } finally {
    endTerminalTeardown(slotId);
  }
}

export async function fenceRunSlotCleanup(
  run: Run,
  blocker: string | null,
  intent?: RunCleanupIntent,
): Promise<RunSlotCleanupFence> {
  if (!run.slotId) return { before: null };
  const slotId = run.slotId;
  const before = await readSlotRow(slotId);
  if (blocker) return { before };
  const token = runCleanupToken(intent, randomUUID());
  const { withSlotSnapshotWriteFenceLock } = await import('../review/snapshot-write-fence.js');
  const marked = await withSlotSnapshotWriteFenceLock(slotId, () =>
    markSlotStatusIf(
      slotId,
      (slot) =>
        ownsRunSlotCleanup(slot, run.id) &&
        slot.slot_epoch === before?.slot_epoch &&
        slot.phase !== SLOT_PHASE_RELEASING &&
        !slot.handoff_run_id,
      { ...slotReleasingFenceFields(), cleanup_release_token: token },
    ),
  );
  if (!marked.applied) throw new Error('Slot ownership changed before cleanup could be fenced');
  return { before, token };
}

/** A non-terminal run other than `run` that is bound to the same slot. */
function findOtherActiveRunOnSlot(
  run: Run,
  row: Readonly<Record<string, unknown>> | null,
): Run | undefined {
  return listRuns().runs.find(
    (candidate) =>
      candidate.id !== run.id &&
      candidate.slotId === run.slotId &&
      isActiveSlotHolder(candidate) &&
      !slotPinIsRequestOnly(candidate, row),
  );
}

/** Another run, reservation or release that owns this slot keeps it; cancel checks only this. */
export async function slotOwnershipBlocker(run: Run): Promise<string | null> {
  return inspectSlotOwnership(run, false);
}

/** The ownership check run under this run's own releasing fence (a cancel resumed after restart). */
export async function fencedSlotOwnershipBlocker(run: Run): Promise<string | null> {
  return inspectSlotOwnership(run, true);
}

async function inspectSlotOwnership(
  run: Run,
  inspectReleaseFence: boolean,
): Promise<string | null> {
  if (!run.slotId) return null;
  const row = await readSlotRow(run.slotId);
  const owner = row?.current_run_id;
  if (row?.phase === SLOT_PHASE_RELEASING && !inspectReleaseFence)
    return 'Another slot release is in progress';
  if (row?.handoff_run_id && row.handoff_run_id !== run.id)
    return 'Another native handoff owns this slot reservation';
  if (findActiveGateHeldRunForSlot(run.slotId)) return 'A publication gate still holds this slot';
  if (findGateParkedRunForSlot(run.slotId)?.id === run.id)
    return 'A gate park still protects this workspace';
  try {
    assertNativeSlotReplacementOwner(run.slotId, run.id);
  } catch (error) {
    if (!(error instanceof NativeSlotOwnershipError)) throw error;
    return error.message; // Foreign native ownership is a durable cleanup blocker.
  }
  if (!ownsRunSlotCleanup(row, run.id))
    return `Slot belongs to ${owner ?? 'no run'}, not ${run.id}`;
  const other = findOtherActiveRunOnSlot(run, row);
  if (other) return activeRunOnSlotReason(other.id);
  return null;
}

/** Run transitions may never turn a shared workspace release into a global teardown. */
export interface SlotTeardownInspectionOptions {
  /** Observe an interrupted fence without stopping any worker or managed process. */
  inspectReleaseFence?: true;
  readOnly?: true;
  /** The run's background processes were already signalled: name what is left. */
  backgroundReaped?: true;
}
/** A preserved worker window can finish as bash waiting on its interactive login shell. */
async function idleOwnedShellChildren(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  repo: string,
  root: ProcessCensusRow,
  census: ProcessCensusRow[],
): Promise<string[] | null> {
  const chain = [root];
  while (true) {
    const parent = chain.at(-1)!;
    if (!isShellProcessCommand(parent.command)) return null;
    const children = census.filter((row) => row.parent === parent.pid);
    if (!children.length) break;
    if (children.length !== 1 || chain.some((row) => row.pid === children[0]!.pid)) return null;
    chain.push(children[0]!);
  }
  const leaf = chain.at(-1)!;
  const files = await execOnSlot(
    vars,
    `lsof -a -p ${shellQuote(chain.map((row) => row.pid).join(','))} -d cwd,0 -Fpnft 2>/dev/null`,
    { cwd: '/', timeout: 15000 },
  );
  if (files.exitCode !== 0) return null;
  const cwds = new Map<string, string>();
  const terminals = new Set<string>();
  let pid = '',
    descriptor = '',
    kind = '';
  for (const line of files.stdout.split('\n')) {
    if (line.startsWith('p')) pid = line.slice(1);
    else if (line.startsWith('f')) {
      descriptor = line.slice(1);
      kind = '';
    } else if (line.startsWith('t')) kind = line.slice(1);
    else if (line.startsWith('n')) {
      if (descriptor === 'cwd' && kind === 'DIR') cwds.set(pid, line.slice(1));
      if (
        /^0[ruw]*$/.test(descriptor) &&
        kind === 'CHR' &&
        /^\/dev\/(?:tty[^/]*|pts\/\d+)$/.test(line.slice(1))
      )
        terminals.add(pid);
    }
  }
  if (chain.some((row) => !isWithinPath(repo, cwds.get(row.pid) ?? '')) || !terminals.has(leaf.pid))
    return null;
  const observed = await execOnSlot(
    vars,
    `ps -ww -o pid=,ppid=,pgid=,lstart=,command= -p ${shellQuote(leaf.pid)}`,
    { cwd: '/', timeout: 15000 },
  );
  if (observed.exitCode !== 0) return null;
  const rows = parseProcessCensus(observed.stdout);
  const current = rows[0];
  if (
    rows.length !== 1 ||
    !current ||
    current.pid !== leaf.pid ||
    current.parent !== leaf.parent ||
    current.group !== leaf.group ||
    current.identity !== leaf.identity
  )
    return null;
  if (!isIdleInteractiveShellArgs(current.command)) return null;
  // The longer observation must not turn an earlier absence into permission to stop a new worker.
  if ((await probeRunnerDescendantPid(vars, root.pid)).state !== 'absent') return null;
  return chain.slice(1).map((row) => row.pid);
}

export async function slotTeardownBlocker(
  run: Run,
  options: SlotTeardownInspectionOptions = {},
): Promise<string | null> {
  if (!run.slotId) return null;
  const slotId = run.slotId;
  const ownership = await inspectSlotOwnership(run, options.inspectReleaseFence === true);
  if (ownership) return ownership;
  const ownerAtInspection = await readSlotRow(run.slotId);
  const vars = await loadSlotVars(run.slotId);
  const listed = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `list-panes -a -F '${tmuxFieldFormat(
        '#{session_name}',
        '#{pane_id}',
        '#{pane_pid}',
        '#{pane_current_path}',
        '#{session_path}',
        '#{session_id}',
        '#{session_created}',
        '#{window_name}',
      )}'`,
    ),
    { cwd: '/' },
  );
  if (listed.exitCode !== 0 && listed.exitCode !== 1)
    return 'Tmux ownership inspection failed; slot teardown was skipped';
  const repo = (await slotRealpath(vars, vars.remoteRepo)).replace(/\/$/, '');
  const ownedPanes = new Set(
    run.agentContexts
      ?.map((context) => context.target && contextPaneId(context.target))
      .filter(Boolean),
  );
  for (const context of run.agentContexts ?? []) {
    if (
      (context.slotId ?? run.slotId) !== run.slotId ||
      !context.target ||
      context.target.window === DEVSERVER_LOG_WINDOW_NAME ||
      context.nativeSession ||
      context.nativeSessionOwner ||
      contextPaneId(context.target)
    )
      continue;
    const historical = await quiescentHistoricalWorkerPanes(vars, run, context);
    if (historical === null)
      return `Worker ${context.id} target is not quiescent; verify it before retrying slot release`;
    for (const paneId of historical) ownedPanes.add(paneId);
  }
  const ownedShells = new Set<string>();
  const logPanes = new Set<string>();
  let slotSession: string | undefined;
  const sessionOrigins = new Map<string, string>();
  for (const line of listed.stdout.split('\n')) {
    const [session, paneId, panePid, cwd, origin, sessionId, createdAt, windowName] =
      splitTmuxFields(line, 8);
    if (ownedPanes.has(paneId) && windowName !== DEVSERVER_LOG_WINDOW_NAME) {
      const worker = await probeRunnerDescendantPid(vars, panePid);
      if (worker.state !== 'absent')
        return `Worker ownership in pane ${paneId} is not quiescent; slot teardown was skipped`;
      ownedShells.add(panePid);
    } else if (cwd && isWithinPath(repo, cwd)) {
      slotSession ??= await resolveTmuxSession(run.slotId, vars, { strict: true });
      if (
        !isTerminalRunStatus(run.status) ||
        session !== slotSession ||
        !origin ||
        !/^\$\d+$/.test(sessionId ?? '') ||
        !/^\d+$/.test(createdAt ?? '') ||
        Number(createdAt) <= 0
      )
        return `Tmux session ${session} uses the slot repository without verified slot ownership`;
      if (!sessionOrigins.has(origin))
        sessionOrigins.set(origin, (await slotRealpath(vars, origin)).replace(/\/$/, ''));
      if (sessionOrigins.get(origin) !== repo)
        return `Tmux session ${session} was started outside this slot checkout; cleanup deferred`;
      // Preparation's log reader owns no worker. Verify its process below
      // instead of requiring this infrastructure pane to become an idle shell.
      if (windowName === DEVSERVER_LOG_WINDOW_NAME) {
        logPanes.add(panePid);
        continue;
      }
      // A slot session survives its runs. Its unrecorded idle shells own no
      // conversation, but a live or unknown worker still blocks cleanup unless
      // it is provably this closed run's own worker, which closing ends (F315).
      const live = await probeRunnerDescendantPid(vars, panePid);
      if ((options.inspectReleaseFence || options.readOnly) && live.state !== 'absent')
        return `Unrecorded pane ${paneId} is not quiescent; ${options.readOnly ? 'cleanup deferred' : 'interrupted release stays fenced'}`;
      const left =
        live.state === 'present'
          ? await exitClosedRunUnrecordedWorker(vars, run, { session, paneId, panePid })
          : null;
      // The deferral keeps its message; the log says why the worker could not be ended.
      if (left) console.log(`[slot-teardown] ${run.slotId}: left pane ${paneId} running: ${left}`);
      if (live.state === 'unknown' || left)
        return `Unrecorded pane ${paneId} in slot session ${session} is not quiescent; cleanup deferred`;
      ownedShells.add(panePid);
    }
  }
  const { getRuntimeCapabilityRegistry } = await import('../methods/runtime-capabilities.js');
  const status = await getRuntimeCapabilityRegistry().settledStatus(run.slotId);
  const processes = await execOnSlot(vars, 'ps -axo pid=,ppid=,pgid=,lstart=,comm=', {
    cwd: '/',
    timeout: 15000,
  });
  if (processes.exitCode !== 0)
    return 'Workspace process identity census is unavailable; slot teardown was skipped';
  const censusRows = parseProcessCensus(processes.stdout);
  for (const panePid of logPanes) {
    const root = censusRows.find((row) => row.pid === panePid);
    if (!root) {
      logPanes.delete(panePid);
      continue;
    }
    if (
      root.command.split('/').at(-1) !== 'tail' ||
      censusRows.some((row) => row.parent === panePid)
    )
      return `Dev-server log pane process ${panePid} is still occupied; cleanup deferred`;
    const project = await loadProjectVars(vars.projectName);
    const logPath = resolveDevServerLogPath(project.projectJson, vars, project);
    const args = await execOnSlot(vars, `ps -ww -o args= -p ${shellQuote(panePid)}`, {
      cwd: '/',
      timeout: 15000,
    });
    // Preparation launches exactly `tail -F <configured path>`. A different
    // file or command in this window is still a workspace occupant.
    const tailedPath = /^(?:\S*\/)?tail -F (.+)$/.exec(args.stdout.trim())?.[1];
    if (!logPath || args.exitCode !== 0 || tailedPath !== logPath)
      return `Dev-server log pane process ${panePid} is still occupied; cleanup deferred`;
  }
  const idleChildren = new Set<string>();
  for (const panePid of [...ownedShells]) {
    const root = censusRows.find((row) => row.pid === panePid);
    if (!root) continue; // A preserved dead pane has no process left to classify.
    if (!isShellProcessCommand(root.command))
      return `Recorded worker pane process ${panePid} is still occupied; cleanup deferred`;
    if (censusRows.some((row) => row.parent === panePid)) {
      const children = await idleOwnedShellChildren(vars, repo, root, censusRows);
      if (!children)
        return `Recorded worker pane process ${panePid} is still occupied; cleanup deferred`;
      for (const child of children) {
        ownedShells.add(child);
        idleChildren.add(child);
      }
    }
  }
  // Pane ownership and shell quiescence must be proven before stopping a
  // managed daemon: an unrecorded worker for another task may share this home.
  const mayStop =
    isTerminalRunStatus(run.status) && !options.inspectReleaseFence && !options.readOnly;
  const stillOwned = async () => {
    const row = await readSlotRow(slotId);
    return (
      row?.slot_epoch === ownerAtInspection?.slot_epoch &&
      (await slotOwnershipBlocker(run)) === null
    );
  };
  if (mayStop) {
    const blocker = await cleanupSlotRunnerRuntimes(vars, { stillOwned });
    if (blocker) return blocker;
    const browserBlocker = await reapSlotBrowserSession(vars, {
      stillOwned,
      includeSlotProfiles: true,
      stopSlotDaemons: true,
    });
    if (browserBlocker) return browserBlocker;
  }
  const census = await execOnSlot(vars, `lsof -a -d cwd -Fpn 2>/dev/null`, {
    cwd: '/',
    timeout: 15000,
  });
  if (census.exitCode !== 0 && census.exitCode !== 1)
    return 'Workspace process census is unavailable; slot teardown was skipped';
  const passive = await checkoutlessPids(censusRows, async (pids) => {
    const command = `ps -ww -o pid=,args= -p ${pids.join(',')}`;
    return (await execOnSlot(vars, command, { cwd: '/', timeout: 15000 })).stdout;
  });
  const ownedProviders = new Set<string>();
  const ownedGroups = new Set<number>();
  for (const lease of status.leases.filter(
    (lease) =>
      lease.owner.runId === run.id &&
      (lease.state === 'acquired' || lease.keepWarmUntil || lease.providerCleanupDeferred),
  )) {
    for (const frame of lease.providerProcesses ?? []) {
      if (
        !censusRows.some(
          (row) =>
            Number(row.pid) === frame.pid &&
            row.identity === frame.identity &&
            row.group === frame.group,
        )
      )
        continue;
      ownedProviders.add(String(frame.pid));
      if (frame.group === frame.pid) ownedGroups.add(frame.group);
    }
  }
  // A declared slot resource (the dev server dispatch needs) lives in the
  // checkout across runs: its watched process and group are residents.
  const { getActiveResources } = await import('../fleet/resource-manager.js');
  for (const resource of getActiveResources(run.slotId)?.values() ?? []) {
    const row = censusRows.find((candidate) => Number(candidate.pid) === resource.pid);
    if (!row) continue;
    ownedProviders.add(row.pid);
    if (row.group === resource.pid) ownedGroups.add(row.group);
  }
  let added = true;
  while (added) {
    added = false;
    for (const row of censusRows) {
      if (
        !ownedProviders.has(row.pid) &&
        (ownedProviders.has(row.parent) || ownedGroups.has(row.group))
      ) {
        ownedProviders.add(row.pid);
        added = true;
      }
    }
  }
  // An unreadable identity is still a live occupant, never evidence of exit.
  const livePids = new Set(
    processes.stdout.split('\n').flatMap((line) => {
      const match = /^\s*(\d+)\s/.exec(line);
      return match ? [match[1]] : [];
    }),
  );
  if (census.stdout.trim() && livePids.size === 0) return UNREADABLE_CENSUS_REASON;
  const currentCwds = parseLsofNames(census.stdout);
  for (const child of idleChildren) {
    const cwd = currentCwds.find(([pid]) => pid === child)?.[1];
    if (!cwd || !isWithinPath(repo, cwd))
      return `Idle shell child ${child} changed workspace ownership; cleanup deferred`;
  }
  const residents = new Set([...ownedShells, ...logPanes, ...passive, ...ownedProviders]);
  const occupants = currentCwds.flatMap(([pid, cwd]) =>
    isWithinPath(repo, cwd) && livePids.has(pid) && !residents.has(pid) ? [pid] : [],
  );
  // Automatic run cleanup never destroys the configured session itself.
  if (occupants.length === 0) return null;
  const found = { rows: censusRows, occupants, residents, leases: status.leases, stillOwned };
  if (mayStop && !options.backgroundReaped && (await reapRunBackgroundProcesses(vars, run, found)))
    return slotTeardownBlocker(run, { ...options, backgroundReaped: true });
  return processInSlotRepoReason(occupants[0]!);
}

/**
 * What still occupies the checkout of a slot whose hold names a run no store keeps. With no
 * run there is no recorded worker to exempt: a pane in the checkout must be an idle shell with
 * no children, and every other process there must be tmux, a daemon the whole host shares, or one
 * of the slot's declared resources. A process whose identity the census cannot read is an occupant too.
 */
function isIdleInteractiveShellArgs(command: string): boolean {
  const [shell, ...flags] = command.trim().split(/\s+/);
  return Boolean(
    shell &&
    isShellProcessCommand(shell) &&
    !flags.some((flag) => !/^-[il]+$/.test(flag) && flag !== '--login' && flag !== '--interactive'),
  );
}

/** Result of capturing host-wide cwd records from `lsof -a -d cwd -Fpn`. */
export interface RunlessCwdCapture {
  exitCode: number;
  stdout: string;
  stderr?: string;
}

/** Validate a runless `lsof` cwd capture before using it as quietness evidence. */
export function parseUsableRunlessCwds(
  capture: RunlessCwdCapture,
): { ok: true; entries: Array<[string, string]> } | { ok: false; reason: string } {
  const detail = capture.stderr?.trim();
  const suffix = detail ? ` (${detail.split('\n', 1)[0]})` : '';
  if (capture.exitCode !== 0 && capture.exitCode !== 1) {
    return {
      ok: false,
      reason: `Workspace process census failed with exit ${capture.exitCode}${suffix}; slot teardown was skipped`,
    };
  }
  const entries = parseLsofNames(capture.stdout).filter(([pid, cwd]) => pid && cwd);
  if (entries.length === 0) {
    return {
      ok: false,
      reason: `Workspace process census returned no usable cwd records (exit ${capture.exitCode})${suffix}; slot teardown was skipped`,
    };
  }
  return { ok: true, entries };
}

async function runlessWorkspaceOccupant(slotId: string): Promise<string | null> {
  const vars = await loadSlotVars(slotId);
  const repo = (await slotRealpath(vars, vars.remoteRepo)).replace(/\/$/, '');
  const listed = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `list-panes -a -F '${tmuxFieldFormat('#{pane_id}', '#{pane_pid}', '#{pane_current_path}', '#{pane_current_command}')}'`,
    ),
    { cwd: '/' },
  );
  if (listed.exitCode !== 0 && listed.exitCode !== 1)
    return 'Tmux ownership inspection failed; slot teardown was skipped';
  const panes = listed.stdout
    .split('\n')
    .map((line) => splitTmuxFields(line, 4))
    .filter(([, , cwd]) => cwd && isWithinPath(repo, cwd));
  const processes = await execOnSlot(vars, 'ps -axo pid=,ppid=,pgid=,lstart=,args=', {
    cwd: '/',
    timeout: 15000,
  });
  if (processes.exitCode !== 0)
    return 'Workspace process identity census is unavailable; slot teardown was skipped';
  const census = await execOnSlot(vars, 'lsof -a -d cwd -Fpn', {
    cwd: '/',
    timeout: 15000,
  });
  const { getActiveResources } = await import('../fleet/resource-manager.js');
  return runlessCensusOccupant({
    repo,
    panes: panes.map(([paneId, panePid, , paneCurrentCommand]) => ({
      paneId,
      panePid,
      paneCurrentCommand,
    })),
    processes: processes.stdout,
    cwds: census.stdout,
    cwdsExitCode: census.exitCode,
    cwdsStderr: census.stderr,
    residentPids: [...(getActiveResources(slotId)?.values() ?? [])].map((resource) => resource.pid),
  });
}

/** What a runless census saw on the slot's node. */
export interface RunlessCensus {
  repo: string;
  /** tmux panes whose current path is inside the checkout. */
  panes: ReadonlyArray<{ paneId: string; panePid: string; paneCurrentCommand?: string }>;
  /** `ps -axo pid=,ppid=,pgid=,lstart=,args=` output. */
  processes: string;
  /** `lsof -a -d cwd -Fpn` stdout. */
  cwds: string;
  /** `lsof -a -d cwd -Fpn` exit code (defaults to 0 in fixture inputs). */
  cwdsExitCode?: number;
  /** `lsof -a -d cwd -Fpn` stderr for diagnostics when unreadable. */
  cwdsStderr?: string;
  /** Declared slot resources: residents of the checkout across runs. */
  residentPids: readonly number[];
}

/** The occupant a runless census found, or null when the checkout is quiet. */
export function runlessCensusOccupant(census: RunlessCensus): string | null {
  const rows = new Map(parseProcessCensus(census.processes).map((row) => [row.pid, row]));
  if (rows.size === 0) return UNREADABLE_CENSUS_REASON;
  const parsedCwds = parseUsableRunlessCwds({
    exitCode: census.cwdsExitCode ?? 0,
    stdout: census.cwds,
    stderr: census.cwdsStderr,
  });
  if (!parsedCwds.ok) return parsedCwds.reason;
  const idleShells = new Set<string>();
  for (const { paneId, panePid, paneCurrentCommand } of census.panes) {
    const root = rows.get(panePid);
    if (
      !root ||
      !isIdleInteractiveShellArgs(root.command) ||
      (paneCurrentCommand !== undefined && !isShellProcessCommand(paneCurrentCommand)) ||
      [...rows.values()].some((row) => row.parent === panePid)
    )
      return `Pane ${paneId} in the checkout is not an idle shell; cleanup deferred`;
    idleShells.add(panePid);
  }
  const residents = checkoutlessArgsPids([...rows.values()]);
  const residentGroups = new Set(census.residentPids);
  for (const pid of census.residentPids) residents.add(String(pid));
  for (const [pid, cwd] of parsedCwds.entries) {
    if (!isWithinPath(census.repo, cwd) || idleShells.has(pid)) continue;
    const row = rows.get(pid);
    // Started after the process sample, or unparseable: unknown identity, never evidence of exit.
    if (!row) return UNREADABLE_CENSUS_REASON;
    if (residents.has(pid) || residentGroups.has(row.group)) continue;
    return processInSlotRepoReason(pid);
  }
  return null;
}

/**
 * Reset the occupied hold `observed` once its run is gone and its checkout is quiet. The
 * census runs as a terminal teardown, and the write applies only to the row it inspected.
 */
export async function reclaimRunlessHold(
  slotId: string,
  observed: Readonly<Record<string, unknown>>,
  runId: string,
): Promise<boolean> {
  if (isTerminalTeardownInFlight(slotId)) return false;
  beginTerminalTeardown(slotId);
  try {
    let occupant: string | null;
    try {
      occupant = await runlessWorkspaceOccupant(slotId);
    } catch (error) {
      // A checkout or node that cannot be inspected (removed, unmounted, unreachable) keeps
      // its hold. Reporting it here lets the pass go on to the other slots.
      occupant = `Workspace inspection failed: ${(error as Error).message}`;
    }
    if (occupant) {
      console.log(`[slot.reclaim] ${slotId}: run ${runId} is gone but its hold stays: ${occupant}`);
      return false;
    }
    const same = (row: Readonly<Record<string, unknown>>, key: string) =>
      (row[key] ?? null) === (observed[key] ?? null);
    const stillHeld = (row: Readonly<Record<string, unknown>>) =>
      row.lifecycle === 'held' &&
      row.phase === 'occupied' &&
      (Number(row.slot_epoch) || 0) === (Number(observed.slot_epoch) || 0) &&
      same(row, 'current_run_id') &&
      same(row, 'cleanup_run_id') &&
      same(row, 'held_reason') &&
      !row.handoff_run_id &&
      row[SLOT_CLEANUP_STOP_UNCONFIRMED] !== true &&
      !getRun(runId);
    const { restoreLeftoverBlindTrialGitBeforeReset: restore } =
      await import('../evals/blind-trial-leftover.js');
    if (!(await restore(slotId, stillHeld, [runId]))) return false;
    await releaseSlotDeviceClaims(slotId, runId, { owns: stillHeld });
    return await resetSlotIf(slotId, stillHeld);
  } finally {
    endTerminalTeardown(slotId);
  }
}

export async function recordSlotTeardownBlocker(
  run: Run,
  workerBlocker?: string | null,
): Promise<string | null> {
  // First, on a slot still its own: only the node can end a command that occupies the checkout.
  const openCommands = (await slotOwnershipBlocker(run)) ? null : await closeoutReleasedRun(run);
  const reason = workerBlocker ?? (await slotTeardownBlocker(run)) ?? openCommands;
  await recordSlotTeardownSkipped(run, reason);
  return reason;
}

/** Name what slot cleanup kept or could not stop on the run, or clear it. */
export async function recordSlotTeardownSkipped(run: Run, reason: string | null): Promise<void> {
  const current = getRun(run.id);
  // The held-slot retry finds the same blocker every minute: that is no change to write or announce.
  if (!current || current.slotTeardownSkipped === (reason ?? undefined)) return;
  const updated = updateRun(run.id, { slotTeardownSkipped: reason ?? undefined });
  const { broadcastEvent } = await import('../server.js');
  broadcastEvent(Events.RUN_UPDATED, { run: updated });
}

/** Once the checkout is back at idle, drop a stale "Checkout retained" note, and only that note.
 * Live runs only: an archived run's note stays as history. */
export async function clearCheckoutRetainedNote(run: Run): Promise<void> {
  if (getRun(run.id)?.slotTeardownSkipped?.startsWith('Checkout retained:'))
    await recordSlotTeardownSkipped(run, null);
}

/** Settle our fence before attempting fallible client notification. */
export async function settleFailedRunSlotCleanup(
  run: Run,
  fence: RunSlotCleanupFence,
  error: unknown,
): Promise<string> {
  const reason = error instanceof Error ? error.message : String(error);
  try {
    await releaseRunSlotOwnership(run, fence, reason, { collectRecipes: false });
    if (getRun(run.id)) {
      const updated = updateRun(run.id, { slotTeardownSkipped: reason });
      const { broadcastEvent } = await import('../server.js');
      broadcastEvent(Events.RUN_UPDATED, { run: updated });
    }
  } catch (settleError) {
    throw new AggregateError(
      [error, settleError],
      'Cleanup failed and failure settlement or notification also failed',
    );
  }
  return reason;
}

/** Relinquish this run's leases; warm providers and other owners stay intact. */
export async function releaseRunOwnedCapabilities(run: Run): Promise<void> {
  if (!run.slotId) return;
  // Workspace occupants do not own this run's providers. The registry checks
  // each provider's recorded process identity and protects other lease holders.
  // Deferring every provider behind an unrelated pane stranded device claims.
  if (!getRun(run.id)) {
    const { getRuntimeCapabilityRegistry } = await import('../methods/runtime-capabilities.js');
    const result = await getRuntimeCapabilityRegistry().releaseRunTerminal(run.slotId, run.id);
    if (!result.ok)
      throw new RunOwnedResourceCleanupError(
        result.failures.map((failure) => failure.reason).join('; '),
      );
    return;
  }
  const { getRunResourcePostureReconciler } = await import('../methods/runtime-posture.js');
  const result = await getRunResourcePostureReconciler().apply({
    runId: run.id,
    posture: 'terminal',
    ownerOnly: true,
  });
  if (!result.ok)
    throw new RunOwnedResourceCleanupError(
      `Run-owned terminal resource cleanup failed: ${result.transition.failures.map((failure) => failure.reason).join('; ') || result.transition.outcome}`,
    );
}

export async function stopRunOwnedTmuxAndWatches(
  run: Run,
  {
    stopUnverifiedWorkers = ['done', 'failed', 'cancelled'].includes(run.status),
  }: { stopUnverifiedWorkers?: boolean } = {},
): Promise<string | null> {
  // A stacked child or fix round can still be using this run's worker pane.
  const ownershipBlocker = await slotOwnershipBlocker(run);
  if (ownershipBlocker) return ownershipBlocker;
  let blocker = await stopRunOwnedTmuxWorkers(run);
  if (!run.slotId) return blocker;
  const slotId = run.slotId;
  await unwatchSlot(slotId, { expectedRunId: run.id });
  const slot = await readSlotRow(slotId);
  if (!ownsRunSlotCleanup(slot, run.id)) return blocker;
  const vars = await loadSlotVars(slotId);
  // The slot's recorded prepare scope (preflight group plus its nohup'd
  // holder) outlives an aborted or kept-alive prepare window in the slot
  // repository; left alive, the occupancy census holds the slot for it. It can
  // belong to another active run sharing the slot, so only reap when none
  // does, and only while this run still owns the slot at the same epoch.
  let prepareBlocker: string | null = null;
  let browserBlocker: string | null = null;
  if (
    (!slot?.handoff_run_id || slot.handoff_run_id === run.id) &&
    !findOtherActiveRunOnSlot(run, slot)
  ) {
    if (blocker && stopUnverifiedWorkers) {
      // Cancel owns its workers through agentContexts, recorded identity or not:
      // stop them the way slot.release does (ADR-054 amendment, 2026-10-19).
      const { killSlotAgents } = await import('../methods/slot/release.js');
      try {
        await killSlotAgents(slotId, run.id);
        blocker = null;
      } catch (error) {
        // A worker that could not be stopped is named; it does not keep the slot.
        blocker = error instanceof Error ? error.message : String(error);
      }
    }
    const stillOwned = async () => {
      const row = await readSlotRow(slotId);
      return ownsRunSlotCleanup(row, run.id) && row?.slot_epoch === slot?.slot_epoch;
    };
    try {
      await reapSlotPrepareScopeOrWindow(vars, run.id, { stillOwned });
    } catch (error) {
      // Surfaced as a teardown blocker, so the slot is held with this reason.
      prepareBlocker = error instanceof Error ? error.message : String(error);
    }
    try {
      browserBlocker = await reapSlotBrowserSession(vars, { stillOwned });
    } catch (error) {
      browserBlocker = error instanceof Error ? error.message : String(error);
    }
  }
  await archiveRunnerSessionsForSlotRelease({ vars, runId: run.id });
  return [blocker, prepareBlocker, browserBlocker].filter(Boolean).join('; ') || null;
}

/**
 * Stop configured slot infrastructure after its terminal run has released its leases.
 * `unconfirmed` collects the stops a shutdown hook ran without confirming; one that never ran is
 * only a blocker, so the held slot is retried.
 */
export async function shutdownRunSlotResources(
  run: Run,
  unconfirmed = new UnconfirmedStops(),
  { settleGraceMs = SHUTDOWN_HOOK_SETTLE_GRACE_MS }: { settleGraceMs?: number } = {},
): Promise<string | null> {
  if (!run.slotId) return null;
  const slotId = run.slotId;
  const ownershipBlocker = await slotOwnershipBlocker(run);
  if (ownershipBlocker) return ownershipBlocker;
  const before = await readSlotRow(slotId);
  const generation = run.engineState?.generation;
  const stillOwned = async () => {
    const current = await readSlotRow(slotId);
    const currentRun = await getRunWithArchived(run.id);
    return (
      ownsRunSlotCleanup(current, run.id) &&
      current?.slot_epoch === before?.slot_epoch &&
      currentRun?.engineState?.generation === generation &&
      !(await slotOwnershipBlocker(run))
    );
  };
  const { resolveSlotResources } = await import('../fleet/resource-manager.js');
  const { shutdownSlotResource } = await import('../fleet/slot-cleanup.js');
  const resources = await resolveSlotResources(slotId);
  const { getRuntimeCapabilityRegistry } = await import('../methods/runtime-capabilities.js');
  const registry = getRuntimeCapabilityRegistry();
  const failures: string[] = [];
  // While the simulator still runs, so the daemon can close its session and test runner.
  await releaseSlotDeviceClaims(slotId, run.id, { owns: stillOwned });
  for (const resource of [...resources].reverse()) {
    if (!resource.definition.controllable || !resource.definition.hooks?.shutdown) continue;
    if (!(await stillOwned())) return 'Slot ownership changed before runtime shutdown';
    // A detached service may be unobserved after reconnect. Its declared shutdown
    // hook, rather than a cached running status, owns stopping it and its helpers.
    const guarded = await registry.withSlotResourceShutdown(
      slotId,
      run.id,
      resource.id,
      resource.definition.type === 'device',
      async (retainDevice) => {
        if (!(await stillOwned()))
          throw new Error('Slot ownership changed before runtime shutdown');
        const pending: Promise<ResourceShutdownOutcome>[] = [];
        const result = await shutdownSlotResource(
          slotId,
          resource.id,
          true,
          !!resource.definition.hooks?.health,
          pending,
        );
        // Past the grace the slot queue moves on, but the device stays fenced until the hook ends.
        const { outcome, late } = await settleShutdown(result, pending, settleGraceMs);
        if (late) retainDevice(late);
        return { ...outcome, late };
      },
    );
    if (!guarded.ok) failures.push(`${resource.id}: ${guarded.reason}`);
    else if (!guarded.value.torn) {
      failures.push(`${resource.id}: ${guarded.value.reason ?? 'shutdown not confirmed'}`);
      if (stopUnconfirmed(guarded.value)) unconfirmed.add(resource.id, guarded.value.late);
    }
  }
  if (!(await stillOwned())) return 'Slot ownership changed during runtime shutdown';
  // Leases have now been released, so they no longer hide detached browser helpers.
  const browserBlocker = await reapSlotBrowserSession(await loadSlotVars(slotId), { stillOwned });
  if (browserBlocker) failures.push(browserBlocker);
  return failures.join('; ') || null;
}

/** Foreign occupancy prevents destructive cleanup, but does not retain a terminal run's pointer. */
export async function releaseRunSlotOwnership(
  run: Run,
  fence: RunSlotCleanupFence,
  blocker: string | null,
  {
    keepForReplay = false,
    unconfirmedStops,
    collectRecipes,
  }: { keepForReplay?: boolean; unconfirmedStops?: UnconfirmedStops; collectRecipes: boolean },
): Promise<boolean> {
  if (!run.slotId) return false;
  const before = fence.before;
  const current = (slot: Readonly<Record<string, unknown>>) =>
    ownsRunSlotCleanup(slot, run.id) &&
    slot.slot_epoch === before?.slot_epoch &&
    (!slot.handoff_run_id || slot.handoff_run_id === run.id) &&
    (fence.token
      ? slot.phase === SLOT_PHASE_RELEASING && slot.cleanup_release_token === fence.token
      : slot.phase !== SLOT_PHASE_RELEASING);
  if (!blocker) {
    const assertOwned = async () => {
      const row = await readSlotRow(run.slotId!);
      if (!row || !current(row)) throw new Error('Slot ownership changed during ancillary cleanup');
    };
    await assertOwned();
    if (!keepForReplay) {
      const { reconcileSlotSnapshotWriteFences } =
        await import('../review/snapshot-write-fence.js');
      await reconcileSlotSnapshotWriteFences(run.slotId);
      await assertOwned();
    }
    const { terminalAttachmentCleanupForRun } = await import('../methods/terminal-attachment.js');
    await terminalAttachmentCleanupForRun(run, assertOwned);
    const { killSlotScreenSessions } = await import('../runtime/screen-session.js');
    await assertOwned();
    killSlotScreenSessions(run.slotId, run.id);
    const { ownsRunBranch, parksBranchCommits, parkRunBranchCommits, recordReleasedCheckout } =
      await import('./validation-run-commits.js');
    const checkoutVars = ownsRunBranch(run) ? await loadSlotVars(run.slotId) : undefined;
    if (checkoutVars && parksBranchCommits(run)) {
      const project = await loadProjectVars(run.project);
      await parkRunBranchCommits(run, checkoutVars, execOnSlot, {
        defaultBranch: project.projectJson.default_branch ?? DEFAULT_BRANCH,
        dataOnly: true,
        ownedCheckout: true,
      });
      await assertOwned();
    }
    if (keepForReplay) {
      // Keep replay's checkout/ownership while its commits also have a durable checkpoint.
      return updateSlotStatusIf(run.slotId, current, {
        lifecycle: 'held',
        phase: 'occupied',
        held_reason: cancelledRunHoldReason(run.id),
        cleanup_release_token: null,
        [SLOT_RELEASING_SINCE]: null,
        agent: 'idle',
        ...(before?.handoff_run_id === run.id ? { handoff_run_id: null } : {}),
      });
    }
    // Direct cancelled-slot reclaim can skip idle recovery, but cannot publish
    // readiness with this terminal owner's ignored recipe output still present.
    if (collectRecipes) {
      const { archiveRunRecipeArtifacts } = await import('./recipe-artifacts.js');
      await archiveRunRecipeArtifacts(run, assertOwned);
    }
    if (checkoutVars) {
      await recordReleasedCheckout(run, checkoutVars, execOnSlot);
      await assertOwned();
    }
    return resetSlotIf(run.slotId, current, true);
  }
  const slotId = run.slotId;
  const held = await updateSlotStatusIf(slotId, current, {
    current_run_id: null,
    cleanup_run_id: run.id,
    current_flow_type: null,
    current_ticket_or_pr: null,
    current_mode: null,
    current_family_id: null,
    current_lane: null,
    current_variant: null,
    active_task_file: null,
    lifecycle: 'held',
    phase: 'occupied',
    held_reason: blocker,
    // A failed shutdown hook settles here: reconciliation stops retrying it. An operator
    // release clears the hold; slot cleanup reruns the stop. One still running may clear it below.
    ...(unconfirmedStops?.any ? { [SLOT_CLEANUP_STOP_UNCONFIRMED]: true } : {}),
    cleanup_release_token: null,
    [SLOT_RELEASING_SINCE]: null,
    agent: 'idle',
    ...(before?.handoff_run_id === run.id ? { handoff_run_id: null } : {}),
  });
  if (held)
    retryHoldOnceStopped(
      { slotId, runId: run.id, epoch: before?.slot_epoch, reason: blocker },
      unconfirmedStops,
    );
  return false;
}
