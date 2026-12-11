import type {
  PiImageContent,
  PiTextContent,
  PiToolResultEvent,
  PiToolResultEventResult,
} from './pi-types.js';

/**
 * Share of suspicious characters (C0 controls other than tab/newline/CR, plus U+FFFD from
 * invalid UTF-8 decoding) above which a text block is treated as binary output.
 */
export const BINARY_OUTPUT_RATIO = 0.1;

// C0 controls except \t (0x09), \n (0x0a), \r (0x0d).
const UNSAFE_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;
const SUSPICIOUS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\uFFFD]/g;

export function binaryOutputPlaceholder(text: string): string {
  return `[binary output omitted: ${Buffer.byteLength(text, 'utf8')} bytes]`;
}

function escapeControl(ch: string): string {
  return `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`;
}

/**
 * Make tool output safe to keep in session history: binary-looking text becomes a short
 * placeholder, and stray control characters (NUL included) become visible `\xNN` escapes.
 * Text without unsafe control characters is returned unchanged.
 */
export function sanitizeToolOutputText(text: string): string {
  const suspicious = text.match(SUSPICIOUS_RE)?.length ?? 0;
  if (suspicious > 0 && suspicious / text.length > BINARY_OUTPUT_RATIO) {
    return binaryOutputPlaceholder(text);
  }
  return text.replace(UNSAFE_CONTROL_RE, escapeControl);
}

/**
 * `tool_result` hook body. Runs before pi appends the tool result to the session, so a tool
 * that prints a binary file cannot leave NUL bytes in history that providers reject on every
 * later request. Returns `undefined` when nothing needed changing.
 */
export function sanitizeToolResultEvent(
  event: Pick<PiToolResultEvent, 'content'>,
): PiToolResultEventResult | undefined {
  let changed = false;
  const content = event.content.map((block): PiTextContent | PiImageContent => {
    if (block.type !== 'text') return block;
    const text = sanitizeToolOutputText(block.text);
    if (text === block.text) return block;
    changed = true;
    return { ...block, text };
  });
  return changed ? { content } : undefined;
}
