import { randomUUID } from 'node:crypto';

import {
  formatTerminalInputRecord,
  isTerminalInputStream,
  parseTerminalInputRecord,
  staleTerminalInputRecords,
  terminalInputRecordOption,
  type TerminalInputSequence,
} from '@farmslot/protocol';

type RunTmux = (args: string[], input?: string) => Promise<string>;

/** `tmux.send` with `seq`: the stream and number of a terminal input batch, or an error. */
export function requireInputSequence(value: unknown): TerminalInputSequence {
  const seq = value as Partial<TerminalInputSequence> | null;
  if (
    typeof seq !== 'object' ||
    seq === null ||
    !isTerminalInputStream(seq.stream) ||
    !Number.isSafeInteger(seq.n) ||
    seq.n! < 0
  )
    throw new Error(
      'seq needs a stream of 1-64 letters, digits, _ or - and a non-negative integer n',
    );
  return { stream: seq.stream, n: seq.n! };
}

/** Streams remembered per pane, and panes remembered, besides the record on each pane. */
const MAX_STREAMS_PER_PANE = 16;
const MAX_PANES = 512;
const MAX_STREAM_BINDINGS = MAX_PANES * MAX_STREAMS_PER_PANE;
/** Throttle stale pane-option GC on already-known streams to at most once per minute per pane. */
const STALE_RECORD_GC_INTERVAL_MS = 60_000;

/** tmux 3.0 added pane options, where the record is kept. */
export function tmuxKeepsPaneOptions(version: string): boolean {
  const match = /tmux (?:next-)?(\d+)\./.exec(version);
  return match ? Number(match[1]) >= 3 : /tmux master/.test(version);
}

const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';
const UNSAFE_PASTE_CONTROL_RE = new RegExp('[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]', 'g');
const UNSUPPORTED_PASTE_FLAG_RE = /unknown (?:flag|option)|illegal option|usage:/i;
const MISSING_BUFFER_RE = /can't find buffer|unknown buffer|no buffer/i;
const NOT_IN_MODE_RE = /not in a mode/i;
const LEGACY_PASTE_FLAG_REPROBE_MS = 60_000;

/**
 * Remembers per tmux runner whether `paste-buffer -S` (added alongside vis(3) control-char
 * sanitization in tmux 3.7) is supported. A `false` result expires after a short TTL so an
 * in-place tmux upgrade on a long-lived node daemon automatically re-enables `-S`.
 */
const pasteFlagSupport = new WeakMap<RunTmux, { supported: boolean; checkedAt: number }>();

function errorTextWithStderr(error: unknown): string {
  const parts: string[] = [];
  if (error instanceof Error) parts.push(error.message);
  if (error && typeof error === 'object' && 'stderr' in error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string') parts.push(stderr);
    else if (Buffer.isBuffer(stderr)) parts.push(stderr.toString('utf8'));
  }
  return parts.join('\n');
}

function isUnsupportedPasteFlagError(error: unknown): boolean {
  return UNSUPPORTED_PASTE_FLAG_RE.test(errorTextWithStderr(error));
}

function isMissingBufferError(error: unknown): boolean {
  return MISSING_BUFFER_RE.test(errorTextWithStderr(error));
}

function isNotInModeError(error: unknown): boolean {
  return NOT_IN_MODE_RE.test(errorTextWithStderr(error));
}

async function resolvePaneId(run: RunTmux, target: string): Promise<string> {
  const raw = (await run(['display-message', '-p', '-t', target, '#{pane_id}'])).trim();
  const candidate = raw.split('\t')[0]?.trim();
  return candidate && /^%\d+$/u.test(candidate) ? candidate : target;
}

async function probePaneMode(
  run: RunTmux,
  target: string,
): Promise<{ paneId: string; inMode: boolean }> {
  const raw = (
    await run(['display-message', '-p', '-t', target, '#{pane_id}\t#{pane_in_mode}'])
  ).trim();
  const [resolvedPaneId, inMode] = raw.split('\t');
  const paneId = resolvedPaneId && /^%\d+$/u.test(resolvedPaneId) ? resolvedPaneId : target;
  return { paneId, inMode: inMode === '1' };
}

async function isPaneInMode(run: RunTmux, paneId: string): Promise<boolean> {
  const raw = (await run(['display-message', '-p', '-t', paneId, '#{pane_in_mode}'])).trim();
  return raw === '1';
}

async function cancelCopyModeOnPane(run: RunTmux, paneId: string): Promise<void> {
  try {
    await run(['send-keys', '-t', paneId, '-X', 'cancel']);
  } catch (error) {
    if (!isNotInModeError(error)) throw error;
  }
}

/**
 * Resolves `target` to its stable tmux `pane_id` and exits copy-mode (`send-keys -X cancel`)
 * when `#{pane_in_mode}` is `'1'`, so live input always lands on the live view instead of typing
 * behind frozen scrollback. Ignores benign `not in a mode` race errors.
 */
export async function exitCopyModeIfActive(run: RunTmux, target: string): Promise<string> {
  const { paneId, inMode } = await probePaneMode(run, target);
  if (inMode) await cancelCopyModeOnPane(run, paneId);
  return paneId;
}

function sanitizeBracketedPasteBody(body: string): string {
  return body.replace(UNSAFE_PASTE_CONTROL_RE, '');
}

const COALESCED_PASTE_BOUNDARY = `${BRACKETED_PASTE_END}${BRACKETED_PASTE_START}`;

function trailingBracketedPasteEndPrefixLength(text: string): number {
  const maxPrefix = Math.min(text.length, BRACKETED_PASTE_END.length - 1);
  for (let len = maxPrefix; len > 0; len--) {
    if (text.endsWith(BRACKETED_PASTE_END.slice(0, len))) return len;
  }
  return 0;
}

function findBracketedPasteEnd(text: string, bodyStart: number): number {
  // Split only at an exact adjacent `\x1b[201~\x1b[200~` coalesced-paste boundary (0 bytes
  // between pastes, so clipboard text like `a\x1b[201~cmd\x03\x1b[200~b` can never smuggle raw
  // control bytes outside bracketed paste). Otherwise consume through the final `\x1b[201~`.
  const boundary = text.indexOf(COALESCED_PASTE_BOUNDARY, bodyStart);
  if (boundary !== -1) return boundary;
  const lastEnd = text.lastIndexOf(BRACKETED_PASTE_END);
  return lastEnd >= bodyStart ? lastEnd : -1;
}

/**
 * Prepares a raw terminal input batch for a single atomic pane write:
 * - Non-paste keystrokes (including `\r`, `\x03`, `\x15`, `\x7f`, `\x1b[A`, etc.) pass untouched.
 * - Inside every `\x1b[200~...\x1b[201~` bracketed clipboard paste (and any unclosed trailing
 *   `\x1b[200~...` fragment, preserving any split trailing prefix of `\x1b[201~`), C0/DEL/ESC
 *   bytes other than `\t`, `\r`, `\n` are stripped so clipboard text can never act as live
 *   control keys or escape sequences even under `-S`, while keeping the outer bracketed-paste
 *   framing and multiple coalesced pastes intact in one write.
 */
export function prepareLiteralTerminalPayload(text: string): string {
  if (!text.includes(BRACKETED_PASTE_START)) return text;
  let result = '';
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(BRACKETED_PASTE_START, cursor);
    if (start === -1) {
      result += text.slice(cursor);
      break;
    }
    if (start > cursor) {
      result += text.slice(cursor, start);
    }
    const bodyStart = start + BRACKETED_PASTE_START.length;
    const end = findBracketedPasteEnd(text, bodyStart);
    if (end === -1) {
      const remainder = text.slice(bodyStart);
      const prefixLen = trailingBracketedPasteEndPrefixLength(remainder);
      const body = prefixLen > 0 ? remainder.slice(0, -prefixLen) : remainder;
      const tailPrefix = prefixLen > 0 ? remainder.slice(-prefixLen) : '';
      result += BRACKETED_PASTE_START + sanitizeBracketedPasteBody(body) + tailPrefix;
      break;
    }
    result +=
      BRACKETED_PASTE_START +
      sanitizeBracketedPasteBody(text.slice(bodyStart, end)) +
      BRACKETED_PASTE_END;
    cursor = end + BRACKETED_PASTE_END.length;
  }
  return result;
}

/**
 * Delivers one raw terminal input batch as a single atomic pane write via `load-buffer` +
 * `paste-buffer -d -r -S` (falling back to `-d -r` on tmux < 3.7 where `-S` does not exist and
 * raw bytes pass unchanged):
 * - Confined strictly to `-t target-pane` even when `synchronize-panes` is enabled.
 * - Never reinterprets key names (`Up`, `Enter`), command separators (`;`), or flags.
 * - Preserves control keys (`\x15`, `\x7f`, `\x03`, `\x1b[A`) verbatim while sanitizing control
 *   characters inside bracketed clipboard pastes (`\x1b[200~...\x1b[201~`) in-memory first.
 */
export async function writeLiteralTerminalInput(
  run: RunTmux,
  pane: string,
  text: string,
  now: () => number = Date.now,
  options: { skipCopyModeExit?: boolean } = {},
): Promise<void> {
  if (!text) return;
  const payload = prepareLiteralTerminalPayload(text);
  if (!payload) return;
  const targetPane = options.skipCopyModeExit ? pane : await exitCopyModeIfActive(run, pane);
  const buffer = `farmslot-input-${randomUUID()}`;
  try {
    await run(['load-buffer', '-b', buffer, '-'], payload);
    const cached = pasteFlagSupport.get(run);
    const shouldTryUnsanitized =
      !cached || cached.supported || now() - cached.checkedAt >= LEGACY_PASTE_FLAG_REPROBE_MS;
    if (shouldTryUnsanitized) {
      try {
        await run(['paste-buffer', '-d', '-r', '-S', '-b', buffer, '-t', targetPane]);
        pasteFlagSupport.set(run, { supported: true, checkedAt: now() });
        return;
      } catch (error) {
        if (!isUnsupportedPasteFlagError(error)) throw error;
        pasteFlagSupport.set(run, { supported: false, checkedAt: now() });
      }
    }
    await run(['paste-buffer', '-d', '-r', '-b', buffer, '-t', targetPane]);
  } catch (error) {
    try {
      await run(['delete-buffer', '-b', buffer]);
    } catch (cleanup) {
      if (!isMissingBufferError(cleanup)) {
        throw new AggregateError([error, cleanup], 'Terminal paste and buffer cleanup failed');
      }
    }
    throw error;
  }
}

/**
 * Types each (pane, stream, n) once. After typing a batch the pane records it in a user option, so
 * the same batch sent again after a lost reply, by this or a restarted gateway, is acknowledged
 * without typing; this process also remembers it, in case the record could not be set. A record
 * that cannot be read fails the batch untyped. Writes to one pane run in order, so a resend waits
 * for the write it repeats. A node restart between typing and recording forgets that batch.
 */
async function recordInputAndMaybeGc(
  run: RunTmux,
  paneId: string,
  option: string,
  seqN: number,
  recordedAt: number,
  hadStreamOnPane: boolean,
  lastGcAt: Map<string, number>,
): Promise<void> {
  try {
    await run([
      'set-option',
      '-p',
      '-t',
      paneId,
      option,
      formatTerminalInputRecord(seqN, recordedAt),
    ]);
    const previousGcAt = lastGcAt.get(paneId);
    if (
      !hadStreamOnPane ||
      previousGcAt === undefined ||
      recordedAt - previousGcAt >= STALE_RECORD_GC_INTERVAL_MS
    ) {
      lastGcAt.set(paneId, recordedAt);
      const stale = staleTerminalInputRecords(await run(['show-options', '-p', '-t', paneId]));
      for (const name of stale) await run(['set-option', '-p', '-u', '-t', paneId, name]);
    }
  } catch (error) {
    // The keys are in the pane: answering an error would only get them typed again.
    console.warn(
      `[tmux.send] typed but not recorded on ${paneId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function createTerminalInputWriter(run: RunTmux, now: () => number = Date.now) {
  const chains = new Map<string, Promise<unknown>>();
  const typed = new Map<string, Map<string, number>>();
  const streamBindings = new Map<string, { paneId: string; lastSeq: number }>();
  const lastGcAt = new Map<string, number>();

  function streamBindingKey(target: string, stream: string): string {
    return `${target}\0${stream}`;
  }

  function remember(target: string, paneId: string, seq: TerminalInputSequence): void {
    const streams = typed.get(paneId) ?? new Map<string, number>();
    const highestPaneSeq = Math.max(streams.get(seq.stream) ?? -1, seq.n);
    typed.delete(paneId);
    typed.set(paneId, streams);
    streams.delete(seq.stream);
    streams.set(seq.stream, highestPaneSeq);
    if (streams.size > MAX_STREAMS_PER_PANE) streams.delete(streams.keys().next().value!);
    if (typed.size > MAX_PANES) typed.delete(typed.keys().next().value!);

    const key = streamBindingKey(target, seq.stream);
    const previous = streamBindings.get(key);
    streamBindings.delete(key);
    streamBindings.set(key, {
      paneId: previous?.paneId ?? paneId,
      lastSeq: Math.max(previous?.lastSeq ?? -1, highestPaneSeq),
    });
    if (streamBindings.size > MAX_STREAM_BINDINGS) {
      streamBindings.delete(streamBindings.keys().next().value!);
    }
  }

  async function typeOnce(
    pane: string,
    text: string,
    enter: boolean,
    seq: TerminalInputSequence,
    literal: boolean,
  ): Promise<boolean> {
    if (literal && enter)
      throw new Error('Raw terminal input supplies Enter as a byte, not a named key');
    const binding = streamBindings.get(streamBindingKey(pane, seq.stream));
    // Already delivered in memory on this stream's original pane: acknowledge idempotently
    // without re-resolving or typing onto a different active pane.
    if (binding && binding.lastSeq >= seq.n) return false;
    const paneId =
      binding && binding.paneId === pane && /^%\d+$/u.test(pane)
        ? pane
        : await resolvePaneId(run, pane);
    if (binding && binding.paneId !== paneId) {
      throw new Error(`Terminal target pane changed from ${binding.paneId} to ${paneId}`);
    }
    const cachedSeq = typed.get(paneId)?.get(seq.stream);
    if (cachedSeq !== undefined && cachedSeq >= seq.n) {
      remember(pane, paneId, { stream: seq.stream, n: cachedSeq });
      return false;
    }
    const option = terminalInputRecordOption(seq.stream);
    // Once this process already owns `(paneId, seq.stream)` in memory, skip re-reading
    // `show-options -pqv` from tmux on every keystroke batch; restarts/new streams still read.
    if (cachedSeq === undefined) {
      const recorded = parseTerminalInputRecord(
        await run(['show-options', '-pqv', '-t', paneId, option]),
      );
      if (recorded !== null && recorded >= seq.n) {
        remember(pane, paneId, { stream: seq.stream, n: recorded });
        return false;
      }
    }
    // Check copy-mode AFTER receipt lookup, right before delivering bytes to the pinned pane.
    if (await isPaneInMode(run, paneId)) await cancelCopyModeOnPane(run, paneId);
    if (literal)
      await writeLiteralTerminalInput(run, paneId, text, now, { skipCopyModeExit: true });
    else await run(['send-keys', '-t', paneId, text, ...(enter ? ['Enter'] : [])]);
    const hadStreamOnPane = cachedSeq !== undefined;
    remember(pane, paneId, seq);
    await recordInputAndMaybeGc(run, paneId, option, seq.n, now(), hadStreamOnPane, lastGcAt);
    return true;
  }

  /** Resolves true when it typed the batch, false when the pane already had it. */
  return async function sendOnce(
    pane: string,
    text: string,
    enter: boolean,
    seq: TerminalInputSequence,
    literal = false,
  ): Promise<boolean> {
    const previous = chains.get(pane) ?? Promise.resolve();
    const current = previous.then(() => typeOnce(pane, text, enter, seq, literal));
    const settled = current.catch(() => undefined);
    chains.set(pane, settled);
    try {
      return await current;
    } finally {
      if (chains.get(pane) === settled) chains.delete(pane);
    }
  };
}
