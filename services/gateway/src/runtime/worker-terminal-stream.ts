// worker-terminal-stream.ts — Poll node tmux panes by worker ref and stream terminal.data

import {
  NodeLinkFailure,
  stripClientTerminalReports,
  type TerminalData,
  type TerminalInputSequence,
  type TerminalScrollDirection,
  type TerminalScrollResult,
  type TmuxWorkerRef,
} from '@farmslot/protocol';

import { getNode } from '../fleet/machine-registry.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { MAX_TERMINAL_DIRECT_WRITE_BYTES } from '../fleet/node-link-terminal.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';

import {
  clearTerminalScrolledScope,
  hasScrolledPanes,
  runScrollInOrder,
} from './terminal-scroll.js';

export type WorkerTerminalDataHandler = (data: TerminalData) => void;

interface Subscription {
  worker: TmuxWorkerRef;
  handler: WorkerTerminalDataHandler;
  lastContent: string;
}

const subscriptions = new Map<string, Subscription[]>();
let pollInterval: ReturnType<typeof setInterval> | null = null;
const POLL_MS = 500;
const DEFAULT_LINES = 200;

export function workerTerminalKey(worker: TmuxWorkerRef): string {
  return `${worker.nodeId}:${worker.target}`;
}

function requireNode(worker: TmuxWorkerRef) {
  const node = getNode(worker.nodeId);
  if (!node) throw new Error(`node ${worker.nodeId} is not connected`);
  return node;
}

export async function captureWorkerTerminal(
  worker: TmuxWorkerRef,
  lines = DEFAULT_LINES,
): Promise<string[]> {
  const payload = (await sendNodeRequest(
    requireNode(worker),
    'tmux.capture',
    { session: worker.target, lines },
    { timeout: 5_000 },
  )) as { lines?: unknown };
  if (!Array.isArray(payload.lines)) throw new Error('node tmux.capture returned invalid payload');
  return payload.lines.filter((line): line is string => typeof line === 'string');
}

/** The worker's node types a `tmux.send` carrying `seq` once per (pane, stream, n). */
export function workerNodeTypesInputOnce(worker: TmuxWorkerRef): boolean {
  return getNode(worker.nodeId)?.terminalInputSequence === true;
}

/**
 * `dispatched` runs just before the request is written to the node's open socket. `seq` goes to a
 * node that types each number once; an older node gets the keys alone.
 */
export async function sendWorkerTerminalInput(
  worker: TmuxWorkerRef,
  data: string,
  dispatched?: () => void,
  seq?: TerminalInputSequence,
): Promise<void> {
  const cleaned = stripClientTerminalReports(data);
  if (!cleaned) return;
  const node = requireNode(worker);
  const linked = usesNodeLink(worker.nodeId);
  if (linked && node.nodeLink?.commands !== 1)
    throw new NodeLinkFailure(
      'UNSUPPORTED_OPERATION',
      'Raw input requires the enabled node-link adapter.',
    );
  await sendNodeRequest(
    node,
    'tmux.send',
    {
      session: worker.target,
      text: cleaned,
      enter: false,
      ...(linked ? { literal: true } : {}),
      ...(seq && node.terminalInputSequence ? { seq } : {}),
    },
    { timeout: 5_000, onRequestId: () => dispatched?.() },
  );
}

/**
 * Fast-path node-link input: when not scrolled into tmux copy-mode and an attached node-link PTY
 * supports `node.link.terminal.write`, streams directly to PTY stdin with zero `tmux` spawns.
 * Falls back to `tmux.send` whenever scrolled, detached, or connected to an older node.
 */
export async function sendNodeLinkTerminalInput(options: {
  data: string;
  scrollScope: string;
  scrollLockKey?: string;
  dispatched?: () => void;
  seq?: TerminalInputSequence;
  writeDirect: (
    data: string,
    seq: TerminalInputSequence | undefined,
    dispatched: (() => void) | undefined,
  ) => Promise<boolean>;
  sendFallback: (cleaned: string) => Promise<void>;
}): Promise<void> {
  const { data, scrollScope, dispatched, seq, writeDirect, sendFallback } = options;
  const cleaned = stripClientTerminalReports(data);
  if (!cleaned) return;
  await runScrollInOrder(options.scrollLockKey ?? scrollScope, async () => {
    const scrolled = hasScrolledPanes(scrollScope);
    if (!scrolled && Buffer.byteLength(cleaned, 'utf8') <= MAX_TERMINAL_DIRECT_WRITE_BYTES) {
      const wroteDirect = await writeDirect(cleaned, seq, dispatched);
      if (wroteDirect) return;
    }
    await sendFallback(cleaned);
    if (scrolled) clearTerminalScrolledScope(scrollScope);
  });
}

export async function resizeWorkerTerminal(
  worker: TmuxWorkerRef,
  cols: number,
  rows: number,
): Promise<void> {
  await sendNodeRequest(
    requireNode(worker),
    'tmux.resize',
    { target: worker.target, cols, rows },
    { timeout: 5_000 },
  );
}

export async function scrollWorkerTerminal(
  worker: TmuxWorkerRef,
  direction: TerminalScrollDirection,
  lines: number,
): Promise<TerminalScrollResult & { paneId?: string }> {
  const payload = (await sendNodeRequest(
    requireNode(worker),
    'tmux.scroll',
    { session: worker.target, direction, lines },
    { timeout: 5_000 },
  )) as { scrolled?: unknown; paneId?: unknown } | undefined;
  const paneId =
    typeof payload?.paneId === 'string' && /^%\d+$/u.test(payload.paneId)
      ? payload.paneId
      : undefined;
  return {
    scrolled: payload?.scrolled !== false,
    ...(paneId ? { paneId } : {}),
  };
}

export function subscribeWorkerTerminal(
  worker: TmuxWorkerRef,
  handler: WorkerTerminalDataHandler,
): string {
  const key = workerTerminalKey(worker);
  const existing = subscriptions.get(key) ?? [];
  existing.push({ worker, handler, lastContent: '' });
  subscriptions.set(key, existing);
  if (!pollInterval) startPolling();
  return key;
}

export function unsubscribeWorkerTerminal(key: string, handler: WorkerTerminalDataHandler): void {
  const subs = subscriptions.get(key);
  if (!subs) return;
  const filtered = subs.filter((sub) => sub.handler !== handler);
  if (filtered.length === 0) subscriptions.delete(key);
  else subscriptions.set(key, filtered);
  if (subscriptions.size === 0 && pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }
}

function startPolling(): void {
  pollInterval = setInterval(async () => {
    const keys = [...subscriptions.keys()];
    await Promise.all(
      keys.map(async (key) => {
        const subs = subscriptions.get(key);
        if (!subs || subs.length === 0) return;
        const worker = subs[0].worker;
        let content = '';
        try {
          content = (await captureWorkerTerminal(worker)).join('\n');
        } catch (error) {
          console.warn(
            `[worker-terminal] capture failed for ${worker.nodeId} target=${worker.target}: ${(error as Error).message}`,
          );
          return;
        }
        if (!content || content === subs[0].lastContent) return;
        const data: TerminalData = { worker, data: content, timestamp: Date.now() };
        for (const sub of subs) {
          sub.lastContent = content;
          sub.handler(data);
        }
      }),
    );
  }, POLL_MS);
}
