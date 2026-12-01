// methods/terminal.ts — terminal.subscribe/unsubscribe, terminal.send, terminal.snapshot, terminal.input, terminal.resize, terminal.reinit

import {
  AGENT_ROLES,
  type AgentRole,
  contextIdFor,
  isTerminalRunStatus,
  type SlotAgentTargetParams,
  stripClientTerminalReports,
  type TerminalData,
  type TerminalInputParams,
  type TerminalReinitParams,
  type TerminalResizeParams,
  type TerminalScrollParams,
  type TerminalScrollResult,
  type TerminalSendParams,
  type TerminalSnapshotParams,
  type TerminalSnapshotResult,
  type TerminalSubscribeParams,
} from '@farmslot/protocol';

import {
  resolveAgentTarget,
  selectAgentContext,
  TERMINAL_AGENT_STATUSES,
} from '../agents/contexts.js';
import { loadSlotVars } from '../core/config.js';
import { execArgvOnSlot, execFileArgv, execLocal, execOnSlot } from '../core/exec.js';
import { GatewayMethodError } from '../core/method-error.js';
import { readSlotRow } from '../core/state.js';
import {
  resolveTmuxSession,
  shellQuote,
  tmuxSendTextCommand,
  tmuxShellSnippet,
} from '../core/tmux.js';
import { getNode } from '../fleet/machine-registry.js';
import { inspectNodeLinkPrograms } from '../fleet/node-link.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { getSlotLocality } from '../fleet/node-rpc.js';
import { loadPoolConfigs } from '../fleet/state.js';
import { getRun } from '../runs/store.js';
import {
  hasPty,
  type PtyAttachOptions,
  type PtyDataHandler,
  reinitTmuxSession,
  resizePty,
  subscribePty,
  unsubscribePty,
  writePty,
} from '../runtime/pty-stream.js';
import {
  type InputLanding,
  runInputInOrder,
  tmuxInputRecordArgs,
  tmuxPaneInputRecord,
  writeSequencedInput,
} from '../runtime/terminal-input-sequence.js';
import {
  assertTmuxExitCopyModeResult,
  clearTerminalScrolled,
  clearTerminalScrolledScope,
  consumeTerminalScrolled,
  hasScrolledPanes,
  invalidateCleanAliasesForScrollScope,
  isAliasCleanForScrollScope,
  isUnknownNodeMethodError,
  markAliasCleanForScrollScope,
  markTerminalScrolled,
  parseResolvedPaneState,
  parseTerminalScrollRequest,
  parseTmuxScrollShellResult,
  reconcileScrolledPanes,
  remoteSshShellArgv,
  runScrollInOrder,
  type TerminalScrollOutcome,
  tmuxExitCopyModeShellCommand,
  tmuxResolvePaneIdShellCommand,
  tmuxScrollShellCommand,
} from '../runtime/terminal-scroll.js';
import { sendKeys, snapshot, subscribe, unsubscribe } from '../runtime/tmux-stream.js';
import {
  scrollWorkerTerminal,
  sendWorkerTerminalInput,
  workerNodeTypesInputOnce,
} from '../runtime/worker-terminal-stream.js';
import {
  exitWorkspaceCopyModeIfActive,
  isWorkspaceTerminal,
  resolveWorkspaceTerminal,
  scrollWorkspaceTerminal,
  workspacePaneInputRecord,
  workspaceTerminalKey,
  workspaceTerminalOperation,
  writeWorkspaceTerminalInput,
} from '../runtime/workspace-terminal.js';

import { terminalDataPayload } from './terminal-frame.js';

type EventEmitter = (event: string, payload: unknown) => void;
type HasPtyFn = (key: string) => boolean;

export function terminalKey(params: {
  slotId: string;
  runId?: string;
  role?: string;
  contextId?: string;
  target?: string;
}): string {
  if (isWorkspaceTerminal(params)) return workspaceTerminalKey(params.runId!);
  // 'primary' role uses bare slotId — same key as legacy (no dedicated window).
  // This prevents key collisions between legacy bare-slotId PTYs and new primary-role PTYs.
  if (params.contextId && params.contextId !== 'primary')
    return `${params.slotId}:${params.contextId}`;
  if (params.role && params.role !== 'primary') return `${params.slotId}:${params.role}`;
  return params.slotId;
}

const TERMINAL_KEY_ROLES = new Set<AgentRole>(AGENT_ROLES);

export function parseTerminalKey(key: string): {
  slotId: string;
  runId?: string;
  role?: AgentRole;
  contextId?: string;
} {
  if (key.startsWith('workspace:')) return { slotId: '', runId: key.slice('workspace:'.length) };
  const separator = key.indexOf(':');
  const slotId = separator === -1 ? key : key.slice(0, separator);
  const contextId = separator === -1 ? undefined : key.slice(separator + 1);
  if (!contextId) return { slotId };
  // 'primary' role uses bare slotId as key (see terminalKey) — treat 'slot:primary'
  // the same as bare 'slot' so the round-trip is consistent and exit events route
  // to the correct client identity lookup instead of falling into the broadcast path.
  if (contextId === 'primary') return { slotId };
  const role = TERMINAL_KEY_ROLES.has(contextId as AgentRole)
    ? (contextId as AgentRole)
    : undefined;
  return role ? { slotId, role, contextId: contextIdFor(role) } : { slotId, contextId };
}

export function terminalEventIdentity(params: {
  slotId: string;
  runId?: string | null;
  role?: AgentRole;
  contextId?: string | null;
}): { slotId: string; runId?: string; role?: AgentRole; contextId?: string } {
  return {
    slotId: params.slotId,
    ...(params.runId ? { runId: params.runId } : {}),
    ...(params.role ? { role: params.role } : {}),
    ...(params.contextId ? { contextId: params.contextId } : {}),
  };
}

export async function resolveTerminalKey(params: TerminalSubscribeParams): Promise<string> {
  if (isWorkspaceTerminal(params)) return (await resolveWorkspaceTerminal(params)).key;
  const resolved = await resolveAgentOrBareTarget(params.slotId, params);
  return terminalKey({ ...params, role: resolved.role, contextId: resolved.contextId });
}

export function selectPtyKey(
  slotId: string,
  resolvedKey: string,
  hasPtyForKey: HasPtyFn,
): string | null {
  if (hasPtyForKey(resolvedKey)) return resolvedKey;
  // resolvedKey === slotId is the bare-session signature: role/context-scoped resolutions
  // always include a suffix (see terminalKey()), so this predicate inadvertently IS the
  // bare-mode check. Role/context callers therefore never accidentally route into another
  // client's lingering bare PTY.
  if (resolvedKey === slotId && hasPtyForKey(slotId)) return slotId;
  return null;
}

// Resolve slotId -> repo dir for tmux session working directory
async function resolveRepoDir(slotId: string): Promise<string | undefined> {
  const pools = await loadPoolConfigs();
  for (const pool of pools) {
    for (const slot of pool.slots) {
      if (slot.id === slotId) return slot.repo;
    }
  }
  return undefined;
}

async function isInteractiveTargetReady(
  slotId: string,
  target: string,
  session: string,
): Promise<boolean> {
  if (target === session) return true;
  const vars = await loadSlotVars(slotId);
  // tmux resolves `session:missing-window` to the session's CURRENT window and
  // exits 0, so a bare probe cannot tell a live role window from a destroyed
  // one — that is how a reopen command got typed into the `worker` window after
  // dispatch's pane-died hook removed `dev`. Compare the window tmux actually
  // resolved against the one that was asked for.
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(`display-message -p -t ${shellQuote(target)} '#{window_name}' 2>/dev/null`),
    { timeout: 5000 },
  );
  if (result.exitCode !== 0) return false;
  const requestedWindow = requestedWindowName(target);
  if (!requestedWindow) return true;
  return result.stdout.trim() === requestedWindow;
}

/** The window name in a `session:window[.pane]` target, or null for a bare session/id target. */
export function requestedWindowName(target: string): string | null {
  if (/^[%@]\d+$/.test(target)) return null;
  const separator = target.indexOf(':');
  if (separator <= 0 || separator === target.length - 1) return null;
  const window = target.slice(separator + 1).split('.', 1)[0] ?? '';
  // A numeric window index is positional, not a name; tmux reports the name for
  // `#{window_name}`, so an index cannot be compared this way.
  if (!window || /^\d+$/.test(window)) return null;
  return window;
}

async function assertInteractiveTargetReady(
  slotId: string,
  target: string,
  session: string,
  role?: AgentRole,
  selector?: Parameters<typeof resolveAgentTarget>[1],
): Promise<void> {
  if (!(await isInteractiveTargetReady(slotId, target, session))) {
    throw unavailableTerminalTarget(target, role, selector);
  }
}

export function unavailableTerminalTarget(
  target: string,
  role?: AgentRole,
  selector?: Parameters<typeof resolveAgentTarget>[1],
): GatewayMethodError {
  const run = selector?.runId ? getRun(selector.runId) : null;
  if (selector?.runId && !run) {
    return new GatewayMethodError(
      'TERMINAL_TARGET_RETIRED',
      'The selected run is no longer available. Open the current slot terminal to continue.',
    );
  }
  const context = run ? selectAgentContext(run, selector) : null;
  if (
    run &&
    (isTerminalRunStatus(run.status) ||
      (context &&
        TERMINAL_AGENT_STATUSES.has(context.status) &&
        (context.status !== 'idle' || context.completedAt)))
  ) {
    return new GatewayMethodError(
      'TERMINAL_TARGET_RETIRED',
      'This worker has finished and its terminal is no longer available. View its saved history and artifacts, or open the current slot terminal.',
    );
  }
  const roleSuffix = role ? ` for role ${role}` : '';
  return new GatewayMethodError(
    'TERMINAL_TARGET_PENDING',
    `Worker terminal ${target}${roleSuffix} is not available yet; wait for that worker window to start and reopen the terminal.`,
  );
}

async function resolveBareSession(slotId: string): Promise<{ target: string; session: string }> {
  const vars = await loadSlotVars(slotId);
  // Strict: use the slot's canonical session name (pool `session` field) and let
  // reinit create it. Repo-path discovery can attach to unrelated sessions in the
  // same worktree (e.g. farmslot-demo-banner-ff2) and stream garbage status UI.
  const session = await resolveTmuxSession(slotId, vars, { strict: true });
  return { target: session, session };
}

// Unified routing for any terminal/tmux method that accepts a SlotAgentTargetParams. When
// `bareSession: true` the agent-context lookup is skipped — required for postmortem callers
// whose subscribe attached to the bare PTY but whose subsequent input/resize would
// otherwise resolve to the active blocked run's primary role and silently miss the bare PTY.
export async function resolveAgentOrBareTarget(
  slotId: string,
  params: { bareSession?: boolean } & Parameters<typeof resolveAgentTarget>[1],
): Promise<{
  target: string;
  session: string;
  role?: AgentRole;
  contextId?: string;
  /** Only ever set by the agent-context branch; bare sessions have no context to read it from. */
  runner?: string;
}> {
  if (params?.bareSession === true) return resolveBareSession(slotId);
  // An explicit run pin must never fall through to another run or the slot's current session.
  if (params?.runId && !getRun(params.runId)) {
    throw unavailableTerminalTarget(params?.target ?? slotId, params?.role, params);
  }
  try {
    return await resolveAgentTarget(slotId, params);
  } catch (error) {
    // A removed context is another missing terminal target, not a transport failure.
    if (error instanceof GatewayMethodError && error.code === 'AGENT_CONTEXT_UNAVAILABLE') {
      throw unavailableTerminalTarget(
        params?.contextId ?? params?.role ?? slotId,
        params?.role,
        params,
      );
    }
    throw error;
  }
}

export async function terminalSubscribe(
  params: TerminalSubscribeParams,
  emit: EventEmitter,
): Promise<{
  key: string;
  handler: (data: TerminalData) => void;
  ptyHandler?: PtyDataHandler;
  identity: ReturnType<typeof terminalEventIdentity>;
  /** The viewer joined a running PTY, which tmux will not redraw for it (see redrawPty). */
  joined?: boolean;
}> {
  if (isWorkspaceTerminal(params)) {
    const { run, key, session, sshTarget } = await resolveWorkspaceTerminal(params);
    await workspaceTerminalOperation(run, 'ensure');
    const identity = terminalEventIdentity({ slotId: '', runId: run.id });
    const payload = terminalDataPayload(identity);
    const ptyHandler: PtyDataHandler = (data) => emit('terminal.data', payload(data, Date.now()));
    const machine = run.reviewWorkspace!.machine;
    const { joined } = await subscribePty(
      key,
      session,
      ptyHandler,
      params.cols,
      params.rows,
      usesNodeLink(machine)
        ? {
            nodeId: machine,
            assertCurrent: async () => {
              const current = await resolveWorkspaceTerminal(params);
              if (
                current.run.reviewWorkspace?.workspaceId !== run.reviewWorkspace?.workspaceId ||
                current.session !== session
              )
                throw new GatewayMethodError(
                  'STALE_AUTHORITY',
                  'Review workspace terminal changed',
                );
            },
          }
        : { sshTarget },
    );
    emit('terminal.mode', {
      ...identity,
      mode: 'pty',
      inputDelivery: usesNodeLink(machine) ? 'pane' : 'pty',
    });
    return { key, handler: (_data: TerminalData) => {}, ptyHandler, identity, joined };
  }
  // Bare-session mode skips agent-context resolution so a postmortem viewer can attach
  // to the slot's tmux session even after a blocked run's role pane is gone.
  const bare = params.bareSession === true;
  const resolved = await resolveAgentOrBareTarget(params.slotId, params);
  const target = resolved.target;
  // In bare mode the original run/role/contextId are intentionally dropped: the postmortem
  // attaches to the slot's session, not the (gone) role pane. Threading runId through would
  // route exit events to subscribers of a still-active later run reusing the same id.
  const role = bare ? undefined : resolved.role;
  const contextId = bare ? undefined : resolved.contextId;
  const key = terminalKey({ ...params, role, contextId });
  const eventIdentity = terminalEventIdentity({
    slotId: params.slotId,
    runId: bare ? undefined : params.runId,
    role,
    contextId,
  });
  const { isLocal: local, sshTarget, machine } = await getSlotLocality(params.slotId);
  console.log(
    `[terminal] subscribe slot=${params.slotId} role=${role ?? '-'} bare=${bare} target=${target} interactive=${params.interactive} local=${local} ssh=${sshTarget || 'none'} cols=${params.cols} rows=${params.rows}`,
  );

  // Interactive PTY mode — local or remote via SSH
  if (params.interactive) {
    // Ensure the base tmux session exists before attaching to a role/window target.
    const repoDir = await resolveRepoDir(params.slotId);
    if (usesNodeLink(machine))
      await ensureLinkedTmuxSession(params.slotId, resolved.session, repoDir);
    else await reinitTmuxSession(resolved.session, repoDir, sshTarget);
    await assertInteractiveTargetReady(params.slotId, target, resolved.session, role, params);

    const payload = terminalDataPayload(eventIdentity);
    const ptyHandler: PtyDataHandler = (data: string) => {
      emit('terminal.data', payload(data, Date.now()));
    };
    const ptyOpts: PtyAttachOptions = {};
    if (usesNodeLink(machine)) {
      const row = await readSlotRow(params.slotId);
      const fence = terminalSlotFence(row);
      const runId = typeof row?.current_run_id === 'string' ? row.current_run_id : undefined;
      ptyOpts.nodeId = machine;
      if (runId && typeof row?.slot_epoch === 'number')
        ptyOpts.lease = {
          runId,
          contextId: contextId ?? 'primary',
          leaseId: `workspace:${params.slotId}:${row.slot_epoch}`,
          generation: String(row.slot_epoch),
        };
      ptyOpts.assertCurrent = async () => {
        if (terminalSlotFence(await readSlotRow(params.slotId)) !== fence)
          throw new GatewayMethodError('STALE_AUTHORITY', 'Terminal slot lease changed');
        const current = await resolveAgentOrBareTarget(params.slotId, params);
        if (current.session !== resolved.session || current.target !== target)
          throw new GatewayMethodError('STALE_AUTHORITY', 'Terminal execution target changed');
      };
    } else if (sshTarget) ptyOpts.sshTarget = sshTarget;
    if (target !== resolved.session) ptyOpts.selectTarget = target;
    const { joined } = await subscribePty(
      key,
      resolved.session,
      ptyHandler,
      params.cols,
      params.rows,
      ptyOpts,
    );
    emit('terminal.mode', {
      ...eventIdentity,
      mode: 'pty',
      inputDelivery: usesNodeLink(machine) ? 'pane' : 'pty',
    });

    const handler = (_data: TerminalData) => {};
    return { key, handler, ptyHandler, identity: eventIdentity, joined };
  }

  // Polling fallback (non-interactive only)
  console.log(`[terminal] falling back to poll mode for slot=${params.slotId}`);
  const handler = (data: TerminalData) => {
    emit('terminal.data', { ...data, ...eventIdentity });
  };
  subscribe(key, params.slotId, target, handler);
  emit('terminal.mode', { ...eventIdentity, mode: 'poll', inputDelivery: 'pane' });

  const lines = await snapshot(params.slotId, target, 200);
  if (lines.length > 0) {
    emit('terminal.data', {
      ...eventIdentity,
      data: lines.join('\n'),
      timestamp: Date.now(),
    });
  }

  return { key, handler, identity: eventIdentity };
}

export async function terminalUnsubscribe(
  params: TerminalSubscribeParams,
  handler: (data: TerminalData) => void,
  ptyHandler?: PtyDataHandler,
): Promise<void> {
  let key = terminalKey(params);
  try {
    key = await resolveTerminalKey(params);
  } catch (err) {
    // Fall back to the raw key; the session may already have been torn down.
    console.warn(
      `[terminal] failed to resolve unsubscribe key for ${params.slotId}: ${(err as Error).message}`,
    );
  }
  console.log(
    `[terminal] unsubscribe slot=${params.slotId} key=${key} hasPtyHandler=${!!ptyHandler}`,
  );
  if (ptyHandler) {
    unsubscribePty(key, ptyHandler);
  }
  unsubscribe(key, handler);
}

// Resolve slotId -> machine name
async function resolveMachine(slotId: string): Promise<string | undefined> {
  const pools = await loadPoolConfigs();
  for (const pool of pools) {
    for (const slot of pool.slots) {
      if (slot.id === slotId) return pool.machine;
    }
  }
  return undefined;
}

export async function terminalInput(
  params: TerminalInputParams,
  assertAccess?: () => Promise<void>,
): Promise<void> {
  // Reserve order before resolving a selector. Different role/context selectors can
  // resolve to the same pane, so all input for the owning slot session shares a key.
  const key = isWorkspaceTerminal(params)
    ? workspaceTerminalKey(params.runId!)
    : `slot:${params.slotId}`;
  await runInputInOrder(key, async () => {
    await assertAccess?.();
    await writeSequencedInput(key, params.seq, () => terminalInputLanding(params));
  });
}

async function terminalInputLanding(params: TerminalInputParams): Promise<InputLanding> {
  if (isWorkspaceTerminal(params)) {
    const { key, run, session } = await resolveWorkspaceTerminal(params);
    const machine = run.reviewWorkspace!.machine;
    const worker = { nodeId: machine, session, target: session };
    if (usesNodeLink(machine)) {
      const cleaned = stripClientTerminalReports(params.data);
      if (!cleaned) return { typesOnce: true, write: () => undefined };
      return {
        typesOnce: workerNodeTypesInputOnce(worker),
        write: (dispatched, seq) =>
          writeWorkspaceTerminalInput(run, cleaned, () =>
            sendWorkerTerminalInput(worker, cleaned, dispatched, seq),
          ),
      };
    }
    const scrollScope = workspaceScrollScope(run.id);
    const landing: InputLanding = {
      record: workspacePaneInputRecord(run, session),
      write: () => {
        if (!hasPty(key)) throw new Error('Open the worktree terminal before typing');
        writePty(key, params.data);
      },
    };
    return {
      ...landing,
      write: async (dispatched, seq) => {
        // Serialize with workspace scrolling so an in-flight scroll cannot interleave
        // copy-mode cancel/clear or leave a newer scroll marker cleared.
        await runScrollInOrder(key, async () => {
          if (!hasPty(key)) throw new Error('Open the worktree terminal before typing');
          // Exit copy-mode BEFORE writeWorkspaceTerminalInput reserves any follow-up admission,
          // so a failed cancellation never leaves a stranded reservation.
          if (hasScrolledPanes(scrollScope)) {
            await exitWorkspaceCopyModeIfActive(run, session);
            clearTerminalScrolledScope(scrollScope);
          }
          await writeWorkspaceTerminalInput(run, params.data, () => landing.write(dispatched, seq));
        });
      },
    };
  }
  const resolved = await resolveAgentOrBareTarget(params.slotId, params);
  const key = terminalKey({ ...params, role: resolved.role, contextId: resolved.contextId });
  const machine = await resolveMachine(params.slotId);
  if (machine && usesNodeLink(machine)) {
    const cleaned = stripClientTerminalReports(params.data);
    if (!cleaned) return { typesOnce: true, write: () => undefined };
    await assertInteractiveTargetReady(
      params.slotId,
      resolved.target,
      resolved.session,
      resolved.role,
      params,
    );
    const worker = { nodeId: machine, session: resolved.session, target: resolved.target };
    return {
      typesOnce: workerNodeTypesInputOnce(worker),
      write: (dispatched, seq) => sendWorkerTerminalInput(worker, cleaned, dispatched, seq),
    };
  }
  // The slot pane keeps its own record of typed input, read and written on the slot's host.
  const record = tmuxPaneInputRecord(resolved.target, async (command) =>
    execOnSlot(await loadSlotVars(params.slotId), command, { timeout: 5_000, noRetry: true }),
  );
  // PTY mode: write directly to local/SSH pty
  const scrollScope = slotScrollScope(params.slotId);
  const ptyKey = selectPtyKey(params.slotId, key, hasPty);
  if (ptyKey) {
    return {
      write: async () => {
        await runScrollInOrder(scrollScope, async () => {
          if (hasScrolledPanes(scrollScope)) {
            const isStablePaneId = /^%\d+$/u.test(resolved.target);
            if (!isStablePaneId && (params.data.includes('\x02') || params.data.includes('\x01'))) {
              invalidateCleanAliasesForScrollScope(scrollScope);
            }
            if (isStablePaneId || !isAliasCleanForScrollScope(scrollScope, resolved.target)) {
              let paneId = resolved.target;
              if (!isStablePaneId) {
                const resolvedState = parseResolvedPaneState(
                  await execSlotPtyShell(
                    params.slotId,
                    tmuxResolvePaneIdShellCommand(resolved.target),
                  ),
                  resolved.target,
                );
                paneId = resolvedState.paneId;
                if (resolvedState.inModePaneIds) {
                  reconcileScrolledPanes(scrollScope, resolvedState.inModePaneIds);
                }
              }
              const matchedPane = consumeTerminalScrolled(scrollScope, paneId);
              const matchedAlias =
                !matchedPane && paneId !== resolved.target
                  ? consumeTerminalScrolled(scrollScope, resolved.target)
                  : false;
              if (matchedPane || matchedAlias) {
                try {
                  const exitResult = await execSlotPtyShell(
                    params.slotId,
                    tmuxExitCopyModeShellCommand(paneId),
                  );
                  assertTmuxExitCopyModeResult(exitResult, paneId);
                } catch (error) {
                  markTerminalScrolled(scrollScope, matchedPane ? paneId : resolved.target);
                  throw error;
                }
              } else if (!isStablePaneId && hasScrolledPanes(scrollScope)) {
                markAliasCleanForScrollScope(scrollScope, resolved.target);
              }
            }
          }
          writePty(ptyKey, params.data);
        });
      },
      record,
    };
  }
  // Poll mode (remote): send via agent tmux.send
  const cleaned = stripClientTerminalReports(params.data);
  if (!cleaned) return { typesOnce: true, write: () => undefined };
  return {
    record,
    recordsOnWrite: true,
    write: async (dispatched, seq) => {
      await assertInteractiveTargetReady(
        params.slotId,
        resolved.target,
        resolved.session,
        resolved.role,
        params,
      );
      const machine = await resolveMachine(params.slotId);
      if (!machine || !getNode(machine))
        throw new Error(`No PTY or agent available for slot ${params.slotId}`);
      // Raw input can contain a whole buffered word such as "Up" or "Enter".
      // Reuse the literal text path so tmux never interprets it as a named key.
      dispatched();
      const wasScrolled = hasScrolledPanes(scrollScope);
      let consumedPane: string | null = null;
      if (wasScrolled) {
        const isStablePaneId = /^%\d+$/u.test(resolved.target);
        if (isStablePaneId || !isAliasCleanForScrollScope(scrollScope, resolved.target)) {
          let paneId = resolved.target;
          if (!isStablePaneId) {
            const resolvedState = parseResolvedPaneState(
              await execOnSlot(
                await loadSlotVars(params.slotId),
                tmuxResolvePaneIdShellCommand(resolved.target),
                { timeout: 5_000, noRetry: true },
              ),
              resolved.target,
            );
            paneId = resolvedState.paneId;
            if (resolvedState.inModePaneIds) {
              reconcileScrolledPanes(scrollScope, resolvedState.inModePaneIds);
            }
          }
          if (consumeTerminalScrolled(scrollScope, paneId)) consumedPane = paneId;
          else if (
            paneId !== resolved.target &&
            consumeTerminalScrolled(scrollScope, resolved.target)
          )
            consumedPane = resolved.target;
          else if (!isStablePaneId && hasScrolledPanes(scrollScope))
            markAliasCleanForScrollScope(scrollScope, resolved.target);
        }
      }
      if (!seq) {
        if (consumedPane) {
          try {
            const exitResult = await execOnSlot(
              await loadSlotVars(params.slotId),
              tmuxExitCopyModeShellCommand(consumedPane),
              { timeout: 5_000, noRetry: true },
            );
            assertTmuxExitCopyModeResult(exitResult, consumedPane);
          } catch (error) {
            markTerminalScrolled(scrollScope, consumedPane);
            throw error;
          }
        }
        await sendKeys(params.slotId, resolved.target, cleaned, false, undefined, {
          noRetry: true,
        });
        return;
      }
      // The slot host records the batch in the same command that types it, so a reply lost
      // after typing still leaves the record for the resend to find.
      const result = await execOnSlot(
        await loadSlotVars(params.slotId),
        [
          ...(consumedPane ? [tmuxExitCopyModeShellCommand(consumedPane)] : []),
          tmuxSendTextCommand(resolved.target, cleaned, { typeFailureExitCode: 1 }),
          `"$TMUX_BIN" ${tmuxInputRecordArgs(resolved.target, seq)} || echo "${NOT_RECORDED}" >&2`,
        ].join('\n'),
        { timeout: 5_000, noRetry: true },
      );
      if (result.exitCode !== 0) {
        if (consumedPane) markTerminalScrolled(scrollScope, consumedPane);
        throw new Error(
          `tmux send-keys to ${resolved.target} failed: ${result.stderr?.trim() || result.stdout?.trim() || `exit ${result.exitCode}`}`,
        );
      }
      if (result.stderr?.includes(NOT_RECORDED))
        console.warn(`[terminal-input] slot:${params.slotId}: ${NOT_RECORDED}`);
    },
  };
}

const NOT_RECORDED = 'typed but not recorded on the pane';

function slotScrollScope(slotId: string): string {
  return `slot:${slotId}`;
}

function workspaceScrollScope(runId: string): string {
  return `workspace:${runId}`;
}

/** Runs a direct-PTY copy-mode helper directly over SSH (or locally), independent of the node daemon. */
async function execSlotPtyShell(slotId: string, command: string) {
  const { sshTarget } = await getSlotLocality(slotId);
  return sshTarget
    ? execFileArgv(remoteSshShellArgv(sshTarget, command), { timeout: 5_000 })
    : execLocal(command, { timeout: 5_000 });
}

/** Scrolls a slot or review-workspace tmux pane natively via copy-mode without injecting keys. */
export async function terminalScroll(params: TerminalScrollParams): Promise<TerminalScrollResult> {
  const { direction, lines } = parseTerminalScrollRequest(params ?? {});
  const targetParams: SlotAgentTargetParams = {
    ...(params ?? {}),
    slotId: params?.slotId ?? '',
  };
  if (!isWorkspaceTerminal(targetParams) && !targetParams.slotId) {
    throw new GatewayMethodError('INVALID_PARAMS', 'slotId or runId is required');
  }
  const key = isWorkspaceTerminal(targetParams)
    ? workspaceTerminalKey(targetParams.runId!)
    : `slot:${targetParams.slotId}`;
  return runScrollInOrder(key, async () => {
    let outcome: TerminalScrollOutcome;
    let scrollScope: string;
    let fallbackPaneKey: string;
    if (isWorkspaceTerminal(targetParams)) {
      const { run, session } = await resolveWorkspaceTerminal(targetParams);
      scrollScope = workspaceScrollScope(run.id);
      fallbackPaneKey = session;
      outcome = await scrollWorkspaceTerminal(run, session, direction, lines);
    } else {
      const resolved = await resolveAgentOrBareTarget(targetParams.slotId, targetParams);
      await assertInteractiveTargetReady(
        targetParams.slotId,
        resolved.target,
        resolved.session,
        resolved.role,
        targetParams,
      );
      scrollScope = slotScrollScope(targetParams.slotId);
      fallbackPaneKey = resolved.target;
      const machine = await resolveMachine(targetParams.slotId);
      if (machine && getNode(machine)) {
        try {
          outcome = await scrollWorkerTerminal(
            { nodeId: machine, session: resolved.session, target: resolved.target },
            direction,
            lines,
          );
        } catch (error) {
          if (!isUnknownNodeMethodError(error)) throw error;
          const result = await execOnSlot(
            await loadSlotVars(targetParams.slotId),
            tmuxScrollShellCommand(resolved.target, direction, lines),
            { timeout: 5_000, noRetry: true },
          );
          outcome = parseTmuxScrollShellResult(result, resolved.target);
        }
      } else {
        const result = await execOnSlot(
          await loadSlotVars(targetParams.slotId),
          tmuxScrollShellCommand(resolved.target, direction, lines),
          { timeout: 5_000, noRetry: true },
        );
        outcome = parseTmuxScrollShellResult(result, resolved.target);
      }
    }
    const paneKey = outcome.paneId ?? fallbackPaneKey;
    if (direction === 'up' && outcome.scrolled) markTerminalScrolled(scrollScope, paneKey);
    else if (direction === 'down' && !outcome.scrolled) clearTerminalScrolled(scrollScope, paneKey);
    return { scrolled: outcome.scrolled };
  });
}

/** Resizes the viewer's PTY and returns its key, or undefined when no PTY is attached. */
export async function terminalResize(params: TerminalResizeParams): Promise<string | undefined> {
  if (isWorkspaceTerminal(params)) {
    const { key } = await resolveWorkspaceTerminal(params);
    if (!hasPty(key)) return undefined;
    await resizePty(key, params.cols, params.rows);
    return key;
  }
  const resolved = await resolveAgentOrBareTarget(params.slotId, params);
  const key = terminalKey({ ...params, role: resolved.role, contextId: resolved.contextId });
  const ptyKey = selectPtyKey(params.slotId, key, hasPty);
  if (ptyKey) await resizePty(ptyKey, params.cols, params.rows);
  return ptyKey ?? undefined;
}

export async function terminalReinit(
  params: TerminalReinitParams,
): Promise<{ reinitialized: boolean }> {
  if (isWorkspaceTerminal(params)) {
    const { run } = await resolveWorkspaceTerminal(params);
    clearTerminalScrolledScope(workspaceScrollScope(run.id));
    await workspaceTerminalOperation(run, 'ensure');
    return { reinitialized: true };
  }
  const resolved = await resolveAgentOrBareTarget(params.slotId, params);
  clearTerminalScrolledScope(slotScrollScope(params.slotId));
  const session = resolved.session;
  const repoDir = await resolveRepoDir(params.slotId);
  const { sshTarget, machine } = await getSlotLocality(params.slotId);
  console.log(
    `[terminal] reinit slot=${params.slotId} session=${session} repoDir=${repoDir} ssh=${sshTarget || 'local'}`,
  );
  const ok = usesNodeLink(machine)
    ? await ensureLinkedTmuxSession(params.slotId, session, repoDir)
    : await reinitTmuxSession(session, repoDir, sshTarget);
  return { reinitialized: ok };
}

export async function terminalSend(
  params: TerminalSendParams,
  emit: EventEmitter = () => {},
): Promise<{ operatorMessageId: string; delivery: 'confirmed' | 'queued' } | void> {
  if (isWorkspaceTerminal(params)) {
    const { run } = await resolveWorkspaceTerminal(params);
    await workspaceTerminalOperation(run, 'send', {
      text: params.text,
      enter: params.enter ?? true,
    });
    return;
  }
  const { operatorMessage } = await import('./run/operator-message.js');
  const message = await operatorMessage(params, emit);
  if (message) return message;
  const resolved = await resolveAgentOrBareTarget(params.slotId, params);
  if ((params.enter ?? true) && params.bareSession !== true && !resolved.runner) {
    throw new Error(
      `Cannot send semantic input to ${resolved.target}: the owning runner context is unavailable`,
    );
  }
  await assertInteractiveTargetReady(
    params.slotId,
    resolved.target,
    resolved.session,
    resolved.role,
    params,
  );
  await sendKeys(
    params.slotId,
    resolved.target,
    params.text,
    params.enter ?? true,
    resolved.runner,
  );
}

export async function terminalSnapshot(
  params: TerminalSnapshotParams,
): Promise<TerminalSnapshotResult> {
  if (isWorkspaceTerminal(params)) {
    const { run } = await resolveWorkspaceTerminal(params);
    const lines = await workspaceTerminalOperation(run, 'snapshot', { lines: params.lines ?? 200 });
    return { slotId: '', lines, timestamp: Date.now() };
  }
  const resolved = await resolveAgentOrBareTarget(params.slotId, params);
  if (!(await isInteractiveTargetReady(params.slotId, resolved.target, resolved.session))) {
    return {
      slotId: params.slotId,
      role: resolved.role,
      contextId: resolved.contextId,
      lines: [],
      timestamp: Date.now(),
    };
  }
  const lines = await snapshot(params.slotId, resolved.target, params.lines ?? 200);
  return {
    slotId: params.slotId,
    role: resolved.role,
    contextId: resolved.contextId,
    lines,
    timestamp: Date.now(),
  };
}

async function ensureLinkedTmuxSession(
  slotId: string,
  session: string,
  cwd?: string,
): Promise<boolean> {
  const vars = await loadSlotVars(slotId);
  const binary = (await inspectNodeLinkPrograms(vars.machine, ['tmux'])).paths.tmux;
  if (!binary) throw new Error('Tmux is unavailable on this node');
  const options = { cwd: cwd ?? vars.remoteRepo, timeout: 5000, noRetry: true };
  const exists = await execArgvOnSlot(vars, [binary, 'has-session', '-t', `=${session}`], options);
  if (exists.exitCode === 0) return true;
  if (exists.exitCode !== 1) throw new Error(`Tmux session inspection failed: ${exists.stderr}`);
  const created = await execArgvOnSlot(
    vars,
    [binary, 'new-session', '-d', '-s', session, '-c', options.cwd],
    options,
  );
  if (created.exitCode !== 0) throw new Error(`Tmux session creation failed: ${created.stderr}`);
  return true;
}

function terminalSlotFence(row: Readonly<Record<string, unknown>> | null): string {
  return JSON.stringify([
    row?.slot_epoch,
    row?.current_run_id ?? null,
    row?.handoff_run_id ?? null,
    row?.cleanup_run_id ?? null,
  ]);
}
