import type { DecisionAction } from '../contracts/runs.js';
import type { NativeSessionEvent, NativeSessionReadResult } from '../rpc/native-session.js';

/** Standardized machine-readable error code & blocked reason for HTTP 413 / oversized request payloads. */
export const CONTEXT_TOO_LARGE_ERROR_CODE = 'context-too-large' as const;

export const CONTEXT_TOO_LARGE_USER_ACTION =
  'Start a fresh worker session to replay this task; the current session context exceeds the provider request size limit.' as const;

export const MONITOR_CONTEXT_TOO_LARGE_REASON = 'context_too_large' as const;

export const MONITOR_CONTEXT_TOO_LARGE_DECISION_TYPE = 'monitor_context_too_large' as const;

export const FRESH_SESSION_REPLAY_ACTION = 'replay-fresh-session' as const;

export interface ContextTooLargeClassification {
  code: typeof CONTEXT_TOO_LARGE_ERROR_CODE;
  detail: string;
  httpStatusCode?: number;
}

export interface NativeSnapshotContextTooLarge {
  code: typeof CONTEXT_TOO_LARGE_ERROR_CODE;
  detail: string;
  observedAt?: number;
}

export interface ContextTooLargeErrorInput {
  errorCode?: unknown;
  text?: unknown;
  data?: unknown;
}

const MAX_DETAIL_LENGTH = 240;
const MAX_INSPECT_DEPTH = 5;

const PAYLOAD_TOO_LARGE_CODES = new Set([
  'context-too-large',
  'context_too_large',
  'request_too_large',
  'payload_too_large',
  'content_too_large',
  'contenttoolarge',
  'entity_too_large',
  'request_entity_too_large',
  'http_413',
  '413',
]);

const HTTP_STATUS_KEYS = [
  'httpStatusCode',
  'http_status_code',
  'statusCode',
  'status_code',
  'status',
] as const;

const ERROR_CODE_KEYS = [
  'errorCode',
  'error_code',
  'code',
  'type',
  'errorType',
  'error_type',
  'codexErrorInfo',
] as const;

const NESTED_ERROR_KEYS = ['error', 'cause', 'data', 'details'] as const;

const TEXT_PATTERNS: readonly RegExp[] = [
  /\bcontent\s*too\s*large\b/i,
  /\brequest_too_large\b/i,
  /\bpayload_too_large\b/i,
  /\bcontent_too_large\b/i,
  /\brequest_entity_too_large\b/i,
  /\bentity_too_large\b/i,
  /\brequest\s+entity\s+too\s+large\b/i,
  /\bpayload\s+too\s+large\b/i,
  /\brequest\s+(?:body\s+|payload\s+)?(?:is\s+)?too\s+large\b/i,
  /\brequest\s+exceeds\s+(?:the\s+)?maximum\s+size\b/i,
  /\bentity\s+too\s+large\b/i,
  /\bhttp(?:\/1\.[01]|\/2)?\s+413\b/i,
  /\bstatus(?:[_\s]?code)?\s*[:=]\s*413\b/i,
  /\bstatus\s+413\b/i,
  /\bapi\s+error\s*[:=]\s*413\b/i,
  /^\s*413(?:\s*[:\-–]|\s*$)/,
  /\b413\b.*\b(?:too\s+large|exceeds?\s+(?:the\s+)?(?:max|maximum|limit|size)|content\s*too\s*large|request_too_large|payload_too_large)\b/i,
  /\b(?:too\s+large|content\s*too\s*large|request_too_large|payload_too_large)\b.*\b413\b/i,
];

function sanitizeDetail(raw: string): string {
  const cleaned = raw.replace(/\s+/gu, ' ').trim();
  if (cleaned.length <= MAX_DETAIL_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_DETAIL_LENGTH - 1)}…`;
}

function isContextTooLargeCode(value: unknown): boolean {
  if (typeof value === 'number') return value === 413;
  if (typeof value !== 'string') return false;
  return PAYLOAD_TOO_LARGE_CODES.has(value.trim().toLowerCase());
}

function isContextTooLargeText(value: string): boolean {
  return TEXT_PATTERNS.some((pattern) => pattern.test(value));
}

function isHttp413Status(value: unknown): boolean {
  if (value === 413) return true;
  if (typeof value === 'string') return value.trim() === '413';
  return false;
}

interface PayloadScanResult {
  matched: boolean;
  httpStatusCode?: number;
  message?: string;
}

function extractMessageFromRecord(record: Record<string, unknown>): string | undefined {
  for (const key of ['message', 'error', 'additionalDetails', 'detail'] as const) {
    const val = record[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

function scanCodeKeys(
  record: Record<string, unknown>,
  seen: Set<unknown>,
  depth: number,
  message?: string,
): PayloadScanResult | undefined {
  for (const key of ERROR_CODE_KEYS) {
    const raw = record[key];
    if (isContextTooLargeCode(raw)) {
      return { matched: true, message: message ?? String(raw) };
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const nestedKey of Object.keys(raw as Record<string, unknown>)) {
        if (isContextTooLargeCode(nestedKey)) {
          return { matched: true, message: message ?? nestedKey };
        }
      }
      const nested = scanPayload(raw, seen, depth + 1);
      if (nested.matched) return { ...nested, message: nested.message ?? message };
    }
  }
  return undefined;
}

function scanNestedEntries(
  record: Record<string, unknown>,
  seen: Set<unknown>,
  depth: number,
  message?: string,
): PayloadScanResult | undefined {
  for (const key of NESTED_ERROR_KEYS) {
    if (record[key] === undefined) continue;
    const nested = scanPayload(record[key], seen, depth + 1);
    if (nested.matched) return { ...nested, message: nested.message ?? message };
  }
  if (Array.isArray(record.errors)) {
    for (const entry of record.errors) {
      const nested = scanPayload(entry, seen, depth + 1);
      if (nested.matched) return { ...nested, message: nested.message ?? message };
    }
  }
  return undefined;
}

function scanPayload(value: unknown, seen: Set<unknown>, depth: number): PayloadScanResult {
  if (value === null || value === undefined || depth > MAX_INSPECT_DEPTH) {
    return { matched: false };
  }
  if (typeof value === 'string') {
    return isContextTooLargeText(value)
      ? { matched: true, message: value }
      : { matched: false, message: value.trim() || undefined };
  }
  if (typeof value !== 'object' || seen.has(value)) {
    return { matched: false };
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = scanPayload(item, seen, depth + 1);
      if (nested.matched) return nested;
    }
    return { matched: false };
  }
  const record = value as Record<string, unknown>;
  const message = extractMessageFromRecord(record);
  for (const key of HTTP_STATUS_KEYS) {
    if (isHttp413Status(record[key])) {
      return { matched: true, httpStatusCode: 413, message };
    }
  }
  const fromCode = scanCodeKeys(record, seen, depth, message);
  if (fromCode) return fromCode;
  if (message && isContextTooLargeText(message)) {
    return { matched: true, message };
  }
  const fromNested = scanNestedEntries(record, seen, depth, message);
  if (fromNested) return fromNested;
  return { matched: false, message };
}

/**
 * Runner-agnostic classifier for HTTP 413 / payload-too-large / request-too-large
 * provider errors surfaced on native session errors or failed turn events.
 */
export function classifyContextTooLargeError(
  input: ContextTooLargeErrorInput,
): ContextTooLargeClassification | undefined {
  const textStr = typeof input.text === 'string' && input.text.trim() ? input.text.trim() : '';
  if (isContextTooLargeCode(input.errorCode)) {
    const detail = sanitizeDetail(
      textStr || 'Provider rejected request with HTTP 413 (payload too large)',
    );
    return { code: CONTEXT_TOO_LARGE_ERROR_CODE, detail };
  }
  const scanned = scanPayload(input.data, new Set<unknown>(), 0);
  if (scanned.matched) {
    const detail = sanitizeDetail(
      textStr || scanned.message || 'Provider rejected request with HTTP 413 (payload too large)',
    );
    return {
      code: CONTEXT_TOO_LARGE_ERROR_CODE,
      detail,
      ...(scanned.httpStatusCode !== undefined ? { httpStatusCode: scanned.httpStatusCode } : {}),
    };
  }
  if (textStr && isContextTooLargeText(textStr)) {
    return {
      code: CONTEXT_TOO_LARGE_ERROR_CODE,
      detail: sanitizeDetail(textStr),
    };
  }
  return undefined;
}

function parseEventTimestampMs(at: string | undefined): number | undefined {
  if (!at) return undefined;
  const parsed = Date.parse(at);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function classifyFailedSessionEvent(
  event: NativeSessionEvent,
): NativeSnapshotContextTooLarge | undefined {
  if (event.type === 'error' && event.data?.willRetry === true) return undefined;
  if (
    event.type !== 'error' &&
    !(event.type === 'turn.completed' && event.status === 'failed') &&
    !(event.type === 'session.closed' && event.status === 'failed')
  ) {
    return undefined;
  }
  const classified = classifyContextTooLargeError({
    errorCode: event.errorCode,
    text: event.text,
    data: event.data,
  });
  if (!classified) return undefined;
  return {
    code: CONTEXT_TOO_LARGE_ERROR_CODE,
    detail: classified.detail,
    observedAt: parseEventTimestampMs(event.at),
  };
}

/**
 * Detect whether a native worker session snapshot is wedged on HTTP 413 (`context-too-large`).
 * Primary signal is the standardized `session.errorCode === 'context-too-large'`; falls back to
 * inspecting recent failure events and terminal `session.error` for backward compatibility with
 * older hosts.
 */
export function detectNativeSnapshotContextTooLarge(
  snapshot: Pick<NativeSessionReadResult, 'session' | 'events'>,
): NativeSnapshotContextTooLarge | undefined {
  const events = snapshot.events ?? [];
  if (snapshot.session.errorCode === CONTEXT_TOO_LARGE_ERROR_CODE) {
    const latestMatch = [...events]
      .reverse()
      .find(
        (event) =>
          event.errorCode === CONTEXT_TOO_LARGE_ERROR_CODE ||
          event.type === 'error' ||
          (event.type === 'turn.completed' && event.status === 'failed'),
      );
    const detail = sanitizeDetail(
      snapshot.session.error?.trim() ||
        latestMatch?.text?.trim() ||
        'Provider rejected request with HTTP 413 (payload too large)',
    );
    return {
      code: CONTEXT_TOO_LARGE_ERROR_CODE,
      detail,
      observedAt: parseEventTimestampMs(latestMatch?.at),
    };
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === 'turn.completed' && event.status === 'completed') return undefined;
    const match = classifyFailedSessionEvent(event);
    if (match) return match;
    if (event.type === 'turn.started') return undefined;
  }
  if (snapshot.session.state === 'failed' && snapshot.session.error) {
    const classified = classifyContextTooLargeError({ text: snapshot.session.error });
    if (classified) {
      return { code: CONTEXT_TOO_LARGE_ERROR_CODE, detail: classified.detail };
    }
  }
  return undefined;
}

/** Operator actions presented when a worker session is blocked by HTTP 413 (`context-too-large`). */
export function contextTooLargeDecisionActions(): DecisionAction[] {
  return [
    {
      id: FRESH_SESSION_REPLAY_ACTION,
      label: 'Replay with Fresh Session',
      style: 'primary',
      description:
        'Stops the oversized worker session and replays dispatch in a brand-new runner session. Worktree changes and task files are preserved.',
    },
    {
      id: 'abort',
      label: 'Abort Run',
      style: 'danger',
      description: 'Cancel the run and stop its worker session.',
    },
  ];
}
