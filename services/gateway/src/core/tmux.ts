import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type { ExecResult } from '@farmslot/protocol';

import { blindLaunchScript } from '../evals/blind-launch-shell.js';
import { loadPoolConfigs } from '../fleet/state.js';

import { loadSlotVars } from './config.js';
import { execOnSlot } from './exec.js';
import { splitTmuxFields, tmuxFieldFormat } from './tmux-fields.js';
import { resolveRemoteLaunchCommand, writeTmuxLaunchScript } from './tmux-launch-script.js';
import { TMUX_SERVER_CWD, tmuxShellSnippet } from './tmux-snippet.js';

// Remote node RPC under load often exceeds 3s. Discovery is runner-agnostic
// (Claude/Codex/Grok/Cursor all call resolveTmuxSession). A timeout must miss
// and fall back to the configured session, not fail the pipeline.
const TMUX_DISCOVERY_TIMEOUT_MS = 15_000;

/** Passive slot infrastructure, never an agent window. */
export const DEVSERVER_LOG_WINDOW_NAME = 'devserver-log';

// The field contract lives in a leaf module so a test fixture can reach for the
// separator without loading this module (and its exec import) ahead of its mock.
export { splitTmuxFields, TMUX_FIELD_SEPARATOR, tmuxFieldFormat } from './tmux-fields.js';
export { TMUX_SERVER_CWD, tmuxShellScript, tmuxShellSnippet } from './tmux-snippet.js';

export function tmuxDiscoveryFailedResult(err: unknown): ExecResult | null {
  const message = err instanceof Error ? err.message : String(err);
  if (
    /timeout after \d+ms/i.test(message) ||
    /WebSocket not open/i.test(message) ||
    /No node connected for machine /i.test(message)
  ) {
    return { stdout: '', stderr: message, exitCode: 124 };
  }
  return null;
}

/** `has-session` 124 is a transport miss, not "this name is absent". Stop walking aliases. */
export function tmuxSessionProbeShouldKeepConfigured(exitCode: number): boolean {
  return exitCode === 124;
}

/** Pane/window queries must not treat a timeout as "missing". */
export function throwIfTmuxQueryTimedOut(result: ExecResult, context: string): void {
  if (result.exitCode !== 124) return;
  throw new Error(`tmux ${context} timed out: ${result.stderr || 'exit 124'}`);
}

async function execTmuxDiscovery(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  cmd: string,
): Promise<ExecResult> {
  try {
    return await execOnSlot(vars, cmd, { timeout: TMUX_DISCOVERY_TIMEOUT_MS });
  } catch (err) {
    const mapped = tmuxDiscoveryFailedResult(err);
    if (mapped) return mapped;
    throw err;
  }
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Operator-pasteable attach line for one agent pane. `=session` disables tmux
 * prefix matching so `mm-1` never attaches to `mm-10`. When the role window is
 * known the window is selected in the same command, otherwise the operator
 * lands on whatever window the session last had focused.
 */
export function tmuxAttachCommandForTarget(
  session: string,
  windowTarget?: string | null,
  client?: readonly string[],
): string {
  const executable = client ? client.map(shellQuote).join(' ') : 'tmux';
  const attach = `${executable} attach -t ${shellQuote(`=${session}`)}`;
  const target = windowTarget?.trim();
  if (!target || target === session) return attach;
  // `%N` and `session:window.N` address a pane. Select its window and pane:
  // selecting only the pane leaves an inactive window off screen, while
  // selecting only the window can land on another pane in a split.
  if (/^%\d+$|\.\d+$/.test(target)) {
    return [
      `${executable} select-window -t ${shellQuote(target)}`,
      `select-pane -t ${shellQuote(target)}`,
      `attach -t ${shellQuote(`=${session}`)}`,
    ].join(' \\; ');
  }
  return `${executable} select-window -t ${shellQuote(target)} \\; attach -t ${shellQuote(`=${session}`)}`;
}

/** Check the exact session-scoped pane and attach in the same tmux command queue. */
export function tmuxVerifiedWorkerAttachArgs(target: string, paneId: string): string[] {
  const session = /^=(.+):\d+\.\d+$/.exec(target)?.[1];
  if (!session || !/^%\d+$/.test(paneId))
    throw new Error('Worker attachment requires an exact tmux target and stable pane ID');
  // Even an exact target can fall back to a matching client TTY in tmux.
  const expectedSession = session.replace(/[#,}]/g, '#$&');
  return [
    'if-shell',
    '-F',
    '-t',
    target,
    `#{&&:#{==:#{session_name},${expectedSession}},#{==:#{pane_id},${paneId}}}`,
    `attach-session -t ${shellQuote(target)}`,
    "display-message -p 'Worker pane changed before attachment'",
  ];
}

/** Names must match exactly: dev must never resolve to devserver-log. */
export function exactTmuxWindowTarget(session: string, window: string): string {
  return `=${session}:=${window}`;
}

export function buildDispatchRoleShellCommand(remoteRepo: string): string {
  return [
    `cd ${shellQuote(remoteRepo)}`,
    // Managed role windows must never pause on Oh My Zsh's interactive update
    // question after a runner exits. The operator can still update zsh outside
    // Farmslot; this only disables the prompt in lifecycle-owned shells.
    'export DISABLE_AUTO_UPDATE=true',
    'shell="${SHELL:-}"',
    'if [ -z "$shell" ]; then shell="$(dscl . -read "/Users/$(id -un)" UserShell 2>/dev/null | awk \'{print $2}\')"; fi',
    'if [ -z "$shell" ]; then shell="$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7)"; fi',
    'exec "${shell:-/bin/sh}"',
  ].join(' && ');
}

const pasteQueues = new Map<string, Promise<void>>();

function checkPasteResult(result: ExecResult, operation: string): void {
  if (result.exitCode !== 0) {
    throw new Error(
      `tmux ${operation} failed: ${result.stderr?.trim() || result.stdout?.trim() || `exit ${result.exitCode}`}`,
    );
  }
}

export async function pasteTmuxText(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  text: string,
  options: {
    submitKey?: 'Enter' | 'C-m';
    execute?: typeof execOnSlot;
    /** Authorize each input against the resolved pane; metadata and cleanup use execute. */
    executeInput?: (paneId: string, command: string) => Promise<ExecResult>;
  } = {},
): Promise<void> {
  const execute = options.execute ?? execOnSlot;
  const deadline = Date.now() + 20_000;
  const command = (body: string) => execute(vars, tmuxShellSnippet(body), { timeout: 5000 });
  const resolved = await command(`display-message -p -t ${shellQuote(target)} '#{pane_id}'`);
  checkPasteResult(resolved, `resolve pane ${target}`);
  const pane = resolved.stdout.trim();
  if (!/^%\d+$/u.test(pane)) throw new Error(`tmux target ${target} did not resolve to one pane`);
  const input = (body: string) =>
    options.executeInput ? options.executeInput(pane, tmuxShellSnippet(body)) : command(body);
  const key = JSON.stringify([vars.machine, pane]);
  const previous = pasteQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  pasteQueues.set(key, current);
  await previous;
  const bufferName = `farmslot-paste-${randomUUID()}`;
  let bufferMayExist = false;
  try {
    if (Date.now() >= deadline)
      throw new Error(`tmux paste to ${target} timed out before delivery`);
    if (text) {
      bufferMayExist = true;
      const write = await command(`set-buffer -b ${shellQuote(bufferName)} -- ${shellQuote(text)}`);
      checkPasteResult(write, `set-buffer for ${pane}`);
      const paste = await input(
        `paste-buffer -d -p -b ${shellQuote(bufferName)} -t ${shellQuote(pane)}`,
      );
      checkPasteResult(paste, `paste-buffer to ${pane}`);
      bufferMayExist = false;
    }
    if (options.submitKey) {
      const submit = await input(`send-keys -t ${shellQuote(pane)} ${options.submitKey}`);
      checkPasteResult(submit, `submit to ${pane}`);
    }
  } catch (failure) {
    if (bufferMayExist) {
      try {
        const cleanup = await command(`delete-buffer -b ${shellQuote(bufferName)}`);
        if (cleanup.exitCode !== 0) {
          const remaining = await command("list-buffers -F '#{buffer_name}'");
          checkPasteResult(remaining, 'inspect paste buffer cleanup');
          if (remaining.stdout.split('\n').includes(bufferName)) {
            checkPasteResult(cleanup, `delete-buffer ${bufferName}`);
          }
        }
      } catch (cleanupFailure) {
        throw new AggregateError(
          [failure, cleanupFailure],
          `tmux paste to ${pane} failed and buffer cleanup failed`,
        );
      }
    }
    throw failure;
  } finally {
    release();
    if (pasteQueues.get(key) === current) pasteQueues.delete(key);
  }
}

export function parseTmuxKeys(keys: string): string[] {
  return keys.trim().split(/\s+/).filter(Boolean);
}

export function tmuxSendTextCommand(
  target: string,
  text: string,
  opts?: {
    enter?: boolean;
    submitKey?: 'Enter' | 'C-m';
    /** Opt-in gap between literal text and submit for TUIs with paste-burst detection. */
    submitDelayMs?: number;
    suffix?: string;
    typeFailureExitCode?: number;
  },
): string {
  const submitDelayMs = opts?.submitDelayMs ?? 0;
  if (!Number.isInteger(submitDelayMs) || submitDelayMs < 0 || submitDelayMs > 1_000) {
    throw new Error(
      `tmux submitDelayMs must be an integer between 0 and 1000 (got ${submitDelayMs})`,
    );
  }
  const suffix = opts?.suffix ? ` ${opts.suffix}` : '';
  const typeCommand = tmuxShellSnippet(
    `send-keys -t ${shellQuote(target)} -l ${shellQuote(text)}${suffix}`,
  );
  const commands = [
    opts?.typeFailureExitCode === undefined
      ? typeCommand
      : `${typeCommand} || exit ${opts.typeFailureExitCode}`,
  ];
  if (opts?.enter) {
    if (submitDelayMs > 0) commands.push(`sleep ${submitDelayMs / 1_000}`);
    commands.push(
      tmuxShellSnippet(`send-keys -t ${shellQuote(target)} ${opts.submitKey ?? 'Enter'}${suffix}`),
    );
  }
  return commands.join('\n');
}

export function selectResolvedTmuxSession(configured: string, candidateSessions: string[]): string {
  const unique = Array.from(new Set(candidateSessions.filter(Boolean)));
  return unique.length === 1 ? unique[0] : configured;
}

export interface ResolveTmuxSessionOpts {
  /** Skip the path-based fallback scan. Use when cross-slot contamination must be avoided (e.g. agent detection). */
  strict?: boolean;
}

/** Session names a slot may run under, in lookup order, and the pool's configured one. */
export function tmuxSessionCandidates(
  slotId: string,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  pools: Awaited<ReturnType<typeof loadPoolConfigs>>,
): { configured: string; candidates: string[] } {
  let configured = vars.session || slotId;
  for (const pool of pools) {
    const slot = pool.slots.find((s) => s.id === slotId);
    if (slot) {
      configured = slot.session;
      break;
    }
  }
  const candidates = Array.from(
    new Set([configured, vars.session, slotId, path.basename(vars.remoteRepo)].filter(Boolean)),
  ) as string[];
  return { configured, candidates };
}

export async function resolveTmuxSessionState(
  slotId: string,
  varsArg?: Awaited<ReturnType<typeof loadSlotVars>>,
  opts?: ResolveTmuxSessionOpts,
): Promise<{ session: string; exists: boolean }> {
  const vars = varsArg ?? (await loadSlotVars(slotId));
  const { configured, candidates } = tmuxSessionCandidates(slotId, vars, await loadPoolConfigs());

  for (const candidate of candidates) {
    const result = await execTmuxDiscovery(
      vars,
      // Tmux otherwise prefix-matches `ff-1` to `ff-1-orch`, returning the
      // configured alias instead of the session that actually owns the pane.
      tmuxShellSnippet(`has-session -t ${shellQuote(`=${candidate}`)} 2>/dev/null`),
    );
    if (result.exitCode === 0) return { session: candidate, exists: true };
    // Transport miss is not "this name is absent". Do not walk slotId /
    // basename aliases or we can bind a sibling session (ff-1 vs farmslot-1).
    if (tmuxSessionProbeShouldKeepConfigured(result.exitCode)) {
      return { session: configured, exists: false };
    }
  }

  if (!opts?.strict) {
    try {
      const { stdout, exitCode } = await execTmuxDiscovery(
        vars,
        tmuxShellSnippet(
          `list-panes -a -F '${tmuxFieldFormat('#{session_name}', '#{pane_current_path}')}' 2>/dev/null`,
        ),
      );
      if (tmuxSessionProbeShouldKeepConfigured(exitCode)) {
        return { session: configured, exists: false };
      }
      const matchingSessions: string[] = [];
      for (const line of stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)) {
        const [sessionName, panePath] = splitTmuxFields(line, 2);
        if (!sessionName || !panePath) continue;
        if (panePath === vars.remoteRepo || panePath.startsWith(`${vars.remoteRepo}/`)) {
          matchingSessions.push(sessionName);
        }
      }
      const unique = Array.from(new Set(matchingSessions.filter(Boolean)));
      return unique.length === 1
        ? { session: unique[0]!, exists: true }
        : { session: configured, exists: false };
    } catch (err) {
      const mapped = tmuxDiscoveryFailedResult(err);
      if (mapped) return { session: configured, exists: false };
      throw err;
    }
  }

  return { session: configured, exists: false };
}

export async function resolveTmuxSession(
  slotId: string,
  varsArg?: Awaited<ReturnType<typeof loadSlotVars>>,
  opts?: ResolveTmuxSessionOpts,
): Promise<string> {
  return (await resolveTmuxSessionState(slotId, varsArg, opts)).session;
}

/**
 * Resolve `${session}:${firstWindowIndex}` for any tmux session, replacing the
 * old `${session}:0` hardcodes that broke on hosts where `base-index 1` is set
 * (mini.local + many community tmux confs). Throws if the session has no
 * windows — a session without windows can't host a worker, and silently
 * returning would let downstream send-keys/rename/display-message hit a
 * non-existent pane and produce confusing "exit 1" errors with empty stderr.
 *
 * Lives in core/tmux so dispatch, slot, review, and any future caller
 * share one source of truth — the prior PR's review found `${session}:0`
 * hardcodes scattered across slot.killAgentInSession, runners.resolvePrimaryWorkerTarget,
 * and review's pane-target fallback that all had to converge on this helper.
 */
/**
 * Settle after `respawn-window` before polling an interactive runner TUI for
 * readiness. Matches dispatch's ROLE_WINDOW_STARTUP_SETTLE_MS.
 */
export const TMUX_WINDOW_RESPAWN_SETTLE_MS = 500;

export function buildTmuxRespawnLaunchCommand(
  command: string,
  remoteRepo: string,
  preserveWindowAfterExit = false,
  blind = false,
): string {
  if (blind)
    return blindLaunchScript(
      command,
      preserveWindowAfterExit ? [buildDispatchRoleShellCommand(remoteRepo)] : [],
    );
  if (!preserveWindowAfterExit) return `exec bash -lc ${shellQuote(command)}`;
  return `bash -c ${shellQuote(
    [`bash -lc ${shellQuote(command)}`, buildDispatchRoleShellCommand(remoteRepo)].join('\n'),
  )}`;
}

export interface TmuxWindowRespawnOptions {
  preserveWindowAfterExit?: boolean;
  /** Names a blind trial worker may receive (blindLaunchEnvironment). */
  blindEnvironment?: readonly string[];
  noRetry?: boolean;
  /** Recheck ownership after publication, immediately before replacing the runner. */
  beforeRespawn?: () => void | Promise<void>;
}

export interface TmuxPaneRespawnOptions {
  preservePaneAfterExit?: boolean;
  /** Names a blind trial worker may receive (blindLaunchEnvironment). */
  blindEnvironment?: readonly string[];
  beforeRespawn?: () => void | Promise<void>;
}

/**
 * Launch a shell command in an existing tmux window by replacing its pane via
 * `respawn-window`. Avoids `send-keys -l` for long runner launch lines, which
 * can be poisoned by shell-init escape responses on fresh windows (see dispatch
 * launch prelude comments in methods/dispatch/execute.ts).
 */
export async function respawnTmuxWindowWithCommand(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  command: string,
  options?: TmuxWindowRespawnOptions,
): Promise<void> {
  const resolvedCommand = await resolveRemoteLaunchCommand(vars, command);
  const launchCommand = await writeTmuxLaunchScript(
    vars,
    target,
    buildTmuxRespawnLaunchCommand(
      resolvedCommand,
      vars.remoteRepo,
      options?.preserveWindowAfterExit,
      Boolean(options?.blindEnvironment),
    ),
    options?.blindEnvironment,
    { resolved: true },
  );
  await options?.beforeRespawn?.();
  const respawned = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `respawn-window -k -t ${shellQuote(target)} -c ${shellQuote(vars.remoteRepo)} ` +
        shellQuote(launchCommand),
    ),
    { noRetry: options?.noRetry },
  );
  if (respawned.exitCode !== 0) {
    throw new Error(
      `Failed to launch command in tmux window ${target}: ${respawned.stderr || respawned.stdout || `exit ${respawned.exitCode}`}`,
    );
  }
  const collapse = await execOnSlot(
    vars,
    tmuxShellSnippet(`kill-pane -a -t ${shellQuote(target)} 2>/dev/null || true`),
  );
  if (collapse.exitCode !== 0) {
    throw new Error(
      `Failed to collapse tmux window ${target} to a single pane after launch: ${collapse.stderr || collapse.stdout || `exit ${collapse.exitCode}`}`,
    );
  }
}

/** Replace one exact pane without terminating sibling panes in the same window. */
export async function respawnTmuxPaneWithCommand(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  paneId: string,
  command: string,
  options?: TmuxPaneRespawnOptions,
): Promise<void> {
  if (!/^%\d+$/.test(paneId)) throw new Error(`Invalid exact tmux pane id: ${paneId}`);
  const resolvedCommand = await resolveRemoteLaunchCommand(vars, command);
  const launchCommand = await writeTmuxLaunchScript(
    vars,
    paneId,
    buildTmuxRespawnLaunchCommand(
      resolvedCommand,
      vars.remoteRepo,
      options?.preservePaneAfterExit,
      Boolean(options?.blindEnvironment),
    ),
    options?.blindEnvironment,
    { resolved: true },
  );
  await options?.beforeRespawn?.();
  const respawned = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `respawn-pane -k -t ${shellQuote(paneId)} -c ${shellQuote(vars.remoteRepo)} ` +
        shellQuote(launchCommand),
    ),
  );
  if (respawned.exitCode !== 0) {
    throw new Error(
      `Failed to launch command in tmux pane ${paneId}: ${respawned.stderr || respawned.stdout || `exit ${respawned.exitCode}`}`,
    );
  }
}

export interface TmuxWindowRef {
  windowId: string;
  windowIndex: number;
  windowName: string;
  activityAt: number;
  paneId: string;
  panePid: string;
}

/** List exact named windows without tmux's prefix or first-name-match semantics. */
export async function listExactTmuxWindows(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
  windowName: string,
): Promise<TmuxWindowRef[]> {
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `list-panes -a -F '${tmuxFieldFormat(
        '#{session_name}',
        '#{window_name}',
        '#{window_id}',
        '#{window_index}',
        '#{window_activity}',
        '#{pane_id}',
        '#{pane_pid}',
      )}' 2>/dev/null`,
    ),
    { timeout: TMUX_DISCOVERY_TIMEOUT_MS },
  );
  throwIfTmuxQueryTimedOut(result, `listExactTmuxWindows ${session}:${windowName}`);
  if (result.exitCode !== 0) return [];

  const windows = new Map<string, TmuxWindowRef>();
  for (const line of result.stdout.split('\n')) {
    const [candidateSession, candidateName, windowId, indexRaw, activityRaw, paneId, panePid] =
      splitTmuxFields(line, 7);
    if (candidateSession !== session || candidateName !== windowName) continue;
    if (!/^@\d+$/.test(windowId ?? '') || !/^%\d+$/.test(paneId ?? '')) continue;
    if (!/^\d+$/.test(panePid ?? '')) continue;
    if (windows.has(windowId!)) continue;
    windows.set(windowId!, {
      windowId: windowId!,
      windowIndex: Number.parseInt(indexRaw ?? '', 10),
      windowName: candidateName!,
      activityAt: Number.parseInt(activityRaw ?? '', 10),
      paneId: paneId!,
      panePid: panePid!,
    });
  }
  return [...windows.values()];
}

/** Ensure at least one exact, named tmux window exists before reconciliation. */
export async function ensureTmuxWindow(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
  windowName: string,
): Promise<{ disposition: 'existing' | 'created'; windows: TmuxWindowRef[] }> {
  const existing = await listExactTmuxWindows(vars, session, windowName);
  if (existing.length > 0) return { disposition: 'existing', windows: existing };
  // A reboot (or a killed tmux server) takes the slot session with it: create
  // the session with this window as its first, in the slot checkout, as
  // dispatch would.
  const probe = await execOnSlot(
    vars,
    tmuxShellSnippet(`has-session -t ${shellQuote(`=${session}`)} 2>/dev/null`),
    { timeout: TMUX_DISCOVERY_TIMEOUT_MS },
  );
  throwIfTmuxQueryTimedOut(probe, `ensureTmuxWindow has-session ${session}`);
  const newWindow = tmuxShellSnippet(
    `new-window -t ${shellQuote(`=${session}`)} -n ${shellQuote(windowName)} -d 2>&1`,
  );
  let created =
    probe.exitCode === 0
      ? await execOnSlot(vars, newWindow)
      : await execOnSlot(
          vars,
          tmuxShellSnippet(
            `new-session -d -s ${shellQuote(session)} -n ${shellQuote(windowName)} -c ${shellQuote(vars.remoteRepo)} 2>&1`,
          ),
          { cwd: TMUX_SERVER_CWD },
        );
  // The probe and the create are not atomic: another caller recreating its own
  // window after the same reboot can create the session first. Add this window
  // to the session it made. If that fails too, the session create's own error
  // is the one that explains why.
  const sessionFailure = probe.exitCode !== 0 && created.exitCode !== 0 ? created : null;
  if (sessionFailure) created = await execOnSlot(vars, newWindow);
  const afterCreate = await listExactTmuxWindows(vars, session, windowName);
  if (afterCreate.length > 0) {
    return { disposition: created.exitCode === 0 ? 'created' : 'existing', windows: afterCreate };
  }
  const output = (result: typeof created) =>
    result.stderr || result.stdout || `exit ${result.exitCode}`;
  throw new Error(
    `Failed to create tmux window ${session}:${windowName}: ${sessionFailure ? `${output(sessionFailure)} (then ${output(created)})` : output(created)}`,
  );
}

export async function killTmuxWindowById(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  windowId: string,
): Promise<void> {
  const killed = await execOnSlot(
    vars,
    tmuxShellSnippet(`kill-window -t ${shellQuote(windowId)} 2>/dev/null`),
  );
  if (killed.exitCode !== 0) {
    throw new Error(
      `Failed to remove duplicate tmux window ${windowId}: ${killed.stderr || killed.stdout || `exit ${killed.exitCode}`}`,
    );
  }
}

export async function resolveTmuxWindowId(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
): Promise<string | null> {
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(`display-message -p -t ${shellQuote(target)} '#{window_id}' 2>/dev/null`),
    { timeout: TMUX_DISCOVERY_TIMEOUT_MS },
  );
  throwIfTmuxQueryTimedOut(result, `resolveTmuxWindowId ${target}`);
  const windowId = result.stdout.trim();
  return result.exitCode === 0 && /^@\d+$/.test(windowId) ? windowId : null;
}

export async function resolveTmuxWindowIdentity(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
): Promise<{ windowId: string; session: string; window: string } | null> {
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `display-message -p -t ${shellQuote(target)} '${tmuxFieldFormat('#{window_id}', '#{session_name}', '#{window_name}')}' 2>/dev/null`,
    ),
    { timeout: TMUX_DISCOVERY_TIMEOUT_MS },
  );
  throwIfTmuxQueryTimedOut(result, `resolveTmuxWindowIdentity ${target}`);
  const [windowId, session, window] = splitTmuxFields(result.stdout.trim(), 3);
  return result.exitCode === 0 && /^@\d+$/.test(windowId ?? '') && session && window
    ? { windowId: windowId!, session, window }
    : null;
}

export async function resolveTmuxWindowPaneCount(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  windowId: string,
): Promise<number | null> {
  if (!/^@\d+$/.test(windowId)) return null;
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(`list-panes -t ${shellQuote(windowId)} -F '#{pane_id}' 2>/dev/null`),
    { timeout: TMUX_DISCOVERY_TIMEOUT_MS },
  );
  throwIfTmuxQueryTimedOut(result, `resolveTmuxWindowPaneCount ${windowId}`);
  if (result.exitCode !== 0) return null;
  return result.stdout.split('\n').filter((line) => /^%\d+$/.test(line.trim())).length;
}

export async function resolveTmuxPaneId(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
): Promise<string | null> {
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(`list-panes -t ${shellQuote(target)} -F '#{pane_id}' 2>/dev/null | head -1`),
  );
  const paneId = result.stdout.trim();
  return paneId || null;
}

export function selectExactTmuxWindowPane(
  output: string,
  session: string,
  windowName?: string,
): { paneId: string; panePid: string } | null {
  let selected: { paneId: string; panePid: string } | null = null;
  for (const line of output.split('\n')) {
    const [candidateSession, candidateWindow, paneId, panePid] = splitTmuxFields(line, 4);
    if (
      candidateSession !== session ||
      (windowName !== undefined && candidateWindow !== windowName)
    )
      continue;
    if (!paneId || !panePid || !/^%\d+$/.test(paneId) || !/^\d+$/.test(panePid)) return null;
    if (windowName !== undefined) return { paneId, panePid };
    // Session-only review workspaces have one pane. Never guess between siblings.
    if (selected) return null;
    selected = { paneId, panePid };
  }
  return selected;
}

/**
 * Resolve a persisted window or single-pane session without tmux's prefix matching.
 * A missing `rev-claude` must not silently bind to `rev2-claude` during
 * restart recovery.
 */
export async function resolveExactTmuxWindowPane(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
): Promise<{ paneId: string; panePid: string } | null> {
  if (/^%\d+$/.test(target)) {
    const result = await execOnSlot(
      vars,
      tmuxShellSnippet(
        `display-message -p -t ${shellQuote(target)} '${tmuxFieldFormat('#{pane_id}', '#{pane_pid}')}' 2>/dev/null`,
      ),
      { timeout: TMUX_DISCOVERY_TIMEOUT_MS },
    );
    throwIfTmuxQueryTimedOut(result, `resolveExactTmuxWindowPane ${target}`);
    const [paneId, panePid] = splitTmuxFields(result.stdout.trim(), 2);
    return result.exitCode === 0 && /^%\d+$/.test(paneId ?? '') && /^\d+$/.test(panePid ?? '')
      ? { paneId: paneId!, panePid: panePid! }
      : null;
  }
  if (/^@\d+$/.test(target)) {
    const result = await execOnSlot(
      vars,
      tmuxShellSnippet(
        `list-panes -t ${shellQuote(target)} -F '${tmuxFieldFormat('#{pane_id}', '#{pane_pid}')}' 2>/dev/null | head -1`,
      ),
      { timeout: TMUX_DISCOVERY_TIMEOUT_MS },
    );
    throwIfTmuxQueryTimedOut(result, `resolveExactTmuxWindowPane ${target}`);
    const [paneId, panePid] = splitTmuxFields(result.stdout.trim(), 2);
    return result.exitCode === 0 && /^%\d+$/.test(paneId ?? '') && /^\d+$/.test(panePid ?? '')
      ? { paneId: paneId!, panePid: panePid! }
      : null;
  }
  const separator = target.indexOf(':');
  if (!target || separator === 0 || separator === target.length - 1) return null;
  const session = separator < 0 ? target : target.slice(0, separator);
  const windowName = separator < 0 ? undefined : target.slice(separator + 1);
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `list-panes -a -F '${tmuxFieldFormat('#{session_name}', '#{window_name}', '#{pane_id}', '#{pane_pid}')}' 2>/dev/null`,
    ),
    { timeout: TMUX_DISCOVERY_TIMEOUT_MS },
  );
  throwIfTmuxQueryTimedOut(result, `resolveExactTmuxWindowPane ${target}`);
  if (result.exitCode !== 0) return null;
  return selectExactTmuxWindowPane(result.stdout, session, windowName);
}

export async function firstWindowTarget(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  session: string,
): Promise<string> {
  const result = await execOnSlot(
    vars,
    tmuxShellSnippet(`list-windows -t ${shellQuote(session)} -F '#I' 2>/dev/null | head -1`),
    { timeout: TMUX_DISCOVERY_TIMEOUT_MS },
  );
  throwIfTmuxQueryTimedOut(result, `firstWindowTarget ${session}`);
  const firstIdx = result.stdout.trim();
  if (!firstIdx) {
    throw new Error(`tmux session ${session} has no windows — cannot resolve a worker target`);
  }
  return `${session}:${firstIdx}`;
}
