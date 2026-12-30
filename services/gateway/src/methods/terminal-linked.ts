import path from 'node:path';

import { type AgentRole, NodeLinkFailure } from '@farmslot/protocol';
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
import { TMUX_SERVER_CWD, tmuxSessionCandidates } from '../core/tmux.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { forgetNodeLinkTmux, nodeLinkTmuxBinary } from '../fleet/node-link-tmux.js';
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
  beforeFallback?: () => Promise<void>,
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
          writeDirect: (text, s, onDisp) =>
            ptyKey ? writeLinkedPty(directKey, worker, text, s, onDisp) : Promise.resolve(false),
          sendFallback: async (text) => {
            await beforeFallback?.();
            await sendWorkerTerminalInput(worker, text, dispatched, seq);
          },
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

/** What a probe says about the chosen session. `unknown`: the probe itself failed. */
export type LinkedSessionState = 'live' | 'absent' | 'unknown';

/** Options shared by the direct tmux calls of a terminal subscribe. */
function linkedTmuxOptions(cwd: string): ExecOnSlotOptions {
  return {
    cwd,
    timeout: 5000,
    noRetry: true,
    nodeLinkLane: 'control',
    nodeLinkMode: 'ephemeral',
    // Match `openLinkedPty` (`environment: 'login'`) so TMUX_TMPDIR/server resolution agrees.
    environment: 'login',
  };
}

/**
 * Finds the slot's live tmux session with one `list-sessions` on the reserved control lane, however
 * many names the slot may use. The configured name wins, as it does for every other caller.
 */
export async function probeLinkedTmuxSession(
  slotId: string,
  vars: SlotVars,
  tmuxBinary: string,
  execArgv: ExecSlotArgv,
): Promise<{ session: string; state: LinkedSessionState }> {
  const { configured, candidates } = tmuxSessionCandidates(slotId, vars, await loadPoolConfigs());
  const listed = await execArgv(
    vars,
    [tmuxBinary, 'list-sessions', '-F', '#{session_name}'],
    linkedTmuxOptions(vars.remoteRepo),
  );
  // tmux exits 1 when no server runs: no session exists.
  if (listed.exitCode === 1) return { session: configured, state: 'absent' };
  if (listed.exitCode !== 0) return { session: configured, state: 'unknown' };
  const live = new Set(listed.stdout.split('\n'));
  const session = candidates.find((candidate) => live.has(candidate));
  return session === undefined
    ? { session: configured, state: 'absent' }
    : { session, state: 'live' };
}

/**
 * Lazy per-subscribe session probe for node-link slots: nothing reaches the node until local
 * run/context validation passed, so retired targets still return TERMINAL_TARGET_RETIRED while
 * the remote node is offline.
 */
export function createLinkedSessionProbe(
  machine: string,
  execArgv: ExecSlotArgv,
): {
  sessionState: () => LinkedSessionState;
  resolveSession: (slotId: string, vars: SlotVars) => Promise<string>;
} {
  let state: LinkedSessionState = 'unknown';
  return {
    sessionState: () => state,
    resolveSession: async (slotId, vars) => {
      const tmuxBinary = await nodeLinkTmuxBinary(machine);
      const probed = await probeLinkedTmuxSession(slotId, vars, tmuxBinary, execArgv);
      state = probed.state;
      return probed.session;
    },
  };
}

/** The name of the window tmux resolves `target` to. */
export function readLinkedWindowName(
  vars: SlotVars,
  tmuxBinary: string,
  target: string,
  execArgv: ExecSlotArgv,
): Promise<ExecResult> {
  return execArgv(
    vars,
    [tmuxBinary, 'display-message', '-p', '-t', target, '#{window_name}'],
    linkedTmuxOptions(vars.remoteRepo),
  );
}

/** Creates the slot's tmux session unless it exists. Creation keeps its durable receipt. */
export async function ensureLinkedTmuxSession(
  slotId: string,
  session: string,
  execArgv: ExecSlotArgv,
  options?: { cwd?: string; sessionState?: LinkedSessionState },
): Promise<{ ok: boolean; tmuxBinary: string }> {
  const vars = await loadSlotVars(slotId);
  const binary = await nodeLinkTmuxBinary(vars.machine);
  const ready = { ok: true, tmuxBinary: binary };
  if (options?.sessionState === 'live') return ready;
  const cwd = options?.cwd ?? vars.remoteRepo;
  const exists = () =>
    execArgv(vars, [binary, 'has-session', '-t', `=${session}`], linkedTmuxOptions(cwd));
  if (options?.sessionState !== 'absent') {
    const probe = await exists();
    if (probe.exitCode === 0) return ready;
    if (probe.exitCode !== 1) {
      forgetNodeLinkTmux(vars.machine);
      throw new Error(`Tmux session inspection failed: ${probe.stderr}`);
    }
  }
  const created = await execArgv(vars, [binary, 'new-session', '-d', '-s', session, '-c', cwd], {
    ...linkedTmuxOptions(TMUX_SERVER_CWD),
    nodeLinkMode: 'durable',
  });
  // Another subscribe may have created it since the probe.
  if (created.exitCode !== 0 && (await exists()).exitCode !== 0) {
    forgetNodeLinkTmux(vars.machine);
    throw new Error(`Tmux session creation failed: ${created.stderr}`);
  }
  return ready;
}

export interface VerifiedLinkedPty {
  key: string;
  nodeId: string;
  session: string;
  target: string;
  workerPaneId?: string;
}

/**
 * Checks a live linked PTY's local O(1) domain authority fence. Returns false only on expected
 * stale-authority or stale-socket codes so callers fall back to full validation; unexpected
 * errors continue to propagate.
 */
export async function isLinkedPtyAuthorityCurrent(
  assertCurrent?: () => void | Promise<void>,
): Promise<boolean> {
  if (!assertCurrent) return false;
  try {
    await assertCurrent();
    return true;
  } catch (error) {
    // Expected staleness means this attached PTY can no longer fast-path input;
    // callers fall back to full target validation and tmux.send.
    if (
      (error instanceof GatewayMethodError && error.code === 'STALE_AUTHORITY') ||
      (error instanceof NodeLinkFailure && error.code === 'STALE_SOCKET')
    ) {
      return false;
    }
    throw error;
  }
}

export function linkedPtyMatchesTarget(
  attached: { nodeId: string; session: string; target: string; workerPaneId?: string },
  machine: string,
  session: string,
  target: string,
): boolean {
  return (
    attached.nodeId === machine &&
    attached.session === session &&
    (attached.target === target || attached.workerPaneId === target)
  );
}

/**
 * Resolves an already-attached linked PTY if its local O(1) authority fence is still current,
 * avoiding a full `pool/` directory scan on every interactive keystroke.
 */
export async function resolveAttachedLinkedSlot(
  key: string,
): Promise<VerifiedLinkedPty | undefined> {
  if (!hasPty(key)) return undefined;
  const attached = getLinkedPtyTarget(key);
  if (!attached || !usesNodeLink(attached.nodeId)) return undefined;
  if (!(await isLinkedPtyAuthorityCurrent(attached.assertCurrent))) return undefined;
  return {
    key,
    nodeId: attached.nodeId,
    session: attached.session,
    target: attached.target,
    ...(attached.workerPaneId ? { workerPaneId: attached.workerPaneId } : {}),
  };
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
  verifiedAttached?: VerifiedLinkedPty,
): Promise<InputLanding | null> {
  if (!usesNodeLink(machine) || !hasPty(bareKey)) return null;
  if (verifiedAttached && verifiedAttached.key === bareKey && verifiedAttached.nodeId === machine) {
    if (!cleaned) return { typesOnce: true, write: () => undefined };
    const worker = {
      nodeId: machine,
      session: verifiedAttached.session,
      target: verifiedAttached.target,
    };
    return nodeLinkTerminalLanding(worker, cleaned, bareKey, bareKey, scrollScope);
  }
  const attached = getLinkedPtyTarget(bareKey);
  if (!attached || attached.nodeId !== machine) return null;
  if (attached.assertCurrent) {
    if (!(await isLinkedPtyAuthorityCurrent(attached.assertCurrent))) return null;
  } else {
    const vars = await loadSlotVars(slotId);
    if (vars.machine !== machine) return null;
    const configured = vars.session || slotId;
    const candidates = new Set(
      [configured, vars.session, slotId, path.basename(vars.remoteRepo)].filter(Boolean),
    );
    if (!candidates.has(attached.session)) return null;
  }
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
  verifiedAttached?: VerifiedLinkedPty;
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
    verifiedAttached,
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
      verifiedAttached,
    );
    if (bareLanding) return bareLanding;
  }
  const resolved = await resolveTarget();
  if (!cleaned) return { typesOnce: true, write: () => undefined };
  const worker = { nodeId: machine, session: resolved.session, target: resolved.target };
  let attachedReady = false;
  if (resolved.ptyKey) {
    if (verifiedAttached && verifiedAttached.key === resolved.ptyKey) {
      attachedReady = linkedPtyMatchesTarget(
        verifiedAttached,
        machine,
        resolved.session,
        resolved.target,
      );
    } else {
      const attached = getLinkedPtyTarget(resolved.ptyKey);
      attachedReady =
        attached !== undefined &&
        linkedPtyMatchesTarget(attached, machine, resolved.session, resolved.target) &&
        (await isLinkedPtyAuthorityCurrent(attached.assertCurrent));
    }
  }
  if (attachedReady) {
    return nodeLinkTerminalLanding(
      worker,
      cleaned,
      resolved.ptyKey,
      resolved.key,
      scrollScope,
      undefined,
      undefined,
      () => assertReady(resolved.target, resolved.session, resolved.role),
    );
  }
  await assertReady(resolved.target, resolved.session, resolved.role);
  return nodeLinkTerminalLanding(worker, cleaned, null, resolved.key, scrollScope);
}

export async function resolveLinkedSlotInputLanding(options: {
  slotId: string;
  bareSession?: boolean;
  bareKey: string;
  cleaned: string;
  scrollScope: string;
  resolveMachine: (slotId: string) => Promise<string | undefined>;
  resolveTarget: (attachedSession?: string) => Promise<{
    target: string;
    session: string;
    role?: AgentRole;
    key: string;
    ptyKey: string | null;
  }>;
  assertReady: (target: string, session: string, role?: AgentRole) => Promise<void>;
}): Promise<InputLanding | null> {
  const verifiedAttached = await resolveAttachedLinkedSlot(options.bareKey);
  const machine = verifiedAttached?.nodeId ?? (await options.resolveMachine(options.slotId));
  if (!machine || !usesNodeLink(machine)) return null;
  return linkedSlotInputLanding({
    slotId: options.slotId,
    machine,
    bareSession: options.bareSession,
    bareKey: options.bareKey,
    cleaned: options.cleaned,
    scrollScope: options.scrollScope,
    verifiedAttached,
    resolveTarget: () => options.resolveTarget(verifiedAttached?.session),
    assertReady: options.assertReady,
  });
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
