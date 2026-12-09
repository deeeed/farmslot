import path from 'node:path';

import type { AgentRole } from '@farmslot/protocol';
import { readCachedPoolFile } from '@farmslot/protocol/node/slot-by-repo';

import {
  loadSlotVars,
  poolDirectory,
  type RawPoolJson,
  resolveSlot,
  type SlotVars,
} from '../core/config.js';
import type { ExecOnSlotOptions, ExecResult } from '../core/exec.js';
import { GatewayMethodError } from '../core/method-error.js';
import { readSlotRow } from '../core/state.js';
import { tmuxSessionCandidates, tmuxSessionProbeShouldKeepConfigured } from '../core/tmux.js';
import { inspectNodeLinkPrograms } from '../fleet/node-link.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { loadPoolConfigs } from '../fleet/state.js';
import {
  getLinkedPtyTarget,
  hasPty,
  type PtyAttachOptions,
  writeLinkedPty,
} from '../runtime/pty-stream.js';
import { type InputLanding } from '../runtime/terminal-input-sequence.js';
import {
  sendNodeLinkTerminalInput,
  sendWorkerTerminalInput,
  workerNodeTypesInputOnce,
} from '../runtime/worker-terminal-stream.js';

export type ExecSlotArgv = (
  vars: SlotVars,
  argv: string[],
  opts?: ExecOnSlotOptions,
) => Promise<ExecResult>;

export function nodeLinkTerminalLanding(
  worker: { nodeId: string; session: string; target: string },
  cleaned: string,
  ptyKey: string | null,
  fallbackKey: string,
  scrollScope: string,
  scrollLockKey?: string,
  wrap?: (write: () => Promise<void>) => Promise<void>,
): InputLanding {
  const directKey = ptyKey ?? fallbackKey;
  return {
    typesOnce: workerNodeTypesInputOnce(worker),
    write: (dispatched, seq) => {
      const deliver = () =>
        sendNodeLinkTerminalInput({
          data: cleaned,
          scrollScope,
          ...(scrollLockKey ? { scrollLockKey } : {}),
          dispatched,
          seq,
          writeDirect: (text, s, onDisp) => writeLinkedPty(directKey, worker, text, s, onDisp),
          sendFallback: (text) => sendWorkerTerminalInput(worker, text, dispatched, seq),
        });
      return wrap ? wrap(deliver) : deliver();
    },
  };
}

export function workspaceNodeLinkLanding(
  worker: { nodeId: string; session: string; target: string },
  cleaned: string,
  key: string,
  scrollScope: string,
  wrap: (write: () => Promise<void>) => Promise<void>,
): InputLanding {
  return nodeLinkTerminalLanding(worker, cleaned, key, key, scrollScope, key, wrap);
}

export function terminalSlotFence(row: Readonly<Record<string, unknown>> | null): string {
  return JSON.stringify([
    row?.slot_epoch,
    row?.current_run_id ?? null,
    row?.handoff_run_id ?? null,
    row?.cleanup_run_id ?? null,
  ]);
}

export async function resolveLinkedTmuxBinary(machine: string): Promise<string> {
  const binary = (await inspectNodeLinkPrograms(machine, ['tmux'])).paths.tmux;
  if (!binary) throw new Error('Tmux is unavailable on this node');
  return binary;
}

/**
 * Probe candidate tmux session names on a node-link slot directly through `tmuxBinary`
 * on the reserved control lane, avoiding shell wrappers and normal-lane queueing while
 * telling the caller whether the chosen session is already confirmed live.
 */
export async function probeLinkedTmuxSession(
  slotId: string,
  vars: SlotVars,
  tmuxBinary: string,
  execArgv: ExecSlotArgv,
  nodeLinkLane: 'control' | 'normal' = 'control',
): Promise<{ session: string; confirmed: boolean }> {
  const { configured, candidates } = tmuxSessionCandidates(slotId, vars, await loadPoolConfigs());
  const options: ExecOnSlotOptions = {
    cwd: vars.remoteRepo,
    timeout: 5000,
    noRetry: true,
    nodeLinkLane,
    // Match `openLinkedPty` (`environment: 'login'`) so TMUX_TMPDIR/server resolution agrees.
    environment: 'login',
  };
  for (const candidate of candidates) {
    const result = await execArgv(
      vars,
      [tmuxBinary, 'has-session', '-t', `=${candidate}`],
      options,
    );
    if (result.exitCode === 0) return { session: candidate, confirmed: true };
    if (tmuxSessionProbeShouldKeepConfigured(result.exitCode)) {
      return { session: configured, confirmed: false };
    }
  }
  return { session: configured, confirmed: false };
}

/**
 * Lazy per-subscribe session probe for node-link slots: defers `system.which` until after
 * local run/context validation so retired targets still return TERMINAL_TARGET_RETIRED
 * even when the remote node is offline, while sharing one binary lookup across probe,
 * session ensure, and PTY attachment.
 */
export function createLinkedSessionProbe(
  machine: string,
  execArgv: ExecSlotArgv,
): {
  getTmuxBinary: () => Promise<string>;
  isSessionConfirmed: () => boolean;
  resolveSession: (slotId: string, vars: SlotVars) => Promise<string>;
} {
  let binaryPromise: Promise<string> | undefined;
  let confirmed = false;
  const getTmuxBinary = (): Promise<string> => (binaryPromise ??= resolveLinkedTmuxBinary(machine));
  return {
    getTmuxBinary,
    isSessionConfirmed: () => confirmed,
    resolveSession: async (slotId, vars) => {
      const tmuxBinary = await getTmuxBinary();
      const probed = await probeLinkedTmuxSession(slotId, vars, tmuxBinary, execArgv, 'control');
      confirmed = probed.confirmed;
      return probed.session;
    },
  };
}

export async function ensureLinkedTmuxSession(
  slotId: string,
  session: string,
  execArgv: ExecSlotArgv,
  options?: {
    cwd?: string;
    tmuxBinary?: string;
    nodeLinkLane?: 'control' | 'normal';
    sessionConfirmed?: boolean;
  },
): Promise<{ ok: boolean; tmuxBinary: string }> {
  const vars = await loadSlotVars(slotId);
  const binary = options?.tmuxBinary ?? (await resolveLinkedTmuxBinary(vars.machine));
  if (options?.sessionConfirmed) return { ok: true, tmuxBinary: binary };
  const execOpts: ExecOnSlotOptions = {
    cwd: options?.cwd ?? vars.remoteRepo,
    timeout: 5000,
    noRetry: true,
    // Match `openLinkedPty` (`environment: 'login'`) so new-session lands on the same tmux server.
    environment: 'login',
    ...(options?.nodeLinkLane ? { nodeLinkLane: options.nodeLinkLane } : {}),
  };
  const exists = await execArgv(vars, [binary, 'has-session', '-t', `=${session}`], execOpts);
  if (exists.exitCode === 0) return { ok: true, tmuxBinary: binary };
  if (exists.exitCode !== 1) throw new Error(`Tmux session inspection failed: ${exists.stderr}`);
  const created = await execArgv(
    vars,
    [binary, 'new-session', '-d', '-s', session, '-c', execOpts.cwd!],
    execOpts,
  );
  if (created.exitCode !== 0) throw new Error(`Tmux session creation failed: ${created.stderr}`);
  return { ok: true, tmuxBinary: binary };
}

/**
 * Bind bare-session input to the exact session the live linked bare PTY is currently
 * displaying, provided that session is still an authorized candidate for the slot.
 * Prevents fallback `tmux.send` from landing on a newly-started sibling session that
 * the operator cannot see, and avoids a remote `has-session` round-trip per keystroke.
 */
export async function resolveLinkedBareInputLanding(
  slotId: string,
  machine: string,
  bareKey: string,
  cleaned: string,
  scrollScope: string,
): Promise<InputLanding | null> {
  if (!usesNodeLink(machine) || !hasPty(bareKey)) return null;
  const attached = getLinkedPtyTarget(bareKey);
  if (!attached || attached.nodeId !== machine) return null;
  const vars = await loadSlotVars(slotId);
  if (vars.machine !== machine) return null;
  const configured = vars.session || slotId;
  const candidates = new Set(
    [configured, vars.session, slotId, path.basename(vars.remoteRepo)].filter(Boolean),
  );
  if (!candidates.has(attached.session)) return null;
  if (!cleaned) return { typesOnce: true, write: () => undefined };
  const worker = { nodeId: machine, session: attached.session, target: attached.target };
  return nodeLinkTerminalLanding(worker, cleaned, bareKey, bareKey, scrollScope);
}

export async function linkedSlotInputLanding(options: {
  slotId: string;
  machine: string;
  bareSession?: boolean;
  bareKey: string;
  cleaned: string;
  scrollScope: string;
  resolveTarget: () => Promise<{
    target: string;
    session: string;
    role?: AgentRole;
    key: string;
    ptyKey: string | null;
  }>;
  assertReady: (target: string, session: string, role?: AgentRole) => Promise<void>;
}): Promise<InputLanding> {
  const {
    slotId,
    machine,
    bareSession,
    bareKey,
    cleaned,
    scrollScope,
    resolveTarget,
    assertReady,
  } = options;
  if (bareSession === true) {
    const bareLanding = await resolveLinkedBareInputLanding(
      slotId,
      machine,
      bareKey,
      cleaned,
      scrollScope,
    );
    if (bareLanding) return bareLanding;
  }
  const resolved = await resolveTarget();
  if (!cleaned) return { typesOnce: true, write: () => undefined };
  await assertReady(resolved.target, resolved.session, resolved.role);
  const worker = { nodeId: machine, session: resolved.session, target: resolved.target };
  return nodeLinkTerminalLanding(worker, cleaned, resolved.ptyKey, resolved.key, scrollScope);
}

/**
 * Build node-link PTY attachment options with a purely local, O(1) domain authority fence.
 *
 * `assertCurrent` runs before every node-link RPC step, on resize, and on every incoming
 * stream frame. Re-running remote tmux probes inside it caused 9+ sequential normal-lane
 * `has-session` round-trips during `terminal.subscribe` and another probe per output chunk.
 * Checking the single stat-cached owning pool file (plus slot lease and run/context for
 * non-bare targets) enforces the same authority without network I/O or fleet-wide scans;
 * if the remote tmux session dies, the attached PTY itself exits immediately.
 */
export async function buildLinkedSlotPtyOptions(params: {
  slotId: string;
  machine: string;
  bare: boolean;
  session: string;
  target: string;
  contextId?: string;
  tmuxBinary: string;
  resolveLocalTarget: () => Promise<{ session: string; target: string }>;
}): Promise<PtyAttachOptions> {
  const { slotId, machine, bare, session, target, contextId, tmuxBinary, resolveLocalTarget } =
    params;
  const resolved = await resolveSlot(slotId);
  const poolPath = path.isAbsolute(resolved.poolFile)
    ? resolved.poolFile
    : path.join(poolDirectory(), resolved.poolFile);
  const initialConfigured = resolved.slot.session || slotId;
  const initialRepo = resolved.slot.repo;

  const assertSlotConfigCurrent = (): void => {
    if (!usesNodeLink(machine)) {
      throw new GatewayMethodError('STALE_AUTHORITY', 'Terminal execution target changed');
    }
    const entry = readCachedPoolFile<RawPoolJson>(poolPath);
    const pool = entry?.pool;
    const slot =
      pool && pool.machine === machine && Array.isArray(pool.slots)
        ? pool.slots.find((item) => item?.id === slotId)
        : undefined;
    if (!slot || (slot.session || slotId) !== initialConfigured || slot.repo !== initialRepo) {
      throw new GatewayMethodError('STALE_AUTHORITY', 'Terminal execution target changed');
    }
  };

  const ptyOpts: PtyAttachOptions = { nodeId: machine, tmuxBinary };
  if (bare) {
    ptyOpts.assertCurrent = assertSlotConfigCurrent;
    return ptyOpts;
  }

  const row = await readSlotRow(slotId);
  const fence = terminalSlotFence(row);
  const runId = typeof row?.current_run_id === 'string' ? row.current_run_id : undefined;
  if (runId && typeof row?.slot_epoch === 'number') {
    ptyOpts.lease = {
      runId,
      contextId: contextId ?? 'primary',
      leaseId: `workspace:${slotId}:${row.slot_epoch}`,
      generation: String(row.slot_epoch),
    };
  }
  ptyOpts.assertCurrent = async () => {
    if (terminalSlotFence(await readSlotRow(slotId)) !== fence) {
      throw new GatewayMethodError('STALE_AUTHORITY', 'Terminal slot lease changed');
    }
    assertSlotConfigCurrent();
    const current = await resolveLocalTarget();
    if (current.session !== session || current.target !== target) {
      throw new GatewayMethodError('STALE_AUTHORITY', 'Terminal execution target changed');
    }
  };
  return ptyOpts;
}
