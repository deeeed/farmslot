// methods/terminal-worker.ts — terminal-compatible worker-ref tmux control

import {
  stripClientTerminalReports,
  type TerminalInputDelivery,
  type TerminalScrollDirection,
  type TerminalScrollResult,
  type TerminalWorkerInputParams,
  type TerminalWorkerResizeParams,
  type TerminalWorkerScrollParams,
  type TerminalWorkerSnapshotParams,
  type TerminalWorkerSnapshotResult,
  type TerminalWorkerSubscribeParams,
  type TmuxWorkerRef,
} from '@farmslot/protocol';

import { execFileArgv, execLocal, isLocal } from '../core/exec.js';
import { GatewayMethodError } from '../core/method-error.js';
import { resolveMachinePoolConfig } from '../fleet/machine-pool.js';
import { getNode } from '../fleet/machine-registry.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { loadPoolConfigs } from '../fleet/state.js';
import {
  hasPty,
  type PtyAttachOptions,
  type PtyDataHandler,
  resizePty,
  subscribePty,
  writeLinkedPty,
  writePty,
} from '../runtime/pty-stream.js';
import {
  type InputLanding,
  machinePaneInputRecord,
  runInputInOrder,
  UNRECORDED_PANE,
  writeSequencedInput,
} from '../runtime/terminal-input-sequence.js';
import {
  assertTmuxExitCopyModeResult,
  clearTerminalScrolled,
  clearTerminalScrolledScope,
  hasScrolledPanes,
  isUnknownNodeMethodError,
  markTerminalScrolled,
  parseTerminalScrollRequest,
  parseTmuxScrollShellResult,
  remoteSshShellArgv,
  runScrollInOrder,
  type TerminalScrollOutcome,
  tmuxExitCopyModeShellCommand,
  tmuxScrollShellCommand,
} from '../runtime/terminal-scroll.js';
import {
  captureWorkerTerminal,
  resizeWorkerTerminal,
  scrollWorkerTerminal,
  sendNodeLinkTerminalInput,
  sendWorkerTerminalInput,
  workerNodeTypesInputOnce,
} from '../runtime/worker-terminal-stream.js';

import { terminalDataPayload } from './terminal-frame.js';
import { assertTmuxWorkerControlAllowed } from './tmux-workers.js';

type EventEmitter = (event: string, payload: unknown) => void;

export function terminalWorkerSubscriptionKey(params: {
  worker: { nodeId: string; target: string };
}): string {
  return `${params.worker.nodeId}:${params.worker.target}`;
}

async function resolveWorkerPtyOptions(worker: TmuxWorkerRef): Promise<PtyAttachOptions> {
  const pools = await loadPoolConfigs();
  const pool = resolveMachinePoolConfig(pools, worker.nodeId);
  if (!pool) throw new Error(`pool config for tmux worker node ${worker.nodeId} was not found`);
  if (usesNodeLink(worker.nodeId))
    return { nodeId: worker.nodeId, assertCurrent: () => assertTmuxWorkerControlAllowed(worker) };
  if (isLocal(pool.host, pool.machine)) return {};
  return { sshTarget: `${pool.sshUser}@${pool.host}` };
}

export async function terminalWorkerSubscribe(
  params: TerminalWorkerSubscribeParams,
  emit: EventEmitter,
): Promise<{
  key: string;
  ptyHandler: PtyDataHandler;
  joined: boolean;
  inputDelivery: TerminalInputDelivery;
}> {
  const { worker } = params;
  const key = terminalWorkerSubscriptionKey(params);
  const ptyOptions = await resolveWorkerPtyOptions(worker);
  const pane = await assertTmuxWorkerControlAllowed(worker, true);
  // Inventory supplies the coordinates; tmux checks the stable pane ID again
  // on the target host before attaching to those exact coordinates.
  if (!pane.paneId) throw new Error('Worker attachment requires a stable tmux pane ID');
  const selectTarget = `=${worker.session}:${pane.window}.${pane.pane}`;
  const payload = terminalDataPayload({ worker });
  const ptyHandler: PtyDataHandler = (data: string) => {
    emit('terminal.data', payload(data, Date.now()));
  };
  const { joined } = await subscribePty(
    key,
    params.worker.session,
    ptyHandler,
    params.cols,
    params.rows,
    { ...ptyOptions, workerPaneId: pane.paneId, selectTarget },
  );
  const inputDelivery: TerminalInputDelivery = usesNodeLink(worker.nodeId) ? 'pane' : 'pty';
  emit('terminal.mode', { worker: params.worker, mode: 'pty', inputDelivery });
  return { key, ptyHandler, joined, inputDelivery };
}

export function terminalWorkerUnsubscribeKey(params: {
  worker: { nodeId: string; target: string };
}): string {
  return terminalWorkerSubscriptionKey(params);
}

export async function terminalWorkerInput(params: TerminalWorkerInputParams): Promise<void> {
  const key = terminalWorkerSubscriptionKey(params);
  // In order per pane, so a batch resent after a lost reply waits for the original.
  await runInputInOrder(`worker:${key}`, async () => {
    await assertTmuxWorkerControlAllowed(params.worker);
    await writeSequencedInput(key, params.seq, () => workerInputLanding(key, params));
  });
}

async function workerInputLanding(
  key: string,
  { worker, data, seq }: TerminalWorkerInputParams,
): Promise<InputLanding> {
  if (hasPty(key) && !usesNodeLink(worker.nodeId)) {
    const ptyOptions = await resolveWorkerPtyOptions(worker);
    const local = !ptyOptions.sshTarget;
    const scrollScope = `worker:${key}`;
    // The worker pane keeps its own record of typed input, on the worker's machine.
    return {
      write: async () => {
        await runScrollInOrder(scrollScope, async () => {
          if (hasScrolledPanes(scrollScope)) {
            const command = tmuxExitCopyModeShellCommand(worker.target);
            const exitResult = ptyOptions.sshTarget
              ? await execFileArgv(remoteSshShellArgv(ptyOptions.sshTarget, command), {
                  timeout: 5_000,
                })
              : await execLocal(command, { timeout: 5_000 });
            assertTmuxExitCopyModeResult(exitResult, worker.target);
            clearTerminalScrolledScope(scrollScope);
          }
          writePty(key, data);
        });
      },
      record: machinePaneInputRecord(worker.target, worker.nodeId, local),
    };
  }
  const cleaned = stripClientTerminalReports(data);
  if (!cleaned) return { write: () => undefined, typesOnce: true };
  if (!getNode(worker.nodeId)) throw new Error(`node ${worker.nodeId} is not connected`);
  const typesOnce = workerNodeTypesInputOnce(worker);
  if (usesNodeLink(worker.nodeId)) {
    return {
      write: (dispatched) =>
        sendNodeLinkTerminalInput({
          data: cleaned,
          scrollScope: `worker:${key}`,
          dispatched,
          seq,
          writeDirect: (text, s, onDisp) => writeLinkedPty(key, worker, text, s, onDisp),
          sendFallback: (text) => sendWorkerTerminalInput(worker, text, dispatched, seq),
        }),
      typesOnce,
      ...(typesOnce ? {} : { record: UNRECORDED_PANE }),
    };
  }
  return {
    write: (dispatched) => sendWorkerTerminalInput(worker, cleaned, dispatched, seq),
    typesOnce,
    ...(typesOnce ? {} : { record: UNRECORDED_PANE }),
  };
}

/** Resizes the worker's PTY and returns its key, or undefined when no PTY is attached. */
export async function terminalWorkerResize(
  params: TerminalWorkerResizeParams,
): Promise<string | undefined> {
  await assertTmuxWorkerControlAllowed(params.worker);
  const key = terminalWorkerSubscriptionKey(params);
  if (hasPty(key)) {
    await resizePty(key, params.cols, params.rows);
    return key;
  }
  await resizeWorkerTerminal(params.worker, params.cols, params.rows);
  return undefined;
}

export async function terminalWorkerSnapshot(
  params: TerminalWorkerSnapshotParams,
): Promise<TerminalWorkerSnapshotResult> {
  await assertTmuxWorkerControlAllowed(params.worker);
  return {
    worker: params.worker,
    lines: await captureWorkerTerminal(params.worker, params.lines ?? 200),
    timestamp: Date.now(),
  };
}

async function execWorkerScrollFallback(
  worker: TmuxWorkerRef,
  direction: TerminalScrollDirection,
  lines: number,
): Promise<TerminalScrollOutcome> {
  const ptyOptions = await resolveWorkerPtyOptions(worker);
  const command = tmuxScrollShellCommand(worker.target, direction, lines);
  const result = ptyOptions.sshTarget
    ? await execFileArgv(remoteSshShellArgv(ptyOptions.sshTarget, command), { timeout: 5_000 })
    : await execLocal(command, { timeout: 5_000 });
  return parseTmuxScrollShellResult(result, worker.target);
}

export async function terminalWorkerScroll(
  params: TerminalWorkerScrollParams,
): Promise<TerminalScrollResult> {
  if (!params?.worker?.nodeId || !params.worker.session || !params.worker.target) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'worker ref with nodeId, session, and target is required',
    );
  }
  const { direction, lines } = parseTerminalScrollRequest(params);
  const key = terminalWorkerSubscriptionKey(params);
  const scrollScope = `worker:${key}`;
  return runScrollInOrder(scrollScope, async () => {
    await assertTmuxWorkerControlAllowed(params.worker);
    let outcome: TerminalScrollOutcome;
    if (getNode(params.worker.nodeId)) {
      try {
        outcome = await scrollWorkerTerminal(params.worker, direction, lines);
      } catch (error) {
        if (!isUnknownNodeMethodError(error)) throw error;
        if (usesNodeLink(params.worker.nodeId)) {
          throw new GatewayMethodError(
            'UNSUPPORTED_OPERATION',
            `Node ${params.worker.nodeId} does not support native tmux.scroll`,
          );
        }
        outcome = await execWorkerScrollFallback(params.worker, direction, lines);
      }
    } else if (usesNodeLink(params.worker.nodeId)) {
      throw new Error(`node ${params.worker.nodeId} is not connected`);
    } else {
      outcome = await execWorkerScrollFallback(params.worker, direction, lines);
    }
    const paneKey = outcome.paneId ?? params.worker.target;
    if (direction === 'up' && outcome.scrolled) markTerminalScrolled(scrollScope, paneKey);
    else if (direction === 'down' && !outcome.scrolled) clearTerminalScrolled(scrollScope, paneKey);
    return { scrolled: outcome.scrolled };
  });
}

export type { PtyDataHandler as WorkerTerminalPtyHandler } from '../runtime/pty-stream.js';
export { unsubscribePty as unsubscribeWorkerTerminalPty } from '../runtime/pty-stream.js';
