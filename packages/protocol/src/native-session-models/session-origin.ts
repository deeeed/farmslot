import type {
  NativeSessionEvent,
  NativeSessionInstructions,
  NativeSessionOpeningPrompt,
} from '../rpc/native-session.js';
import { NATIVE_SESSION_OPENING_PROMPT_SNIPPET_MAX } from '../rpc/native-session-links.js';

export const NATIVE_OPENING_PROMPT_MAX_BYTES = 16 * 1024;
export const NATIVE_SYSTEM_PROMPT_MAX_BYTES = 16 * 1024;
export const NATIVE_INSTRUCTION_SOURCES_MAX_COUNT = 8;
export const NATIVE_OPENING_PROMPT_PREVIEW_MAX_CHARS = 140;

const utf8Encoder = new TextEncoder();

/** Truncate UTF-8 text safely without splitting Unicode code points or surrogate pairs. */
export function truncateUtf8Text(
  text: string,
  maxBytes: number,
  maxChars?: number,
): { text: string; truncated: boolean } {
  const safeMaxBytes = Math.max(0, Math.floor(maxBytes));
  const safeMaxChars =
    maxChars !== undefined && Number.isFinite(maxChars)
      ? Math.max(0, Math.floor(maxChars))
      : undefined;
  if (
    utf8Encoder.encode(text).byteLength <= safeMaxBytes &&
    (safeMaxChars === undefined || text.length <= safeMaxChars)
  ) {
    return { text, truncated: false };
  }
  let result = '';
  let byteCount = 0;
  let charCount = 0;
  for (const point of text) {
    const pointBytes = utf8Encoder.encode(point).byteLength;
    if (
      byteCount + pointBytes > safeMaxBytes ||
      (safeMaxChars !== undefined && charCount + 1 > safeMaxChars)
    ) {
      return { text: result, truncated: true };
    }
    result += point;
    byteCount += pointBytes;
    charCount += 1;
  }
  return { text: result, truncated: false };
}

function isOpeningPromptCandidate(event: NativeSessionEvent): boolean {
  return (
    (event.type === 'command.submitted' || event.type === 'command.accepted') &&
    typeof event.text === 'string' &&
    event.text.trim().length > 0
  );
}

/** Build a bounded `NativeSessionOpeningPrompt` from a single command event, if eligible. */
export function buildOpeningPromptFromEvent(
  event: NativeSessionEvent,
  options?: { maxBytes?: number; maxChars?: number },
): NativeSessionOpeningPrompt | undefined {
  if (!isOpeningPromptCandidate(event)) return undefined;
  const rawText = event.text ?? '';
  const maxBytes = options?.maxBytes ?? NATIVE_OPENING_PROMPT_MAX_BYTES;
  const bounded = truncateUtf8Text(rawText, maxBytes, options?.maxChars);
  const commandId = event.commandId?.trim() || `seq-${event.sequence}`;
  return {
    commandId,
    sequence: event.sequence,
    text: bounded.text,
    ...(event.at ? { at: event.at } : {}),
    ...(bounded.truncated ? { truncated: true } : {}),
  };
}

/**
 * Extract the earliest `command.submitted` or `command.accepted` event with non-empty text
 * from an event slice, bounded cleanly for transport and client caching.
 */
export function extractOpeningPromptFromEvents(
  events: readonly NativeSessionEvent[],
  maxChars?: number,
): NativeSessionOpeningPrompt | undefined {
  for (const event of events) {
    if (isOpeningPromptCandidate(event)) {
      return buildOpeningPromptFromEvent(event, { maxChars });
    }
  }
  return undefined;
}

/** Normalize and bound optional session instructions (system prompt + detected workspace files). */
export function normalizeNativeSessionInstructions(
  input: NativeSessionInstructions | undefined,
): NativeSessionInstructions | undefined {
  if (!input) return undefined;
  let truncated = Boolean(input.truncated);
  let systemPrompt: string | undefined;
  if (typeof input.systemPrompt === 'string') {
    const trimmed = input.systemPrompt.trim();
    if (trimmed) {
      const bounded = truncateUtf8Text(trimmed, NATIVE_SYSTEM_PROMPT_MAX_BYTES);
      systemPrompt = bounded.text;
      if (bounded.truncated) truncated = true;
    }
  }
  const seen = new Set<string>();
  const sources: string[] = [];
  for (const rawSource of input.sources ?? []) {
    if (typeof rawSource !== 'string') continue;
    const cleaned = rawSource.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    if (sources.length >= NATIVE_INSTRUCTION_SOURCES_MAX_COUNT) {
      truncated = true;
      break;
    }
    sources.push(cleaned);
  }
  if (!systemPrompt && !sources.length) return undefined;
  const sourceTargets = Object.entries(input.sourceTargets ?? {}).filter(
    ([source, target]) => sources.includes(source) && typeof target === 'string' && target,
  );
  return {
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(sources.length ? { sources } : {}),
    ...(sourceTargets.length ? { sourceTargets: Object.fromEntries(sourceTargets) } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

/** True when a session carries a non-empty system prompt or detected instruction sources. */
export function hasNativeSessionInstructions(
  instructions: NativeSessionInstructions | undefined,
): boolean {
  return Boolean(instructions?.systemPrompt?.trim() || instructions?.sources?.length);
}

/**
 * True when the pinned opening prompt banner should be displayed:
 * `openingPrompt` exists AND that command is NOT already visible in the active `events` window.
 */
export function shouldShowOpeningPromptBanner(input: {
  openingPrompt?: NativeSessionOpeningPrompt;
  events: readonly NativeSessionEvent[];
  historyBefore?: number;
}): boolean {
  const { openingPrompt, events } = input;
  if (!openingPrompt || !openingPrompt.text.trim()) return false;
  const syntheticId = `seq-${openingPrompt.sequence}`;
  const hasRealCommandId =
    Boolean(openingPrompt.commandId) && openingPrompt.commandId !== syntheticId;
  for (const event of events) {
    if (event.type !== 'command.submitted' && event.type !== 'command.accepted') continue;
    if (event.sequence === openingPrompt.sequence) return false;
    if (hasRealCommandId && event.commandId === openingPrompt.commandId) return false;
  }
  return true;
}

/** Collapse an opening prompt into a clean single-line summary preview for collapsed headers. */
export function formatOpeningPromptPreview(
  text: string,
  maxChars = NATIVE_OPENING_PROMPT_PREVIEW_MAX_CHARS,
): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const limit = Math.max(1, Math.floor(maxChars));
  if (collapsed.length <= limit) return collapsed;
  let result = '';
  let count = 0;
  for (const point of collapsed) {
    if (count + 1 >= limit) {
      return `${result.trimEnd()}…`;
    }
    result += point;
    count += 1;
  }
  return result;
}

/** Format an ISO opening-prompt timestamp as a short local clock time, or undefined if invalid. */
export function formatOpeningPromptTimestamp(at: string | undefined): string | undefined {
  if (!at) return undefined;
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** The prompt a session began with, as far as this client knows it. */
export interface NativeOriginalPrompt {
  text: string;
  at?: string;
  /** Said under the text when it is not the whole prompt. */
  notice?: string;
}

/** The original prompt to show: the journal's own, or the snippet kept with the session until then. */
export function nativeOriginalPrompt(
  openingPrompt: Pick<NativeSessionOpeningPrompt, 'text' | 'at' | 'truncated'> | undefined,
  snippet: string | undefined,
): NativeOriginalPrompt | undefined {
  if (openingPrompt?.text.trim())
    return {
      text: openingPrompt.text,
      ...(openingPrompt.at ? { at: openingPrompt.at } : {}),
      ...(openingPrompt.truncated ? { notice: formatOpeningPromptTruncatedNotice() } : {}),
    };
  if (!snippet?.trim()) return undefined;
  return {
    text: snippet,
    ...(snippet.trimEnd().length >= NATIVE_SESSION_OPENING_PROMPT_SNIPPET_MAX
      ? { notice: 'Only the start of the prompt is loaded.' }
      : {}),
  };
}

/** Shared truncation caption derived from `NATIVE_OPENING_PROMPT_MAX_BYTES`. */
export function formatOpeningPromptTruncatedNotice(): string {
  return `Prompt preview truncated at ${Math.round(NATIVE_OPENING_PROMPT_MAX_BYTES / 1024)} KiB.`;
}
