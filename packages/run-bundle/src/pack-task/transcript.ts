// One opt-in runner transcript. Only the named file is read; nothing searches for one.
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { isRecord, type RunBundleTranscriptRunner } from '@farmslot/protocol';

import { sha256Text } from '../hashing.js';

import {
  decodeText,
  isPrivateName,
  type PackTaskScrubber,
  parseJson,
  refusePack,
} from './types.js';

/** The gateway's session archive limit. */
export const TRANSCRIPT_MAX_BYTES = 32 * 1024 * 1024;
export const TRANSCRIPT_SESSION_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

const ANTIGRAVITY_STEP_TYPES = new Set([
  'USER_INPUT',
  'PLANNER_RESPONSE',
  'GENERIC',
  'ERROR_MESSAGE',
]);
const GROK_CHAT_ROLES = new Set(['user', 'assistant', 'system', 'tool']);
const GROK_EVENT_TYPES = new Set(['turn_started', 'turn_ended', 'tool_started', 'tool_completed']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface IdentifiedSession {
  runner: RunBundleTranscriptRunner;
  sessionId: unknown;
  /** Prefix for content-hash fallback when a runner format omits session id in its JSONL lines. */
  derivePrefix?: 'agy' | 'grok';
}

function uniqueExplicitId(values: readonly unknown[]): { found: boolean; value: unknown } {
  const present = values.filter((value) => value !== undefined);
  if (present.length === 0) return { found: false, value: undefined };
  const strings = new Set<string>();
  for (const value of present) {
    if (typeof value !== 'string') return { found: true, value };
    strings.add(value);
  }
  if (strings.size > 1) refusePack('the transcript mixes multiple session ids.');
  return { found: true, value: present[0] };
}

function isAntigravityStream(records: readonly Record<string, unknown>[]): boolean {
  if (records.length === 0) return false;
  let hasInit = false;
  for (const record of records) {
    if (typeof record.event !== 'string' || !record.event) return false;
    if (record.event === 'init') {
      if (record.init !== undefined && !isRecord(record.init)) return false;
      const cid =
        record.conversation_id ?? (isRecord(record.init) ? record.init.conversation_id : undefined);
      if (typeof cid !== 'string') return false;
      hasInit = true;
    } else if (record.event === 'step_update') {
      if (!isRecord(record.step_update)) return false;
    }
  }
  return hasInit;
}

function isAntigravityTranscript(records: readonly Record<string, unknown>[]): boolean {
  if (records.length === 0) return false;
  let hasKnownStepType = false;
  for (const record of records) {
    if (
      typeof record.step_index !== 'number' ||
      !Number.isInteger(record.step_index) ||
      record.step_index < 0
    )
      return false;
    if (typeof record.type !== 'string' || !record.type) return false;
    if (typeof record.status !== 'string' || !record.status) return false;
    if (record.source !== undefined && typeof record.source !== 'string') return false;
    if (record.created_at !== undefined && typeof record.created_at !== 'string') return false;
    if (ANTIGRAVITY_STEP_TYPES.has(record.type.toUpperCase())) hasKnownStepType = true;
  }
  return hasKnownStepType;
}

function isGrokUpdates(records: readonly Record<string, unknown>[]): boolean {
  if (records.length === 0) return false;
  let hasSessionUpdate = false;
  for (const record of records) {
    const isMethodFrame = typeof record.method === 'string' && record.method.length > 0;
    const isResponseFrame =
      record.id !== undefined && (record.result !== undefined || record.error !== undefined);
    if (!isMethodFrame && !isResponseFrame) return false;
    if (record.method === '_x.ai/session/update') {
      const params = isRecord(record.params) ? record.params : undefined;
      const update = isRecord(params?.update) ? params.update : undefined;
      if (typeof update?.sessionUpdate !== 'string' || update.sessionUpdate.length === 0) {
        return false;
      }
      hasSessionUpdate = true;
    }
  }
  return hasSessionUpdate;
}

function isGrokEvents(records: readonly Record<string, unknown>[]): boolean {
  if (records.length === 0) return false;
  let hasKnownEvent = false;
  for (const record of records) {
    if (typeof record.type !== 'string' || !record.type) return false;
    if (typeof record.ts !== 'string' || !record.ts) return false;
    if (GROK_EVENT_TYPES.has(record.type)) hasKnownEvent = true;
  }
  return hasKnownEvent;
}

function isInGrokSessionLayout(file: string): boolean {
  const segments = path.resolve(file).split(path.sep);
  const idx = segments.lastIndexOf('.grok');
  return idx >= 0 && segments[idx + 1] === 'sessions' && segments.length === idx + 5;
}

function isGrokChatHistory(records: readonly Record<string, unknown>[], file: string): boolean {
  if (records.length === 0) return false;
  const recognizedPath =
    isInGrokSessionLayout(file) || path.basename(file) === 'chat_history.jsonl';
  let hasConversationTurn = false;
  let hasNativePromptIndex = false;
  for (const record of records) {
    const role = typeof record.role === 'string' ? record.role : record.type;
    if (typeof role !== 'string' || !GROK_CHAT_ROLES.has(role)) return false;
    const hasContent = typeof record.content === 'string' || Array.isArray(record.content);
    if (!hasContent) return false;
    if (role === 'user' || role === 'assistant') {
      hasConversationTurn = true;
    }
    if (
      role === 'user' &&
      typeof record.prompt_index === 'number' &&
      Number.isInteger(record.prompt_index) &&
      record.prompt_index >= 0 &&
      Array.isArray(record.content)
    ) {
      hasNativePromptIndex = true;
    }
  }
  return hasConversationTurn && (hasNativePromptIndex || recognizedPath);
}

/**
 * Infers a conversation UUID only from known Antigravity layouts:
 * `.../brain/<uuid>/.system_generated/logs/<file>.jsonl`, `.../brain/<uuid>/<file>.jsonl`,
 * or `<uuid>.jsonl` itself. Unrelated ancestor UUID folders fall back to content hashing.
 */
function antigravityUuidFromPath(file: string): string | undefined {
  const segments = path.resolve(file).split(path.sep);
  const base = segments.at(-1)?.replace(/\.jsonl$/i, '');
  if (base && UUID_PATTERN.test(base)) return base;
  const n = segments.length;
  if (
    n >= 5 &&
    segments[n - 5] === 'brain' &&
    segments[n - 3] === '.system_generated' &&
    segments[n - 2] === 'logs' &&
    UUID_PATTERN.test(segments[n - 4]!)
  ) {
    return segments[n - 4];
  }
  if (n >= 3 && segments[n - 3] === 'brain' && UUID_PATTERN.test(segments[n - 2]!)) {
    return segments[n - 2];
  }
  return undefined;
}

/** Extracts `<session-id>` only from `.grok/sessions/<repo>/<session-id>/<file>.jsonl`. */
function grokSessionIdFromPath(file: string): string | undefined {
  const segments = path.resolve(file).split(path.sep);
  const idx = segments.lastIndexOf('.grok');
  if (idx >= 0 && segments[idx + 1] === 'sessions' && segments.length === idx + 5) {
    return segments[idx + 3];
  }
  const base = segments.at(-1)?.replace(/\.jsonl$/i, '');
  return base && UUID_PATTERN.test(base) ? base : undefined;
}

function collectGrokExplicitIds(records: readonly Record<string, unknown>[]): unknown[] {
  const ids: unknown[] = [];
  for (const record of records) {
    if (record.session_id !== undefined) ids.push(record.session_id);
    if (record.sessionId !== undefined) ids.push(record.sessionId);
    if (record.sid !== undefined) ids.push(record.sid);
    if (isRecord(record.params)) {
      if (record.params.sessionId !== undefined) ids.push(record.params.sessionId);
      if (record.params.session_id !== undefined) ids.push(record.params.session_id);
    }
  }
  return ids;
}

function identifyAntigravity(
  records: readonly Record<string, unknown>[],
  file: string,
): IdentifiedSession | undefined {
  if (isAntigravityStream(records)) {
    const ids = records.flatMap((record) => {
      const list: unknown[] = [];
      if (record.conversation_id !== undefined) list.push(record.conversation_id);
      if (
        record.event === 'init' &&
        isRecord(record.init) &&
        record.init.conversation_id !== undefined
      )
        list.push(record.init.conversation_id);
      if (
        record.event === 'step_update' &&
        isRecord(record.step_update) &&
        record.step_update.conversation_id !== undefined
      )
        list.push(record.step_update.conversation_id);
      return list;
    });
    return { runner: 'antigravity', sessionId: uniqueExplicitId(ids).value };
  }
  if (!isAntigravityTranscript(records)) return undefined;
  const explicit = uniqueExplicitId(
    records.flatMap((record) => [record.conversation_id, record.conversationId]),
  );
  if (explicit.found) return { runner: 'antigravity', sessionId: explicit.value };
  const pathUuid = antigravityUuidFromPath(file);
  return pathUuid
    ? { runner: 'antigravity', sessionId: pathUuid }
    : { runner: 'antigravity', sessionId: undefined, derivePrefix: 'agy' };
}

function identifyGrok(
  records: readonly Record<string, unknown>[],
  file: string,
): IdentifiedSession | undefined {
  if (!isGrokUpdates(records) && !isGrokEvents(records) && !isGrokChatHistory(records, file)) {
    return undefined;
  }
  const explicit = uniqueExplicitId(collectGrokExplicitIds(records));
  if (explicit.found) return { runner: 'grok', sessionId: explicit.value };
  const fromPath = grokSessionIdFromPath(file);
  return fromPath
    ? { runner: 'grok', sessionId: fromPath }
    : { runner: 'grok', sessionId: undefined, derivePrefix: 'grok' };
}

/** The runner and session id, from the structured records each runner writes. */
function identifySession(
  records: readonly Record<string, unknown>[],
  file: string,
): IdentifiedSession | undefined {
  const first = records[0];
  if (first?.type === 'session_meta' && isRecord(first.payload))
    return { runner: 'codex', sessionId: first.payload.id };
  if (first?.type === 'session' && typeof first.version === 'number')
    return { runner: 'pi', sessionId: first.id };
  // A resumed Claude session can start with turns copied from the earlier one: the last turn's
  // id is the file's own.
  const turn = [...records]
    .reverse()
    .find(
      (record) =>
        (record.type === 'user' || record.type === 'assistant') &&
        isRecord(record.message) &&
        typeof record.sessionId === 'string',
    );
  if (turn) return { runner: 'claude', sessionId: turn.sessionId };
  return identifyAntigravity(records, file) ?? identifyGrok(records, file);
}

export function readTranscript(
  file: string,
  scrubber: PackTaskScrubber,
  replacePaths: (text: string) => string,
): { runner: RunBundleTranscriptRunner; sessionKey: string; text: string } {
  const tooLarge = () => refusePack('the transcript is larger than 32 MiB.');
  const stats = statSync(file, { throwIfNoEntry: false });
  if (!stats?.isFile()) refusePack('--transcript does not name a file.');
  if (stats.size > TRANSCRIPT_MAX_BYTES) tooLarge();
  const raw = decodeText(readFileSync(file));
  if (raw === undefined) refusePack('the transcript is not UTF-8 text.');
  const records = raw.split('\n').flatMap((line, index) => {
    if (!line.trim()) return [];
    const record = parseJson(line);
    if (!isRecord(record)) refusePack(`transcript line ${index + 1} is not a JSON object.`);
    return [record];
  });
  const session = identifySession(records, file);
  if (!session)
    refusePack('the transcript is not a Claude, Codex, Pi, Antigravity or Grok session.');
  const { text, refused } = scrubber.text(replacePaths(raw), 'jsonl');
  if (refused) refusePack(`the transcript matches ${refused}.`);
  if (Buffer.byteLength(text) > TRANSCRIPT_MAX_BYTES) tooLarge();
  const sessionId = session.derivePrefix
    ? `${session.derivePrefix}-${sha256Text(text).slice(0, 16)}`
    : session.sessionId;
  if (
    typeof sessionId !== 'string' ||
    !TRANSCRIPT_SESSION_KEY.test(sessionId) ||
    isPrivateName(scrubber, sessionId)
  )
    refusePack('the transcript has no usable session id.');
  return { runner: session.runner, sessionKey: sessionId, text };
}
