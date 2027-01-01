// tmux-stream.ts — Poll tmux capture-pane for terminal data, stream to subscribed clients

import { NodeLinkFailure, type TerminalData } from '@farmslot/protocol';
import { currentProjectSources } from '@farmslot/slot-config';

import { loadSlotVars, type SlotVars } from '../core/config.js';
import {
  execArgvOnSlot,
  execOnSlot,
  type ExecOptions,
  runsInGatewayProcess,
} from '../core/exec.js';
import { currentSlotCommandExecutor } from '../core/exec-scope.js';
import { readSlotRow } from '../core/state.js';
import { pasteTmuxText, shellQuote, tmuxSendTextCommand, tmuxShellSnippet } from '../core/tmux.js';
import { getNode } from '../fleet/machine-registry.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { forgetNodeLinkTmux, nodeLinkTmuxBinary } from '../fleet/node-link-tmux.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';
import { sendRunnerPrompt } from '../runners/registry.js';

import { isUnknownNodeMethodError } from './terminal-scroll.js';

export type TerminalDataHandler = (data: TerminalData) => void;

interface Subscription {
  slotId: string;
  session: string;
  handler: TerminalDataHandler;
  lastContent: string;
}

const subscriptions = new Map<string, Subscription[]>(); // subscription key -> handlers
let pollInterval: ReturnType<typeof setInterval> | null = null;
const POLL_MS = 500;

export function subscribe(
  key: string,
  slotId: string,
  session: string,
  handler: TerminalDataHandler,
): void {
  const sub: Subscription = { slotId, session, handler, lastContent: '' };
  const existing = subscriptions.get(key) || [];
  existing.push(sub);
  subscriptions.set(key, existing);

  if (!pollInterval && subscriptions.size > 0) {
    startPolling();
  }
}

export function unsubscribe(key: string, handler: TerminalDataHandler): void {
  const subs = subscriptions.get(key);
  if (!subs) return;
  const filtered = subs.filter((s) => s.handler !== handler);
  if (filtered.length === 0) {
    subscriptions.delete(key);
  } else {
    subscriptions.set(key, filtered);
  }

  if (subscriptions.size === 0 && pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }
}

export function unsubscribeAll(handler: TerminalDataHandler): void {
  for (const [slotId, subs] of subscriptions) {
    const filtered = subs.filter((s) => s.handler !== handler);
    if (filtered.length === 0) {
      subscriptions.delete(slotId);
    } else {
      subscriptions.set(slotId, filtered);
    }
  }
  if (subscriptions.size === 0 && pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }
}

export interface CapturePaneOptions {
  vars?: SlotVars;
  linkedTmux?: string;
}

function normalizeCaptureLines(lines: number | undefined): number | undefined {
  if (typeof lines !== 'number' || !Number.isFinite(lines) || lines <= 0) return undefined;
  return Math.min(Math.floor(lines), 999_999);
}

function captureSlotFence(row: Readonly<Record<string, unknown>> | null): string {
  return JSON.stringify([
    row?.slot_epoch,
    row?.current_run_id ?? null,
    row?.handoff_run_id ?? null,
    row?.cleanup_run_id ?? null,
  ]);
}

async function capturePaneViaNode(
  vars: SlotVars,
  session: string,
  lines: number | undefined,
  linkedTmux: string | undefined,
): Promise<{ ok: boolean; lines: string[] } | undefined> {
  if (
    runsInGatewayProcess(vars) ||
    currentSlotCommandExecutor() ||
    currentProjectSources() ||
    !usesNodeLink(vars.machine)
  ) {
    return undefined;
  }
  const node = getNode(vars.machine);
  if (!node || !node.observationAuthority?.()) return undefined;
  if (node.nodeLink?.ephemeralCapture === 1) {
    const tmux = linkedTmux ?? (await nodeLinkTmuxBinary(vars.machine));
    const argv = [tmux, 'capture-pane', '-t', session, '-p'];
    if (lines !== undefined) argv.push('-S', `-${lines}`);
    const result = await execArgvOnSlot(vars, argv, {
      timeout: 5000,
      noRetry: true,
      nodeLinkLane: 'control',
      nodeLinkMode: 'ephemeral',
      environment: 'login',
    });
    if (result.spawnErrorCode === undefined) {
      return {
        ok: result.exitCode === 0,
        lines: result.exitCode === 0 ? result.stdout.split('\n') : [],
      };
    }
    // Tmux moved since the node reported it; fall back to the shell lookup path.
    forgetNodeLinkTmux(vars.machine);
    return undefined;
  }
  try {
    const expectedFence = captureSlotFence(await readSlotRow(vars.slotId));
    const payload = (await sendNodeRequest(
      node,
      'tmux.capture',
      { session, lines: lines ?? 200 },
      { timeout: 5000, requireSameConnection: true },
    )) as { lines?: unknown };
    if (
      getNode(vars.machine) !== node ||
      !node.observationAuthority?.() ||
      captureSlotFence(await readSlotRow(vars.slotId)) !== expectedFence
    ) {
      throw new NodeLinkFailure(
        'STALE_AUTHORITY',
        'Workspace or enrolled node changed during terminal capture.',
      );
    }
    if (Array.isArray(payload?.lines)) {
      const captured = payload.lines.filter((line): line is string => typeof line === 'string');
      return { ok: captured.length > 0, lines: captured };
    }
    return undefined;
  } catch (err) {
    // Older/minimal node fixtures that do not serve tmux.capture fall back to execOnSlot.
    if (
      isUnknownNodeMethodError(err) ||
      (err instanceof Error && 'code' in err && err.code === 'UNSUPPORTED_OPERATION')
    ) {
      return undefined;
    }
    throw err;
  }
}

export async function capturePaneWithStatus(
  slotId: string,
  session: string,
  lines?: number,
  options?: CapturePaneOptions,
): Promise<{ ok: boolean; lines: string[] }> {
  const boundedLines = normalizeCaptureLines(lines);
  try {
    const vars = options?.vars ?? (await loadSlotVars(slotId));
    const direct = await capturePaneViaNode(vars, session, boundedLines, options?.linkedTmux);
    if (direct) return direct;
    const parts = ['capture-pane', '-t', shellQuote(session), '-p'];
    if (boundedLines !== undefined) {
      parts.push('-S', shellQuote(`-${boundedLines}`));
    }
    const result = await execOnSlot(vars, tmuxShellSnippet(parts.join(' ')), { timeout: 5000 });
    return {
      ok: result.exitCode === 0,
      lines: result.exitCode === 0 ? result.stdout.split('\n') : [],
    };
  } catch (err) {
    // tmux capture-pane can fail when the session/pane is gone (slot released,
    // window closed); return empty to let the poll skip this cycle gracefully.
    console.warn(
      `[tmux-stream] capture-pane failed for ${slotId} target=${session}: ${(err as Error).message}`,
    );
    return { ok: false, lines: [] };
  }
}

async function capturePane(slotId: string, session: string, lines?: number): Promise<string> {
  const result = await capturePaneWithStatus(slotId, session, lines);
  return result.ok ? result.lines.join('\n') : '';
}

function startPolling(): void {
  pollInterval = setInterval(async () => {
    const keys = [...subscriptions.keys()];
    await Promise.all(
      keys.map(async (key) => {
        const subs = subscriptions.get(key);
        if (!subs || subs.length === 0) return;

        const { slotId, session } = subs[0];
        const content = await capturePane(slotId, session);
        if (!content) return;

        // Diff: only send if content changed
        const lastContent = subs[0].lastContent;
        if (content === lastContent) return;

        const data: TerminalData = {
          slotId,
          data: content,
          timestamp: Date.now(),
        };

        for (const sub of subs) {
          sub.lastContent = content;
          sub.handler(data);
        }
      }),
    );
  }, POLL_MS);
}

export async function snapshot(
  slotId: string,
  session: string,
  lines = 200,
  options?: CapturePaneOptions,
): Promise<string[]> {
  const result = await capturePaneWithStatus(slotId, session, lines, options);
  return result.ok ? result.lines : [''];
}

export function buildSendKeysCommand(session: string, text: string, enter = true): string {
  return enter
    ? tmuxSendTextCommand(session, text, {
        enter: true,
        submitKey: 'Enter',
      })
    : tmuxSendTextCommand(session, text);
}

export async function sendKeys(
  slotId: string,
  session: string,
  text: string,
  enter = true,
  runner?: string,
  options?: Pick<ExecOptions, 'noRetry'>,
): Promise<void> {
  const vars = await loadSlotVars(slotId);
  if (runner) {
    if (enter) {
      await sendRunnerPrompt(vars, session, runner, text);
    } else {
      await pasteTmuxText(vars, session, text);
    }
    return;
  }
  const result = await execOnSlot(vars, buildSendKeysCommand(session, text, enter), {
    timeout: 5000,
    ...options,
  });
  // A discarded exit code is how a send into a window that no longer exists
  // reported success: tmux answers `can't find window: dev` on stderr and exits
  // non-zero, but the caller was told the keystrokes landed. Never report a
  // delivery that tmux refused.
  if (result.exitCode !== 0) {
    throw new Error(
      `tmux send-keys to ${session} failed: ${result.stderr?.trim() || result.stdout?.trim() || `exit ${result.exitCode}`}`,
    );
  }
}
