import { createHash } from 'node:crypto';

import { GIT_DIFF_ARGS, GIT_DIFF_COMMAND } from '@farmslot/agent-runtime/scripts/git-diff.cjs';
import {
  isRecord,
  reviewDiffHash,
  type ReviewDiffSnapshot,
  reviewSnapshotIdentityText,
} from '@farmslot/protocol';

import type { ExecResult } from '../core/exec.js';
import { farmNodeCommand } from '../core/farm-node.js';
import { shellQuote } from '../core/tmux.js';
import {
  cappedRunSourceDiffCommand,
  GIT_DIFF_TOO_LARGE_EXIT_CODE,
} from '../run-engine/diff-artifacts.js';

import { STREAM_REVIEW_DIFF_HASH_SCRIPT } from './diff-hash-script.js';

type UntrackedReviewFile = NonNullable<ReviewDiffSnapshot['untrackedFiles']>[number];

const DIFF_HEADER_PREFIX = 'diff --git ';
const BINARY_MARKER_RE = /^(?:GIT binary patch|Binary files .* differ)$/;
const INDEX_LINE_RE = /^index [0-9a-f]+\.\.[0-9a-f]+( [0-7]{6})?\n/gm;

export interface StreamedReviewDiffHashResult {
  diffHash: string;
  bytes: number;
}

interface CanonicalHashState {
  hash: ReturnType<typeof createHash>;
  bytes: number;
  lastChar: string;
  mode: 'header' | 'body-check' | 'body-stream';
  headerBuf: string;
  headerLine: string;
  linePrefix: string;
  pendingSurrogate: string;
}

function flushCanonicalHeader(state: CanonicalHashState, binary: boolean): void {
  if (!state.headerBuf) return;
  state.hash.update(
    binary ? state.headerBuf : state.headerBuf.replace(INDEX_LINE_RE, 'index text$1\n'),
  );
  state.headerBuf = '';
}

function consumeCanonicalHeaderLine(state: CanonicalHashState, line: string): void {
  const trimmed = line.endsWith('\n') ? line.slice(0, -1) : line;
  if (state.headerBuf.length > 0 && line.startsWith(DIFF_HEADER_PREFIX)) {
    flushCanonicalHeader(state, false);
    state.headerBuf = line;
    return;
  }
  if (line.startsWith('@@ ')) {
    flushCanonicalHeader(state, false);
    state.hash.update(line);
    state.mode = line.endsWith('\n') ? 'body-check' : 'body-stream';
    return;
  }
  if (BINARY_MARKER_RE.test(trimmed)) {
    flushCanonicalHeader(state, true);
    state.hash.update(line);
    state.mode = line.endsWith('\n') ? 'body-check' : 'body-stream';
    return;
  }
  state.headerBuf += line;
}

function pushCanonicalText(state: CanonicalHashState, chunk: string): void {
  if (!chunk) return;
  state.bytes += Buffer.byteLength(chunk);
  state.lastChar = chunk[chunk.length - 1] ?? '';
  let pos = 0;
  while (pos < chunk.length) {
    if (state.mode === 'header') {
      const nl = chunk.indexOf('\n', pos);
      if (nl === -1) {
        state.headerLine += chunk.slice(pos);
        pos = chunk.length;
      } else {
        const line = state.headerLine + chunk.slice(pos, nl + 1);
        state.headerLine = '';
        pos = nl + 1;
        consumeCanonicalHeaderLine(state, line);
      }
    } else if (state.mode === 'body-check') {
      const ch = chunk[pos]!;
      if (ch === '\n') {
        state.hash.update(`${state.linePrefix}\n`);
        state.linePrefix = '';
        pos += 1;
      } else if (ch === DIFF_HEADER_PREFIX[state.linePrefix.length]) {
        state.linePrefix += ch;
        pos += 1;
        if (state.linePrefix.length === DIFF_HEADER_PREFIX.length) {
          state.mode = 'header';
          state.headerLine = state.linePrefix;
          state.linePrefix = '';
        }
      } else {
        if (state.linePrefix) {
          state.hash.update(state.linePrefix);
          state.linePrefix = '';
        }
        state.mode = 'body-stream';
      }
    } else {
      const nl = chunk.indexOf('\n', pos);
      if (nl === -1) {
        state.hash.update(chunk.slice(pos));
        pos = chunk.length;
      } else {
        state.hash.update(chunk.slice(pos, nl + 1));
        pos = nl + 1;
        state.mode = 'body-check';
      }
    }
  }
}

/**
 * Streaming equivalent of `reviewDiffHash(reviewSnapshotIdentityText(diff, untrackedFiles))`.
 * Buffers only per-file diff headers (before `@@ ` or a binary marker) and streams hunk/binary
 * bodies directly into SHA-256 so multi-MB single-line or binary diffs run in O(1) memory.
 */
export function createCanonicalReviewDiffHashStream(): {
  push(chunk: string): void;
  finish(untrackedFiles?: ReadonlyArray<UntrackedReviewFile>): StreamedReviewDiffHashResult;
} {
  const state: CanonicalHashState = {
    hash: createHash('sha256'),
    bytes: 0,
    lastChar: '',
    mode: 'header',
    headerBuf: '',
    headerLine: '',
    linePrefix: '',
    pendingSurrogate: '',
  };

  const push = (chunk: string) => {
    if (!chunk) return;
    let text = state.pendingSurrogate + chunk;
    state.pendingSurrogate = '';
    if (text.length > 0 && /[\uD800-\uDBFF]/.test(text[text.length - 1]!)) {
      state.pendingSurrogate = text[text.length - 1]!;
      text = text.slice(0, -1);
    }
    pushCanonicalText(state, text);
  };

  const finish = (
    untrackedFiles: ReadonlyArray<UntrackedReviewFile> = [],
  ): StreamedReviewDiffHashResult => {
    if (state.pendingSurrogate) {
      const trailing = state.pendingSurrogate;
      state.pendingSurrogate = '';
      pushCanonicalText(state, trailing);
    }
    const diffBytes = state.bytes;
    if (untrackedFiles.length > 0) {
      const separator = diffBytes > 0 && state.lastChar !== '\n' ? '\n' : '';
      const manifest = [
        '# Farmslot untracked file manifest (Git mode, blob SHA, and JSON-encoded path)',
        ...untrackedFiles.map(
          ({ path: filePath, blobSha, mode: fileMode }) =>
            `# ${fileMode}\t${blobSha}\t${JSON.stringify(filePath)}`,
        ),
        '',
      ].join('\n');
      pushCanonicalText(state, `${separator}${manifest}`);
    }
    if (state.mode === 'header') {
      if (state.headerLine) {
        consumeCanonicalHeaderLine(state, state.headerLine);
        state.headerLine = '';
      }
      flushCanonicalHeader(state, false);
    } else if (state.mode === 'body-check' && state.linePrefix) {
      state.hash.update(state.linePrefix);
      state.linePrefix = '';
    }
    return { diffHash: state.hash.digest('hex'), bytes: diffBytes };
  };

  return { push, finish };
}

/**
 * Cap committed review diff output on the slot before emitting anything to stdout.
 * When the diff fits within `maxBytes`, prints the exact patch; otherwise prints 0 bytes to
 * stdout and exits with `GIT_DIFF_TOO_LARGE_EXIT_CODE` so callers can switch to on-slot
 * streaming canonical hashing without ever overflowing the node-link output window.
 */
export function cappedCommittedReviewDiffCommand(
  baseSha: string,
  headSha: string,
  maxBytes: number,
): string {
  const capturedRange = `${shellQuote(baseSha)} ${shellQuote(headSha)} -- ${shellQuote('.')}`;
  const script = [
    'set -euo pipefail',
    'export LC_ALL=C',
    'tmp=$(mktemp "${TMPDIR:-/tmp}/farmslot-review-diff.XXXXXX")',
    'trap \'rm -f "$tmp"\' EXIT',
    'set +e',
    `${GIT_DIFF_COMMAND} ${capturedRange} | head -c ${maxBytes + 1} > "$tmp"`,
    'pipe_status=("${PIPESTATUS[@]}")',
    'git_code=${pipe_status[0]:-1}',
    'head_code=${pipe_status[1]:-1}',
    'set -e',
    'bytes=$(wc -c < "$tmp" | tr -d \'[:space:]\')',
    `if [ "$bytes" -gt ${maxBytes} ]; then printf 'farmslot-diff-bytes=>%s\\n' ${maxBytes} >&2; exit ${GIT_DIFF_TOO_LARGE_EXIT_CODE}; fi`,
    'if [ "$git_code" -ne 0 ]; then exit "$git_code"; fi',
    'if [ "$head_code" -ne 0 ]; then exit "$head_code"; fi',
    'cat "$tmp"',
  ].join('\n');
  return `bash -c ${shellQuote(script)}`;
}

export interface StreamReviewDiffHashInput {
  baseSha: string;
  headSha: string;
  includeUncommitted: boolean;
  pathspecs: readonly string[];
  untrackedFiles: ReadonlyArray<UntrackedReviewFile>;
}

export function streamReviewDiffHashCommand(input: StreamReviewDiffHashInput): string {
  const payload = {
    baseSha: input.baseSha,
    headSha: input.headSha,
    gitDiffArgs: GIT_DIFF_ARGS,
    includeUncommitted: input.includeUncommitted,
    pathspecs: input.pathspecs,
    untrackedFiles: input.untrackedFiles,
  };
  return farmNodeCommand(
    `-e ${shellQuote(STREAM_REVIEW_DIFF_HASH_SCRIPT)} ${shellQuote(JSON.stringify(payload))}`,
  );
}

export function parseStreamedReviewDiffHashOutput(raw: string): StreamedReviewDiffHashResult {
  const parsed: unknown = JSON.parse(raw);
  if (
    !isRecord(parsed) ||
    typeof parsed.diffHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(parsed.diffHash) ||
    typeof parsed.bytes !== 'number' ||
    !Number.isSafeInteger(parsed.bytes) ||
    parsed.bytes < 0
  ) {
    throw new Error('Invalid streamed review diff hash output');
  }
  return { diffHash: parsed.diffHash, bytes: parsed.bytes };
}

export function isDiffTooLargeResult(result: ExecResult): boolean {
  return (
    result.exitCode === GIT_DIFF_TOO_LARGE_EXIT_CODE || /maxBuffer exceeded/i.test(result.stderr)
  );
}

export async function captureReviewDiffPayload(params: {
  exec: (command: string, options: { timeout: number; maxBuffer?: number }) => Promise<ExecResult>;
  baseSha: string;
  headSha: string;
  immutableRange: boolean;
  pathspecs: readonly string[];
  untrackedFiles: ReadonlyArray<UntrackedReviewFile>;
  maxBuffer: number;
  execMaxBuffer: number;
}): Promise<
  | { ok: true; diffHash: string; diffText?: string }
  | { ok: false; missingReason: string; error: string }
> {
  const {
    exec,
    baseSha,
    headSha,
    immutableRange,
    pathspecs,
    untrackedFiles,
    maxBuffer,
    execMaxBuffer,
  } = params;
  const fail = (result: ExecResult) => ({
    ok: false as const,
    missingReason: isDiffTooLargeResult(result) ? 'diff-artifact-too-large' : 'git-diff-failed',
    error: result.stderr || result.stdout,
  });
  const committed = await exec(cappedCommittedReviewDiffCommand(baseSha, headSha, maxBuffer), {
    timeout: 30_000,
    maxBuffer: execMaxBuffer,
  });
  const committedTooLarge = committed.exitCode !== 0 && isDiffTooLargeResult(committed);
  if (committed.exitCode !== 0 && !committedTooLarge) return fail(committed);
  const uncommitted =
    immutableRange || committedTooLarge
      ? { exitCode: 0, stdout: '', stderr: '' }
      : await exec(cappedRunSourceDiffCommand(headSha, pathspecs, maxBuffer), {
          timeout: 30_000,
          maxBuffer: execMaxBuffer,
        });
  const uncommittedTooLarge = uncommitted.exitCode !== 0 && isDiffTooLargeResult(uncommitted);
  if (uncommitted.exitCode !== 0 && !uncommittedTooLarge) return fail(uncommitted);
  if (committedTooLarge || uncommittedTooLarge) {
    const streamed = await exec(
      streamReviewDiffHashCommand({
        baseSha,
        headSha,
        includeUncommitted: !immutableRange,
        pathspecs,
        untrackedFiles,
      }),
      { timeout: 60_000 },
    );
    if (streamed.exitCode !== 0) return fail(streamed);
    return { ok: true, diffHash: parseStreamedReviewDiffHashOutput(streamed.stdout).diffHash };
  }
  const diffText = committed.stdout + uncommitted.stdout;
  return {
    ok: true,
    diffHash: reviewDiffHash(reviewSnapshotIdentityText(diffText, untrackedFiles)),
    diffText,
  };
}
