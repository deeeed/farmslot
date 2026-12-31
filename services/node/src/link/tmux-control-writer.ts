import { randomUUID } from 'node:crypto';

import {
  formatTerminalInputRecord,
  NodeLinkFailure,
  parseTerminalInputRecord,
  staleTerminalInputRecords,
  terminalInputRecordOption,
  type TerminalInputSequence,
} from '@farmslot/protocol';

import {
  isNotInModeError,
  isUnsupportedPasteFlagError,
  LEGACY_PASTE_FLAG_REPROBE_MS,
  type PasteFlagSupport,
  prepareLiteralTerminalPayload,
} from '../commands/terminal-input.js';
import {
  createPaneInputSequenceTracker,
  type PaneInputSequenceTracker,
} from '../commands/terminal-input-tracker.js';

import {
  type ControlPipe,
  isTmuxControlCommandError,
  openTmuxControlPipe,
  requestedWindowName,
} from './tmux-control-pipe.js';

export {
  type ParsedTmuxAttach,
  parseTmuxAttachArgv,
  requestedWindowName,
} from './tmux-control-pipe.js';

export const MAX_CONTROL_MODE_PAYLOAD_BYTES = 1024;
const SAFE_TMUX_TARGET_RE = /^[A-Za-z0-9_.:=%-]+$/u;

function encodeTmuxOctalString(text: string): string {
  return [...Buffer.from(text, 'utf8')].map((b) => `\\${b.toString(8).padStart(3, '0')}`).join('');
}

function preAdmissionFallback(message: string): NodeLinkFailure {
  return new NodeLinkFailure('TERMINAL_FALLBACK', message, { admitted: false });
}

async function cancelPaneCopyMode(pipe: ControlPipe, paneId: string): Promise<void> {
  try {
    await pipe.send(`send-keys -t ${paneId} -X cancel`);
  } catch (error) {
    // Pane may have left copy-mode concurrently between probe and cancel.
    if (!isNotInModeError(error)) throw error;
  }
}

async function ensurePaneNotInCopyMode(
  pipe: ControlPipe,
  paneId: string,
  probedInMode?: boolean,
): Promise<void> {
  if (probedInMode !== undefined) {
    if (probedInMode) await cancelPaneCopyMode(pipe, paneId);
    else pipe.markPaneModeClean(paneId);
    return;
  }
  if (pipe.isPaneModeClean(paneId)) return;
  const needsVersion = pipe.paneModeEventsSupported === undefined;
  const format = needsVersion ? '#{pane_in_mode}\t#{version}' : '#{pane_in_mode}';
  const raw = (await pipe.send(`display-message -p -t ${paneId} "${format}"`)).trim();
  const [inModeFlag, version] = raw.split('\t');
  if (needsVersion && version) pipe.setTmuxVersion(version);
  if (inModeFlag === '1') {
    await cancelPaneCopyMode(pipe, paneId);
    return;
  }
  pipe.markPaneModeClean(paneId);
}

async function checkSeqAndPaneSafety(
  pipe: ControlPipe,
  target: string,
  paneId: string,
  tracker: PaneInputSequenceTracker,
  seq?: TerminalInputSequence,
  probedInMode?: boolean,
): Promise<{ alreadyDelivered: boolean; hadStreamOnPane: boolean; option?: string }> {
  let option: string | undefined;
  let hadStreamOnPane = false;
  if (seq) {
    option = terminalInputRecordOption(seq.stream);
    let prev = tracker.get(paneId, seq.stream);
    hadStreamOnPane = prev !== undefined;
    if (prev === undefined) {
      const recorded = parseTerminalInputRecord(
        await pipe.send(`show-options -pqv -t ${paneId} ${option}`),
      );
      if (recorded !== null) prev = tracker.remember(target, paneId, seq.stream, recorded);
    }
    if (prev !== undefined && prev >= seq.n) {
      tracker.remember(target, paneId, seq.stream, prev);
      return { alreadyDelivered: true, hadStreamOnPane, option };
    }
  }
  await ensurePaneNotInCopyMode(pipe, paneId, probedInMode);
  return { alreadyDelivered: false, hadStreamOnPane, option };
}

async function recordControlReceiptAndMaybeGc(
  pipe: ControlPipe,
  paneId: string,
  option: string,
  seqN: number,
  hadStreamOnPane: boolean,
  tracker: PaneInputSequenceTracker,
): Promise<void> {
  const recordedAt = Date.now();
  try {
    await pipe.send(
      `set-option -p -t ${paneId} ${option} "${formatTerminalInputRecord(seqN, recordedAt)}"`,
    );
    if (tracker.shouldGc(paneId, recordedAt, hadStreamOnPane)) {
      const stale = staleTerminalInputRecords(await pipe.send(`show-options -p -t ${paneId}`));
      for (const name of stale) {
        await pipe.send(`set-option -p -u -t ${paneId} ${name}`);
      }
    }
  } catch (error) {
    // Keys are confirmed in the pane: failing here would only cause a duplicate resend.
    console.warn(
      `[tmux-control] typed but failed to persist receipt on ${paneId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function validateResolvedPane(
  paneId: string,
  binding: ReturnType<PaneInputSequenceTracker['getBinding']>,
  expectedPaneId?: string,
  attachedLabel = 'resolved',
): string {
  if (binding && binding.paneId !== paneId) {
    throw new Error(`Terminal target pane changed from ${binding.paneId} to ${paneId}`);
  }
  if (expectedPaneId && expectedPaneId !== paneId) {
    throw preAdmissionFallback(
      `Pinned pane mismatch: expected ${expectedPaneId}, ${attachedLabel} ${paneId}.`,
    );
  }
  return paneId;
}

async function resolveControlTargetPane(
  pipe: ControlPipe,
  target: string,
  explicitPaneId: string | undefined,
  tracker: PaneInputSequenceTracker,
  seq?: TerminalInputSequence,
  expectedPaneId?: string,
): Promise<{ paneId: string; probedInMode?: boolean }> {
  const binding = seq ? tracker.getBinding(target, seq.stream) : undefined;
  if (explicitPaneId) {
    return { paneId: validateResolvedPane(explicitPaneId, binding, expectedPaneId, 'attached') };
  }
  const cachedPane = pipe.getCachedTargetPane(target);
  if (cachedPane) {
    return { paneId: validateResolvedPane(cachedPane, binding, expectedPaneId) };
  }
  // Combine pane_id, pane_in_mode, version, and window_name into one control-mode round-trip.
  const expectedWindow = requestedWindowName(target);
  const raw = (
    await pipe
      .send(
        `display-message -p -t "${target}" "#{pane_id}\t#{pane_in_mode}\t#{version}\t#{window_name}"`,
      )
      .catch((error) => {
        throw preAdmissionFallback(
          `Could not resolve pane for ${target}: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
  ).trim();
  const [resolved, inModeFlag, version, resolvedWindow] = raw.split('\t');
  if (!resolved || !/^%\d+$/u.test(resolved)) {
    throw preAdmissionFallback(`Could not resolve pinned pane for ${target}.`);
  }
  if (expectedWindow && resolvedWindow !== expectedWindow) {
    pipe.invalidateTargetPane();
    throw preAdmissionFallback(
      `Window target mismatch for ${target}: expected ${expectedWindow}, resolved ${resolvedWindow ?? '(none)'}.`,
    );
  }
  if (version) pipe.setTmuxVersion(version);
  validateResolvedPane(resolved, binding, expectedPaneId);
  pipe.setCachedTargetPane(target, resolved);
  return { paneId: resolved, probedInMode: inModeFlag === '1' };
}

function handlePasteFailure(
  pipe: ControlPipe,
  paneId: string,
  bufferName: string,
  tracker: PaneInputSequenceTracker,
  error: unknown,
  seq?: TerminalInputSequence,
): never {
  pipe.invalidatePaneMode(paneId);
  pipe.invalidateTargetPane();
  // Best-effort buffer cleanup when tmux rejected paste on a live pipe; original error is rethrown below.
  if (isTmuxControlCommandError(error)) {
    void pipe.send(`delete-buffer -b ${bufferName}`).catch((cleanupError: unknown) => {
      console.warn(`[tmux-control] delete-buffer cleanup failed: ${String(cleanupError)}`);
    });
  }
  if (seq) tracker.invalidate(paneId, seq.stream);
  throw new NodeLinkFailure(
    'TERMINAL_WRITE_UNCERTAIN',
    `Terminal write did not confirm delivery: ${error instanceof Error ? error.message : String(error)}`,
  );
}

async function pipelinedSetAndPaste(
  pipe: ControlPipe,
  paneId: string,
  bufferName: string,
  payload: string,
  pasteSupport: PasteFlagSupport,
  tracker: PaneInputSequenceTracker,
  seq?: TerminalInputSequence,
): Promise<void> {
  const now = Date.now();
  const tryUnescaped =
    pasteSupport.supported !== false ||
    now - pasteSupport.checkedAt >= LEGACY_PASTE_FLAG_REPROBE_MS;
  const flags = tryUnescaped ? ['-d', '-r', '-S'] : ['-d', '-r'];
  // Pipeline set-buffer + paste-buffer in one stdin write (single IPC round-trip).
  // `paste-buffer -d -r -t %N` delivers only to the addressed pane even with synchronize-panes on.
  const [setPromise, pastePromise] = pipe.sendBatch([
    `set-buffer -b ${bufferName} "${encodeTmuxOctalString(payload)}"`,
    `paste-buffer ${flags.join(' ')} -b ${bufferName} -t ${paneId}`,
  ]);
  const [setRes, pasteRes] = await Promise.allSettled([setPromise!, pastePromise!]);
  if (setRes.status === 'rejected') {
    if (isTmuxControlCommandError(setRes.reason)) {
      throw preAdmissionFallback(
        `Tmux control set-buffer failed before admission: ${setRes.reason.message}`,
      );
    }
    handlePasteFailure(pipe, paneId, bufferName, tracker, setRes.reason, seq);
  }
  if (pasteRes.status === 'fulfilled') {
    if (tryUnescaped) Object.assign(pasteSupport, { supported: true, checkedAt: Date.now() });
    return;
  }
  if (tryUnescaped && isUnsupportedPasteFlagError(pasteRes.reason)) {
    Object.assign(pasteSupport, { supported: false, checkedAt: Date.now() });
    try {
      await pipe.send(`paste-buffer -d -r -b ${bufferName} -t ${paneId}`);
      return;
    } catch (retryError) {
      handlePasteFailure(pipe, paneId, bufferName, tracker, retryError, seq);
    }
  }
  handlePasteFailure(pipe, paneId, bufferName, tracker, pasteRes.reason, seq);
}

async function deliverControlWrite(
  pipe: ControlPipe,
  target: string,
  paneId: string,
  payload: string,
  tracker: PaneInputSequenceTracker,
  pasteSupport: PasteFlagSupport,
  seq?: TerminalInputSequence,
  probedInMode?: boolean,
): Promise<boolean> {
  let check: { alreadyDelivered: boolean; hadStreamOnPane: boolean; option?: string };
  try {
    check = await checkSeqAndPaneSafety(pipe, target, paneId, tracker, seq, probedInMode);
  } catch (error) {
    if (error instanceof NodeLinkFailure && error.code === 'TERMINAL_FALLBACK') throw error;
    throw preAdmissionFallback(
      `Tmux control pre-check failed before admission: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (check.alreadyDelivered) return false;
  if (payload.includes('\0')) {
    throw preAdmissionFallback('NUL byte payload uses buffer-backed tmux.send.');
  }

  const bufferName = `fs-ctl-${randomUUID().slice(0, 12)}`;
  await pipelinedSetAndPaste(pipe, paneId, bufferName, payload, pasteSupport, tracker, seq);
  if (seq && check.option) {
    tracker.remember(target, paneId, seq.stream, seq.n);
    await recordControlReceiptAndMaybeGc(
      pipe,
      paneId,
      check.option,
      seq.n,
      check.hadStreamOnPane,
      tracker,
    );
  }
  return true;
}

export interface TmuxControlWriter {
  write(text: string, seq?: TerminalInputSequence, expectedPaneId?: string): Promise<boolean>;
  /** Opens the control channel and resolves the target pane ahead of the first write. Two tries. */
  prewarm(): void;
  close(): void;
}

function prepareControlWritePayload(
  target: string,
  text: string,
  tracker: PaneInputSequenceTracker,
  seq?: TerminalInputSequence,
  expectedPaneId?: string,
): { skip: true; delivered: boolean } | { skip: false; payload: string } {
  if (expectedPaneId && !/^%\d+$/u.test(expectedPaneId)) {
    throw preAdmissionFallback('Expected pane ID must be a %N pane.');
  }
  if (seq) {
    const binding = tracker.getBinding(target, seq.stream);
    if (binding && binding.lastSeq >= seq.n) return { skip: true, delivered: false };
  }
  const payload = prepareLiteralTerminalPayload(text);
  if (!payload) return { skip: true, delivered: true };
  if (Buffer.byteLength(payload, 'utf8') > MAX_CONTROL_MODE_PAYLOAD_BYTES) {
    throw preAdmissionFallback('Large terminal paste uses buffer-backed tmux.send.');
  }
  return { skip: false, payload };
}

function controlAttachRefusal(
  target: string,
  closed: boolean,
  controlModeUnsupported: boolean,
): NodeLinkFailure | undefined {
  if (closed)
    return new NodeLinkFailure('TERMINAL_CLOSED', 'Terminal attachment is closed.', {
      admitted: false,
    });
  if (controlModeUnsupported)
    return new NodeLinkFailure(
      'UNSUPPORTED_OPERATION',
      'tmux does not support control-mode no-output attach.',
      { admitted: false },
    );
  if (!SAFE_TMUX_TARGET_RE.test(target))
    return preAdmissionFallback('Target requires buffer-backed tmux.send.');
  return undefined;
}

/**
 * Persistent `tmux -C attach-session -f no-output` input channel for a linked terminal attachment.
 * Pastes raw bytes into the pinned pane (`paste-buffer -d -r -S -t %N`), cancels copy-mode, and
 * shares durable `@farmslot_input_<stream>` receipts, pane bindings, and GC with `tmux.send`.
 */
export function createTmuxControlWriter(options: {
  binary: string;
  session: string;
  target: string;
  explicitPaneId?: string;
  env: Record<string, string>;
  tracker?: PaneInputSequenceTracker;
  pasteSupport?: PasteFlagSupport;
}): TmuxControlWriter {
  const tracker = options.tracker ?? createPaneInputSequenceTracker();
  const pasteSupport = options.pasteSupport ?? { checkedAt: 0 };
  let activePipe: ControlPipe | undefined;
  let readyPromise: Promise<ControlPipe> | undefined;
  let closed = false;
  let controlModeUnsupported = false;
  let prewarming = false;
  let prewarmsLeft = 2;
  let queue: Promise<unknown> = Promise.resolve();

  const ensurePipe = (): Promise<ControlPipe> => {
    const refusal = controlAttachRefusal(options.target, closed, controlModeUnsupported);
    if (refusal) return Promise.reject(refusal);
    if (readyPromise) return readyPromise;
    readyPromise = (async () => {
      const { pipe, initialAttach } = openTmuxControlPipe(
        options.binary,
        options.session,
        options.env,
        () => {
          activePipe = undefined;
          readyPromise = undefined;
        },
      );
      activePipe = pipe;
      await initialAttach;
      return pipe;
    })().catch((error) => {
      readyPromise = undefined;
      if (error instanceof NodeLinkFailure && error.code === 'UNSUPPORTED_OPERATION') {
        controlModeUnsupported = true;
        throw error;
      }
      if (error instanceof NodeLinkFailure && error.code === 'TERMINAL_FALLBACK') throw error;
      throw preAdmissionFallback(
        `Tmux control attach failed before admission: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    return readyPromise;
  };

  const writeOne = async (
    text: string,
    seq?: TerminalInputSequence,
    expectedPaneId?: string,
  ): Promise<boolean> => {
    if (closed) {
      throw new NodeLinkFailure('TERMINAL_CLOSED', 'Terminal attachment is closed.', {
        admitted: false,
      });
    }
    const prepared = prepareControlWritePayload(options.target, text, tracker, seq, expectedPaneId);
    if (prepared.skip) return prepared.delivered;
    const pipe = await ensurePipe();
    const { paneId, probedInMode } = await resolveControlTargetPane(
      pipe,
      options.target,
      options.explicitPaneId,
      tracker,
      seq,
      expectedPaneId,
    );
    return deliverControlWrite(
      pipe,
      options.target,
      paneId,
      prepared.payload,
      tracker,
      pasteSupport,
      seq,
      probedInMode,
    );
  };

  const prepare = async () => {
    if (closed) return;
    const pipe = await ensurePipe();
    const { target, explicitPaneId } = options;
    const pane = await resolveControlTargetPane(pipe, target, explicitPaneId, tracker);
    // A pane in copy mode stays there until a key arrives.
    if (pane.probedInMode === false) pipe.markPaneModeClean(pane.paneId);
  };

  return {
    write(text, seq, expectedPaneId) {
      const next = queue.then(() => writeOne(text, seq, expectedPaneId));
      queue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    prewarm() {
      if (prewarming || prewarmsLeft === 0) return;
      prewarming = true;
      prewarmsLeft -= 1;
      queue = queue.then(prepare).catch((error: unknown) => {
        prewarming = false;
        // No input is lost: the first write opens the channel again and reports its own failure.
        if (!closed) console.warn(`[node-link] terminal input not prewarmed: ${String(error)}`);
      });
    },
    close() {
      if (closed) return;
      closed = true;
      activePipe?.close('Terminal attachment closed.');
      activePipe = undefined;
      readyPromise = undefined;
    },
  };
}
