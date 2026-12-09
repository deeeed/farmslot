import type { NativeSessionEvent, NativeSessionTool } from '../rpc/native-session.js';
import { utf8ByteLength } from '../utf8-byte-length.js';

/** Maximum live output tail retained per in-progress tool from `tool.output.delta` chunks. */
export const MAX_TOOL_OUTPUT_DELTA_BYTES = 32 * 1024;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const NON_ASCII_RE = /[^\x00-\x7f]/;

/** Append a streaming tool output chunk while bounding the retained tail to `maxBytes` UTF-8 bytes. */
export function appendToolOutputTail(
  current: string,
  chunk: string,
  maxBytes = MAX_TOOL_OUTPUT_DELTA_BYTES,
): string {
  if (!chunk) return current;
  const combined = current + chunk;
  // Every UTF-16 code unit encodes to at most 3 UTF-8 bytes (surrogate pairs encode 2 units → 4 bytes),
  // so strings well below the cap need no UTF-8 scan or Uint8Array allocation.
  if (combined.length * 3 <= maxBytes) return combined;
  if (!NON_ASCII_RE.test(combined)) {
    return combined.length <= maxBytes ? combined : combined.slice(combined.length - maxBytes);
  }
  const encoded = utf8Encoder.encode(combined);
  if (encoded.byteLength <= maxBytes) return combined;
  let start = encoded.byteLength - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) so multi-byte code points never split.
  while (start < encoded.byteLength && (encoded[start] & 0xc0) === 0x80) start++;
  return utf8Decoder.decode(encoded.subarray(start));
}

/** Extract existing text from string or structured tool output (`{ stdout, stderr }`, text blocks) without stripping trailing newlines. */
function initialToolOutputText(output: unknown): string | undefined {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const { stdout, stderr } = output as Record<string, unknown>;
    const streams = [stdout, stderr].filter(
      (stream): stream is string => typeof stream === 'string' && stream.length > 0,
    );
    if (!streams.length) return undefined;
    if (streams.length === 1) return streams[0];
    return streams[0].endsWith('\n')
      ? `${streams[0]}${streams[1]}`
      : `${streams[0]}\n${streams[1]}`;
  }
  if (!Array.isArray(output)) return undefined;
  const texts = output.flatMap((block: unknown) => {
    const value = block && typeof block === 'object' ? (block as Record<string, unknown>) : {};
    const content =
      value.content && typeof value.content === 'object'
        ? (value.content as Record<string, unknown>)
        : {};
    const text = typeof value.text === 'string' ? value.text : content.text;
    return typeof text === 'string' ? [text] : [];
  });
  return texts.length ? texts.join('\n') : undefined;
}

/**
 * Apply one `tool.output.delta` chunk onto an in-progress tool, preserving any structured initial
 * text output (`{ stdout, stderr }` or text blocks) and bounding the live tail to `maxBytes`.
 */
export function applyToolOutputDelta(
  tool: NativeSessionTool | undefined,
  chunk: string,
  maxBytes = MAX_TOOL_OUTPUT_DELTA_BYTES,
): NativeSessionTool | undefined {
  if (!chunk) return undefined;
  const base = tool?.output === undefined ? '' : (initialToolOutputText(tool.output) ?? '');
  const nextOutput = appendToolOutputTail(base, chunk, maxBytes);
  return {
    ...(tool ?? { name: 'Tool' }),
    output: nextOutput,
  };
}

export const conversationJsonBytes = (value: unknown): number =>
  utf8ByteLength(JSON.stringify(value));

/** Compute exact UTF-8 JSON byte delta for a merged `tool.output.delta` chunk in O(chunk) time. */
export function toolOutputDeltaByteChange(
  previous: NativeSessionEvent,
  updated: NativeSessionEvent,
  chunk: string,
): number {
  const previousOutput = previous.tool?.output;
  const nextOutput = updated.tool?.output;
  if (typeof previousOutput === 'string' && typeof nextOutput === 'string') {
    const trimmedChars = previousOutput.length + chunk.length - nextOutput.length;
    if (trimmedChars === 0) return conversationJsonBytes(chunk) - 2;
    if (trimmedChars > 0 && trimmedChars <= previousOutput.length) {
      return (
        conversationJsonBytes(chunk) - conversationJsonBytes(previousOutput.slice(0, trimmedChars))
      );
    }
    return conversationJsonBytes(nextOutput) - conversationJsonBytes(previousOutput);
  }
  return conversationJsonBytes(updated) - conversationJsonBytes(previous);
}
