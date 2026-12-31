// methods/terminal-worker.ts — terminal-compatible worker-ref tmux control

import path from 'node:path';

import {
  NodeLinkFailure,
  type PoolConfig,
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
  type TmuxWorkerFilterConfig,
  type TmuxWorkerRef,
} from '@farmslot/protocol';
import { readCachedPoolFile } from '@farmslot/protocol/node/slot-by-repo';

import { poolDirectory, type RawPoolJson } from '../core/config.js';
import { execLocal, isLocal } from '../core/exec.js';
import { GatewayMethodError } from '../core/method-error.js';
import { poolFileName, resolveMachinePoolConfig } from '../fleet/machine-pool.js';
import { getNode } from '../fleet/machine-registry.js';
import { nodeLinkTurnedOff, usesNodeLink } from '../fleet/node-link-policy.js';
import { nodeLinkOffline } from '../fleet/node-transport-errors.js';
import { loadPoolConfigs } from '../fleet/state.js';
import {
  getLinkedPtyTarget,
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
  runInputInOrder,
  tmuxPaneInputRecord,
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
import { isLinkedPtyAuthorityCurrent, linkedPtyMatchesTarget } from './terminal-linked.js';
import {
  assertTerminalLinked,
  requireTerminalTransport,
  terminalLinkDisabled,
  usableTerminalKey,
} from './terminal-transport.js';
import { assertTmuxWorkerControlAllowed } from './tmux-workers.js';

type EventEmitter = (event: string, payload: unknown) => void;

export function terminalWorkerSubscriptionKey(params: {
  worker: { nodeId: string; target: string };
}): string {
  return `${params.worker.nodeId}:${params.worker.target}`;
}

type RawWorkerPoolFile = RawPoolJson & { tmux_workers?: unknown; tmuxWorkers?: unknown };

const STATIC_WORKER_FILTER_FIELDS = new Set(['nodeId', 'paneId']);

/**
 * Returns true when any include/exclude rule inspects mutable pane, session, or run-correlation
 * state (`session`, `target`, `cwd`, `command`, `title`, `windowName`, `pane`, `linked*`, or any
 * unknown matcher) that can change while a PTY stays attached.
 */
export function tmuxWorkerFilterHasDynamicRules(
  config: TmuxWorkerFilterConfig | undefined,
): boolean {
  if (!config) return false;
  const rules = [...(config.include ?? []), ...(config.exclude ?? [])];
  return rules.some((rule) =>
    Object.entries(rule).some(
      ([field, pattern]) =>
        typeof pattern === 'string' &&
        pattern.length > 0 &&
        !STATIC_WORKER_FILTER_FIELDS.has(field),
    ),
  );
}

/**
 * Local O(1) authority fence for an attached node-link worker PTY when `tmuxWorkers` has only
 * static identity rules (or is unrestricted). When dynamic pane/run matchers are configured,
 * keeps full live `assertTmuxWorkerControlAllowed` evaluation on input and output.
 */
function buildLinkedWorkerPtyOptions(worker: TmuxWorkerRef, pool: PoolConfig): PtyAttachOptions {
  const live: PtyAttachOptions = {
    nodeId: worker.nodeId,
    assertCurrent: async () => {
      assertTerminalLinked(worker.nodeId);
      await assertTmuxWorkerControlAllowed(worker);
    },
  };
  if (tmuxWorkerFilterHasDynamicRules(pool.tmuxWorkers)) {
    return live;
  }
  const file = poolFileName(pool);
  const poolPath = file
    ? path.isAbsolute(file)
      ? file
      : path.join(poolDirectory(), file)
    : undefined;
  const initialEntry = poolPath ? readCachedPoolFile<RawWorkerPoolFile>(poolPath) : undefined;
  const initialNode = getNode(worker.nodeId);
  if (!poolPath || !initialEntry || !initialNode) {
    return live;
  }
  const initialMachine = pool.machine;
  const initialFilterJson = JSON.stringify(
    initialEntry.pool.tmux_workers ?? initialEntry.pool.tmuxWorkers ?? null,
  );
  return {
    nodeId: worker.nodeId,
    assertCurrent: () => {
      if (!usesNodeLink(worker.nodeId)) {
        throw new GatewayMethodError('STALE_AUTHORITY', 'Worker terminal transport changed');
      }
      const currentNode = getNode(worker.nodeId);
      if (!currentNode || currentNode !== initialNode || !currentNode.observationAuthority?.()) {
        throw new NodeLinkFailure('STALE_SOCKET', 'Worker terminal node connection changed');
      }
      const currentPool = readCachedPoolFile<RawWorkerPoolFile>(poolPath)?.pool;
      if (
        !currentPool ||
        currentPool.machine !== initialMachine ||
        JSON.stringify(currentPool.tmux_workers ?? currentPool.tmuxWorkers ?? null) !==
          initialFilterJson
      ) {
        throw new GatewayMethodError('STALE_AUTHORITY', 'Worker terminal policy changed');
      }
    },
  };
}

async function hasVerifiedLinkedWorkerPty(key: string, worker: TmuxWorkerRef): Promise<boolean> {
  if (!usesNodeLink(worker.nodeId) || !hasPty(key)) return false;
  const attached = getLinkedPtyTarget(key);
  if (!attached || !linkedPtyMatchesTarget(attached, worker.nodeId, worker.session, worker.target))
    return false;
  return isLinkedPtyAuthorityCurrent(attached.assertCurrent);
}

async function resolveWorkerPtyOptions(worker: TmuxWorkerRef): Promise<PtyAttachOptions> {
  const pools = await loadPoolConfigs();
  const pool = resolveMachinePoolConfig(pools, worker.nodeId);
  if (!pool) throw new Error(`pool config for tmux worker node ${worker.nodeId} was not found`);
  if (usesNodeLink(worker.nodeId)) return buildLinkedWorkerPtyOptions(worker, pool);
  if (isLocal(pool.host, pool.machine)) return {};
  throw terminalLinkDisabled(pool.machine);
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
  const inputDelivery: TerminalInputDelivery = ptyOptions.nodeId ? 'pane' : 'pty';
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
    const attachedReady = await hasVerifiedLinkedWorkerPty(key, params.worker);
    if (!attachedReady) {
      await assertTmuxWorkerControlAllowed(params.worker);
    }
    await writeSequencedInput(key, params.seq, () =>
      workerInputLanding(key, params, attachedReady),
    );
  });
}

async function workerInputLanding(
  key: string,
  { worker, data, seq }: TerminalWorkerInputParams,
  attachedReady: boolean,
): Promise<InputLanding> {
  if (hasPty(key) && !usesNodeLink(worker.nodeId)) {
    usableTerminalKey(key);
    const scrollScope = `worker:${key}`;
    // The worker pane keeps its own record of typed input.
    return {
      write: async () => {
        await runScrollInOrder(scrollScope, async () => {
          if (hasScrolledPanes(scrollScope)) {
            const command = tmuxExitCopyModeShellCommand(worker.target);
            const exitResult = await execLocal(command, { timeout: 5_000 });
            assertTmuxExitCopyModeResult(exitResult, worker.target);
            clearTerminalScrolledScope(scrollScope);
          }
          writePty(key, data);
        });
      },
      record: tmuxPaneInputRecord(worker.target, (command) =>
        execLocal(command, { timeout: 5_000 }),
      ),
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
          writeDirect: (text, s, onDisp) =>
            attachedReady ? writeLinkedPty(key, worker, text, s, onDisp) : Promise.resolve(false),
          sendFallback: async (text) => {
            if (attachedReady) await assertTmuxWorkerControlAllowed(worker);
            await sendWorkerTerminalInput(worker, text, dispatched, seq);
          },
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

/** Scrolls a worker on this machine without its node. A remote worker has no other path. */
async function execLocalWorkerScroll(
  worker: TmuxWorkerRef,
  direction: TerminalScrollDirection,
  lines: number,
): Promise<TerminalScrollOutcome> {
  const command = tmuxScrollShellCommand(worker.target, direction, lines);
  const result = await execLocal(command, { timeout: 5_000 });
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
    const { nodeId } = params.worker;
    const linked = usesNodeLink(nodeId);
    // A node without a pool file may scroll; one whose file the loader rejects keeps its setting.
    const pool = resolveMachinePoolConfig(await loadPoolConfigs(), nodeId);
    const local = !linked && pool !== null && isLocal(pool.host, pool.machine);
    if (pool || nodeLinkTurnedOff(nodeId)) requireTerminalTransport(nodeId, local, linked);
    let outcome: TerminalScrollOutcome;
    if (getNode(nodeId)) {
      try {
        outcome = await scrollWorkerTerminal(params.worker, direction, lines);
      } catch (error) {
        if (!isUnknownNodeMethodError(error)) throw error;
        if (!local) {
          throw new GatewayMethodError(
            'UNSUPPORTED_OPERATION',
            `Node ${nodeId} does not support native tmux.scroll`,
          );
        }
        outcome = await execLocalWorkerScroll(params.worker, direction, lines);
      }
    } else if (local) {
      outcome = await execLocalWorkerScroll(params.worker, direction, lines);
    } else {
      throw nodeLinkOffline(nodeId, false, { admitted: false });
    }
    const paneKey = outcome.paneId ?? params.worker.target;
    if (direction === 'up' && outcome.scrolled) markTerminalScrolled(scrollScope, paneKey);
    else if (direction === 'down' && !outcome.scrolled) clearTerminalScrolled(scrollScope, paneKey);
    return { scrolled: outcome.scrolled };
  });
}

export type { PtyDataHandler as WorkerTerminalPtyHandler } from '../runtime/pty-stream.js';
export { unsubscribePty as unsubscribeWorkerTerminalPty } from '../runtime/pty-stream.js';
