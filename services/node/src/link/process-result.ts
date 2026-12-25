import { createHash } from 'node:crypto';

import type {
  ExecResult,
  NodeLinkCommand,
  NodeLinkProcessInput,
  NodeLinkProcessSummary,
  NodeLinkProcessUpdate,
} from '@farmslot/protocol';

import { exec } from '../commands/exec.js';

export const INLINE_PROCESS_RESULT_MAX_BYTES = 128 * 1024;
const INLINE_FALLBACK_STDERR_MAX_BYTES = 32 * 1024;
const INLINE_FALLBACK_ENVELOPE_RESERVE_BYTES = 1024;

function trimToJsonBytes(text: string, maxJsonBytes: number, fromEnd: boolean): string {
  if (maxJsonBytes <= 0 || !text) return '';
  if (Buffer.byteLength(JSON.stringify(text)) <= maxJsonBytes) return text;
  let low = 0;
  let high = Math.min(text.length, maxJsonBytes);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    let candidate = fromEnd ? text.slice(text.length - mid) : text.slice(0, mid);
    if (fromEnd && candidate.length > 0 && /[\uDC00-\uDFFF]/.test(candidate[0]!)) {
      candidate = candidate.slice(1);
    } else if (!fromEnd && candidate.length > 0 && /[\uD800-\uDBFF]/.test(candidate.at(-1)!)) {
      candidate = candidate.slice(0, -1);
    }
    if (Buffer.byteLength(JSON.stringify(candidate)) <= maxJsonBytes) low = mid;
    else high = mid - 1;
  }
  let result = fromEnd ? text.slice(text.length - low) : text.slice(0, low);
  if (fromEnd && result.length > 0 && /[\uDC00-\uDFFF]/.test(result[0]!)) {
    result = result.slice(1);
  } else if (!fromEnd && result.length > 0 && /[\uD800-\uDBFF]/.test(result.at(-1)!)) {
    result = result.slice(0, -1);
  }
  return result;
}

/**
 * When `exec` stops streaming early (for example `maxBuffer` overflow, timeout, or forced
 * closeout) or appends post-stream diagnostic text to `stderr`, returning a
 * `streamed-process-result` digest would mismatch the gateway's streamed buffer and fail with
 * `RESULT_EXPIRED`. Return a bounded inline `ExecResult` preserving `exitCode` and the diagnostic
 * `stderr` tail instead.
 */
export function boundedInlineExecResult(result: ExecResult): ExecResult {
  const stderr = trimToJsonBytes(result.stderr, INLINE_FALLBACK_STDERR_MAX_BYTES, true);
  const stderrJsonBytes = Buffer.byteLength(JSON.stringify(stderr));
  const stdoutBudget = Math.max(
    0,
    INLINE_PROCESS_RESULT_MAX_BYTES - INLINE_FALLBACK_ENVELOPE_RESERVE_BYTES - stderrJsonBytes,
  );
  const stdout = trimToJsonBytes(result.stdout, stdoutBudget, false);
  return {
    exitCode: result.exitCode,
    stdout,
    stderr,
    ...(result.spawnErrorCode ? { spawnErrorCode: result.spawnErrorCode } : {}),
  };
}

export function processSummary(result: ExecResult): NodeLinkProcessSummary {
  const digest = (text: string) => ({
    bytes: Buffer.byteLength(text),
    sha256: createHash('sha256').update(text).digest('hex'),
  });
  return {
    kind: 'streamed-process-result',
    exitCode: result.exitCode,
    stdout: digest(result.stdout),
    stderr: digest(result.stderr),
  };
}

export async function runNodeLinkProcess(
  command: NodeLinkCommand,
  input: NodeLinkProcessInput,
  expiresAt: number,
  signal: AbortSignal,
  output?: (
    command: NodeLinkCommand,
    update: NodeLinkProcessUpdate,
    deliverySignal: AbortSignal,
  ) => void | Promise<void>,
  stdin?: string,
): Promise<ExecResult | NodeLinkProcessSummary> {
  let streamComplete = Boolean(output);
  const streamedBytes = { stdout: 0, stderr: 0 };
  const streamedHashes = {
    stdout: createHash('sha256'),
    stderr: createHash('sha256'),
  };
  const result = await exec(
    {
      argv: input.argv,
      cwd: input.cwd,
      requestScoped: true,
      timeout: Math.min(input.timeoutMs, Math.max(1, expiresAt - Date.now())),
      maxBuffer: input.maxOutputBytes,
      closeoutTimeoutMs: input.closeoutTimeoutMs,
      ...(input.environment ? { environment: input.environment } : {}),
      ...(stdin !== undefined ? { stdin } : {}),
    },
    output
      ? async (stream, text, deliverySignal) => {
          try {
            await output(command, { kind: 'output', stream, text }, deliverySignal);
            streamedBytes[stream] += Buffer.byteLength(text);
            streamedHashes[stream].update(text);
          } catch (error) {
            streamComplete = false;
            throw error;
          }
        }
      : undefined,
    signal,
  );
  if (Buffer.byteLength(JSON.stringify(result)) <= INLINE_PROCESS_RESULT_MAX_BYTES) {
    return result;
  }
  const summary = processSummary(result);
  if (
    streamComplete &&
    summary.stdout.bytes === streamedBytes.stdout &&
    summary.stderr.bytes === streamedBytes.stderr &&
    summary.stdout.sha256 === streamedHashes.stdout.digest('hex') &&
    summary.stderr.sha256 === streamedHashes.stderr.digest('hex')
  ) {
    return summary;
  }
  return boundedInlineExecResult(result);
}
