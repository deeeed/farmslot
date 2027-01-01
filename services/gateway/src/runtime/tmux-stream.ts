// tmux-stream.ts — Poll tmux capture-pane for terminal data, stream to subscribed clients

import { NodeLinkFailure, type TerminalData } from '@farmslot/protocol';

import { loadSlotVars, type SlotVars } from '../core/config.js';
import { execOnSlot, type ExecOptions } from '../core/exec.js';
import { lazyImport } from '../core/lazy-import.js';
import { pasteTmuxText, shellQuote, tmuxSendTextCommand, tmuxShellSnippet } from '../core/tmux.js';
import { sendRunnerPrompt } from '../runners/registry.js';

// Loaded lazily so partial-mock tests of sendKeys do not pull node-link or state at module load.
const loadNodeCapture = lazyImport(() => import('./tmux-stream-node.js'));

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

export async function capturePaneWithStatus(
  slotId: string,
  session: string,
  lines?: number,
  options?: CapturePaneOptions,
): Promise<{ ok: boolean; lines: string[]; staleAuthority?: boolean }> {
  const boundedLines = normalizeCaptureLines(lines);
  try {
    const vars = options?.vars ?? (await loadSlotVars(slotId));
    const { capturePaneViaNode } = await loadNodeCapture();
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
    const staleAuthority = err instanceof NodeLinkFailure && err.code === 'STALE_AUTHORITY';
    // tmux capture-pane can fail when the session/pane is gone (slot released,
    // window closed); return empty to let the poll skip this cycle gracefully.
    console.warn(
      `[tmux-stream] capture-pane failed for ${slotId} target=${session}: ${(err as Error).message}`,
    );
    return { ok: false, lines: [], ...(staleAuthority ? { staleAuthority: true } : {}) };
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
