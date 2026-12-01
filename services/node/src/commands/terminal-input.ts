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

function sanitizeBracketedPasteBody(body: string): string {
  return body.replace(UNSAFE_PASTE_CONTROL_RE, (char) => {
    const code = char.charCodeAt(0);
    return code === 0x7f ? '^?' : `^${String.fromCharCode(code + 0x40)}`;
  });
}

type TerminalInputSegment = { kind: 'raw' | 'paste'; text: string };

/**
 * Splits a raw terminal batch into ordered raw-keystroke and bracketed-paste segments so
 * coalesced batches containing multiple pastes (`\x1b[200~a\x1b[201~\x1b[200~b\x1b[201~`) or
 * pastes followed by keys (`\x1b[200~a\x1b[201~\r`) preserve separate paste boundaries while
 * keeping embedded `\x1b[201~` breakout sequences inside a single paste sanitized.
 */
function splitTerminalInputSegments(text: string): TerminalInputSegment[] {
  if (!text.includes(BRACKETED_PASTE_START)) return [{ kind: 'raw', text }];
  const segments: TerminalInputSegment[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(BRACKETED_PASTE_START, cursor);
    if (start === -1) {
      segments.push({ kind: 'raw', text: text.slice(cursor) });
      break;
    }
    if (start > cursor) {
      segments.push({ kind: 'raw', text: text.slice(cursor, start) });
    }
    const bodyStart = start + BRACKETED_PASTE_START.length;
    const nextStart = text.indexOf(BRACKETED_PASTE_START, bodyStart);
    const searchLimit = nextStart === -1 ? text.length : nextStart;
    const end =
      searchLimit >= bodyStart + BRACKETED_PASTE_END.length
        ? text.lastIndexOf(BRACKETED_PASTE_END, searchLimit - BRACKETED_PASTE_END.length)
        : -1;
    if (end < bodyStart) {
      // Unclosed bracketed paste split across batches: keep untouched as raw bytes.
      segments.push({ kind: 'raw', text: text.slice(start, searchLimit) });
      cursor = searchLimit;
      continue;
    }
    segments.push({ kind: 'paste', text: text.slice(bodyStart, end) });
    cursor = end + BRACKETED_PASTE_END.length;
  }
  return segments;
}

async function writeBufferSegment(
  run: RunTmux,
  pane: string,
  segment: TerminalInputSegment,
  now: () => number,
): Promise<void> {
  const payload =
    segment.kind === 'paste' ? sanitizeBracketedPasteBody(segment.text) : segment.text;
  if (!payload) return;
  const buffer = `farmslot-input-${randomUUID()}`;
  try {
    await run(['load-buffer', '-b', buffer, '-'], payload);
    if (segment.kind === 'paste') {
      // -r preserves LF bytes; -p re-wraps in bracketed paste when the pane requested ?2004h;
      // omitting -S keeps tmux's vis(3) control-character sanitization active.
      await run(['paste-buffer', '-d', '-r', '-p', '-b', buffer, '-t', pane]);
      return;
    }
    const cached = pasteFlagSupport.get(run);
    const shouldTryUnsanitized =
      !cached || cached.supported || now() - cached.checkedAt >= LEGACY_PASTE_FLAG_REPROBE_MS;
    if (shouldTryUnsanitized) {
      try {
        await run(['paste-buffer', '-d', '-r', '-S', '-b', buffer, '-t', pane]);
        pasteFlagSupport.set(run, { supported: true, checkedAt: now() });
        return;
      } catch (error) {
        if (!isUnsupportedPasteFlagError(error)) throw error;
        pasteFlagSupport.set(run, { supported: false, checkedAt: now() });
      }
    }
    await run(['paste-buffer', '-d', '-r', '-b', buffer, '-t', pane]);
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
 * Delivers one raw terminal input batch into the target pane without triggering
 * `synchronize-panes` broadcasts and without reinterpreting key names (`Up`, `Enter`) or
 * command separators (`;`).
 *
 * - Bracketed clipboard pastes (`\x1b[200~...\x1b[201~`) stay on the sanitized `paste-buffer -d -r -p`
 *   path (never `-S`) so pasted control characters cannot execute as live control keys or break
 *   out of bracketed paste.
 * - Interactive keystrokes and control sequences use `paste-buffer -d -r -S` (falling back to
 *   `paste-buffer -d -r` on tmux < 3.7 where `-S` does not exist and raw bytes pass unchanged)
 *   so `\x15`, `\x7f`, `\x03`, `\x1b[A`, etc. are delivered verbatim as a single atomic pane write.
 */
export async function writeLiteralTerminalInput(
  run: RunTmux,
  pane: string,
  text: string,
  now: () => number = Date.now,
): Promise<void> {
  if (!text) return;
  for (const segment of splitTerminalInputSegments(text)) {
    await writeBufferSegment(run, pane, segment, now);
  }
}

/**
 * Types each (pane, stream, n) once. After typing a batch the pane records it in a user option, so
 * the same batch sent again after a lost reply, by this or a restarted gateway, is acknowledged
 * without typing; this process also remembers it, in case the record could not be set. A record
 * that cannot be read fails the batch untyped. Writes to one pane run in order, so a resend waits
 * for the write it repeats. A node restart between typing and recording forgets that batch.
 */
export function createTerminalInputWriter(run: RunTmux, now: () => number = Date.now) {
  const chains = new Map<string, Promise<unknown>>();
  const typed = new Map<string, Map<string, number>>();

  function remember(pane: string, seq: TerminalInputSequence): void {
    const streams = typed.get(pane) ?? new Map<string, number>();
    typed.delete(pane);
    typed.set(pane, streams);
    streams.delete(seq.stream);
    streams.set(seq.stream, seq.n);
    if (streams.size > MAX_STREAMS_PER_PANE) streams.delete(streams.keys().next().value!);
    if (typed.size > MAX_PANES) typed.delete(typed.keys().next().value!);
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
    if ((typed.get(pane)?.get(seq.stream) ?? -1) >= seq.n) return false;
    const option = terminalInputRecordOption(seq.stream);
    const recorded = parseTerminalInputRecord(
      await run(['show-options', '-pqv', '-t', pane, option]),
    );
    if (recorded !== null && recorded >= seq.n) return false;
    if (literal) await writeLiteralTerminalInput(run, pane, text, now);
    else await run(['send-keys', '-t', pane, text, ...(enter ? ['Enter'] : [])]);
    remember(pane, seq);
    try {
      await run(['set-option', '-p', '-t', pane, option, formatTerminalInputRecord(seq.n, now())]);
      const stale = staleTerminalInputRecords(await run(['show-options', '-p', '-t', pane]));
      for (const name of stale) await run(['set-option', '-p', '-u', '-t', pane, name]);
    } catch (error) {
      // The keys are in the pane: answering an error would only get them typed again.
      console.warn(
        `[tmux.send] typed but not recorded on ${pane}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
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
