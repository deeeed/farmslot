import {
  type NodeLinkCommand,
  NodeLinkFailure,
  type NodeLinkLease,
  type TerminalInputSequence,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { tmuxVerifiedWorkerAttachArgs } from '../core/tmux.js';
import { currentSessionOriginator } from '../security/work-originator.js';

import { getNode } from './machine-registry.js';
import { createNodeLinkCommandId, inspectNodeLinkPrograms, invokeNodeLink } from './node-link.js';
import { NodeTransportUnavailableError, sendNodeRequest } from './node-rpc.js';

export interface LinkedPtyOptions {
  nodeId: string;
  resourceId: string;
  session: string;
  selectTarget?: string;
  workerPaneId?: string;
  /** Pre-resolved absolute tmux path on `nodeId` to avoid a duplicate `system.which` round-trip. */
  tmuxBinary?: string;
  cols: number;
  rows: number;
  lease?: NodeLinkLease;
  assertCurrent(): void | Promise<void>;
  onData(data: string): void;
  onExit(code: number): void;
}

export interface LinkedPty {
  pid: number;
  write(data: string): void;
  /** Sequenced direct stdin write over `node.link.terminal.write`; returns false if caller should fall back. */
  writeSequenced?(
    data: string,
    seq?: TerminalInputSequence,
    onDispatched?: () => void,
  ): Promise<boolean>;
  resize(cols: number, rows: number): Promise<void>;
  kill(): void;
}

// Only confirmed pre-admission non-delivery errors may fall back to `tmux.send`.
// Uncertain/in-flight failures (`TERMINAL_WRITE_UNCERTAIN`, `TERMINAL_UNAVAILABLE`, timeouts)
// must surface to the caller instead of risking duplicate input delivery.
const DIRECT_WRITE_FALLBACK_CODES = new Set([
  'UNSUPPORTED_OPERATION',
  'TERMINAL_FALLBACK',
  'TERMINAL_CLOSED',
]);

/** Payloads larger than 1 KiB route straight to buffer-backed `tmux.send` (never node RPC direct write). */
export const MAX_TERMINAL_DIRECT_WRITE_BYTES = 1024;

function directWriteErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function createLinkedPtyWriter(
  node: NonNullable<ReturnType<typeof getNode>>,
  nodeId: string,
  getCommand: () => NodeLinkCommand | undefined,
  expectedPaneId?: string,
): NonNullable<LinkedPty['writeSequenced']> {
  let directWriteUnsupported = node.nodeLink?.terminalWrite !== 1;
  return async (data, seq, onDispatched) => {
    const command = getCommand();
    if (directWriteUnsupported || !command) return false;
    if (Buffer.byteLength(data, 'utf8') > MAX_TERMINAL_DIRECT_WRITE_BYTES) return false;
    // Callers already ran domain authorization (slot/workspace/worker) for this batch; keep
    // the live node-socket authority check here without repeating a full tmux.panes scan.
    if (getNode(nodeId) !== node || !node.observationAuthority?.()) {
      throw new NodeLinkFailure('STALE_SOCKET', 'Terminal node connection changed.');
    }
    let sent = false;
    try {
      await sendNodeRequest(
        node,
        'node.link.terminal.write',
        {
          command,
          data,
          ...(seq ? { seq } : {}),
          ...(expectedPaneId ? { paneId: expectedPaneId } : {}),
        },
        {
          requireSameConnection: true,
          timeout: 5000,
          onRequestId: () => {
            sent = true;
          },
        },
      );
      onDispatched?.();
      return true;
    } catch (error) {
      const code = directWriteErrorCode(error);
      if (code && DIRECT_WRITE_FALLBACK_CODES.has(code)) {
        if (code === 'UNSUPPORTED_OPERATION') directWriteUnsupported = true;
        return false;
      }
      if (sent || code === 'TERMINAL_WRITE_UNCERTAIN') {
        if (sent) onDispatched?.();
        // Once written to the node socket without a confirmed pre-admission fallback code,
        // the fast path may have typed keys before recording a pane receipt; refuse replay.
        throw new GatewayMethodError(
          'TERMINAL_INPUT_UNCERTAIN',
          'This input may already have reached the terminal: its write ended before confirmation.',
        );
      }
      throw error;
    }
  };
}

function buildLinkedTmuxArgv(binary: string, options: LinkedPtyOptions): string[] {
  const argv = [binary];
  if (options.workerPaneId) {
    argv.push(...tmuxVerifiedWorkerAttachArgs(options.selectTarget ?? '', options.workerPaneId));
  } else {
    if (options.selectTarget && options.selectTarget !== options.session) {
      argv.push('select-window', '-t', options.selectTarget, ';');
      if (/^%\d+$|\.\d+$/.test(options.selectTarget))
        argv.push('select-pane', '-t', options.selectTarget, ';');
    }
    argv.push('attach-session', '-t', `=${options.session}`);
  }
  return argv;
}

/** Node owns the PTY; tmux owns the worker. Input stays on the numbered node writer. */
export async function openLinkedPty(options: LinkedPtyOptions): Promise<LinkedPty> {
  const node = getNode(options.nodeId);
  if (!node || !node.observationAuthority?.())
    throw new NodeTransportUnavailableError(
      options.nodeId,
      !node ? 'not-connected' : 'disconnected',
      'Configured node link is offline.',
      { admitted: false },
    );
  if (!node.nodePrincipal)
    throw new NodeLinkFailure('UNSUPPORTED_OPERATION', 'Node execution identity is unavailable.');
  if (!node.terminalInputSequence)
    throw new NodeLinkFailure(
      'UNSUPPORTED_OPERATION',
      'Node must support numbered terminal input.',
    );
  const binary =
    options.tmuxBinary ?? (await inspectNodeLinkPrograms(options.nodeId, ['tmux'])).paths.tmux;
  if (!binary)
    throw new NodeLinkFailure('UNSUPPORTED_OPERATION', 'Tmux is unavailable on this node.');
  const argv = buildLinkedTmuxArgv(binary, options);
  const principal = currentSessionOriginator();
  const id = createNodeLinkCommandId(24 * 60 * 60_000);
  const controller = new AbortController();
  let command: NodeLinkCommand | undefined;
  let started!: () => void;
  let failed!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    started = resolve;
    failed = reject;
  });
  const assertCurrent = async () => {
    await options.assertCurrent();
    if (getNode(options.nodeId) !== node || !node.observationAuthority?.())
      throw new NodeLinkFailure('STALE_SOCKET', 'Terminal node connection changed.');
  };
  const result = invokeNodeLink(
    {
      operation: 'process.run',
      input: {
        argv,
        cwd: '/',
        timeoutMs: 24 * 60 * 60 * 1000,
        maxOutputBytes: 32 * 1024 * 1024,
        environment: 'login',
        terminal: { cols: options.cols, rows: options.rows },
      },
    },
    {
      commandId: id,
      target: { nodeId: options.nodeId, resourceId: options.resourceId },
      authority: {
        requester:
          principal.kind === 'principal'
            ? { principalId: principal.principalId, generation: principal.principalGeneration ?? 0 }
            : { kind: 'system' },
        executor: node.nodePrincipal,
        grantId: id,
        approvalId: id,
        approval: 'framework',
        ...(options.lease ? { lease: options.lease } : {}),
      },
      timeoutMs: 24 * 60 * 60 * 1000,
      signal: controller.signal,
      assertCurrent,
      onStarted: (value) => {
        command = value;
        started();
      },
      onOutput: (_stream, data) => options.onData(data),
      onReset: () => {
        throw new NodeLinkFailure(
          'TERMINAL_RESET_REQUIRED',
          'Reattach the terminal to redraw its current screen.',
        );
      },
    },
  );
  void result.then(
    (receipt) => {
      failed(
        new NodeLinkFailure(
          'TERMINAL_CLOSED',
          receipt.error?.message ?? 'Terminal attachment closed.',
        ),
      );
      const value = receipt.result;
      options.onExit(
        value &&
          typeof value === 'object' &&
          'exitCode' in value &&
          typeof value.exitCode === 'number'
          ? value.exitCode
          : 1,
      );
    },
    (error: unknown) => {
      failed(error);
      options.onExit(1);
    },
  );
  const timer = setTimeout(
    () =>
      failed(
        new NodeLinkFailure('TERMINAL_START_TIMEOUT', 'Node did not confirm terminal attachment.'),
      ),
    15_000,
  );
  timer.unref();
  try {
    await ready;
  } catch (error) {
    controller.abort();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  const expectedPaneId =
    options.workerPaneId ??
    (options.selectTarget && /^%\d+$/u.test(options.selectTarget)
      ? options.selectTarget
      : undefined);
  const writeSequenced = createLinkedPtyWriter(node, options.nodeId, () => command, expectedPaneId);
  return {
    pid: 0,
    write: () => {
      throw new NodeLinkFailure(
        'POLICY_REFUSED',
        'Node PTY input requires the sequenced terminal writer.',
      );
    },
    writeSequenced,
    resize: async (cols, rows) => {
      await assertCurrent();
      if (!command)
        throw new NodeLinkFailure('TERMINAL_UNAVAILABLE', 'Attachment has not started.');
      await sendNodeRequest(
        node,
        'node.link.terminal.resize',
        { command, size: { cols, rows } },
        { requireSameConnection: true, timeout: 5000 },
      );
    },
    kill: () => controller.abort(),
  };
}
