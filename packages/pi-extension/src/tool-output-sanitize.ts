import type {
  PiImageContent,
  PiTextContent,
  PiToolResultEvent,
  PiToolResultEventResult,
} from './pi-types.js';

/**
 * Share of suspicious characters (C0 controls other than tab/newline/CR/ESC, plus U+FFFD from
 * invalid UTF-8 decoding) above which a text block is treated as binary output.
 */
const BINARY_OUTPUT_RATIO = 0.1;

// C0 controls except \t (0x09), \n (0x0a), \r (0x0d) and ESC (0x1b), so ANSI-colored text stays as is.
const UNSAFE_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f]/g;
const SUSPICIOUS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\uFFFD]/g;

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
    // Invalid UTF-8 is already decoded to U+FFFD here, so count characters, not original bytes.
    return `[binary output omitted: ${text.length} chars]`;
  }
  return text.replace(UNSAFE_CONTROL_RE, escapeControl);
}

/**
 * `tool_result` hook body. Runs before pi appends the tool result to the session, so a tool
 * that prints a binary file cannot leave NUL bytes in history that providers reject on every
 * later request. Returns `undefined` when nothing needed changing.
 */
export function sanitizeToolResultEvent(
  event: Pick<PiToolResultEvent, 'content' | 'structuredContent'>,
): PiToolResultEventResult | undefined {
  let changed = false;
  const content = event.content.map((block): PiTextContent | PiImageContent => {
    if (block.type !== 'text') return block;
    const text = sanitizeToolOutputText(block.text);
    if (text === block.text) return block;
    changed = true;
    return { ...block, text };
  });
  if (!changed) return undefined;
  // pi drops structuredContent when a handler replaces content without returning it. It never
  // reaches providers, and programmatic callers (codemode scripts) rely on it, so keep it as is.
  return event.structuredContent === undefined
    ? { content }
    : { content, structuredContent: event.structuredContent };
}
