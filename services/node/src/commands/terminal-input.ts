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

/**
 * Remembers per tmux runner whether `paste-buffer -S` (added alongside vis(3) control-char
 * sanitization in tmux 3.7) is supported. Older tmux versions reject `-S` and already deliver
 * raw bytes with `paste-buffer -d -r`.
 */
const supportsUnsanitizedPasteFlag = new WeakMap<RunTmux, boolean>();

function isUnsupportedPasteFlagError(error: unknown): boolean {
  const parts: string[] = [];
  if (error instanceof Error) parts.push(error.message);
  if (error && typeof error === 'object' && 'stderr' in error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string') parts.push(stderr);
    else if (Buffer.isBuffer(stderr)) parts.push(stderr.toString('utf8'));
  }
  return UNSUPPORTED_PASTE_FLAG_RE.test(parts.join('\n'));
}

function sanitizeBracketedPasteBody(body: string): string {
  return body.replace(UNSAFE_PASTE_CONTROL_RE, (char) => {
    const code = char.charCodeAt(0);
    return code === 0x7f ? '^?' : `^${String.fromCharCode(code + 0x40)}`;
  });
}

function extractBracketedPasteBody(text: string): string | null {
  if (!text.startsWith(BRACKETED_PASTE_START) || !text.endsWith(BRACKETED_PASTE_END)) return null;
  if (text.length < BRACKETED_PASTE_START.length + BRACKETED_PASTE_END.length) return null;
  return text.slice(BRACKETED_PASTE_START.length, text.length - BRACKETED_PASTE_END.length);
}

/**
 * Delivers one raw terminal input batch atomically into the target pane without triggering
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
): Promise<void> {
  if (!text) return;
  const bracketedBody = extractBracketedPasteBody(text);
  const payload = bracketedBody === null ? text : sanitizeBracketedPasteBody(bracketedBody);
  if (!payload) return;
  const buffer = `farmslot-input-${randomUUID()}`;
  await run(['load-buffer', '-b', buffer, '-'], payload);
  try {
    if (bracketedBody !== null) {
      // -r preserves LF bytes; -p re-wraps in bracketed paste when the pane requested ?2004h;
      // omitting -S keeps tmux's vis(3) control-character sanitization active.
      await run(['paste-buffer', '-d', '-r', '-p', '-b', buffer, '-t', pane]);
      return;
    }
    if (supportsUnsanitizedPasteFlag.get(run) !== false) {
      try {
        await run(['paste-buffer', '-d', '-r', '-S', '-b', buffer, '-t', pane]);
        supportsUnsanitizedPasteFlag.set(run, true);
        return;
      } catch (error) {
        if (!isUnsupportedPasteFlagError(error)) throw error;
        supportsUnsanitizedPasteFlag.set(run, false);
      }
    }
    await run(['paste-buffer', '-d', '-r', '-b', buffer, '-t', pane]);
  } catch (error) {
    try {
      await run(['delete-buffer', '-b', buffer]);
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], 'Terminal paste and buffer cleanup failed');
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
    if (literal) await writeLiteralTerminalInput(run, pane, text);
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
