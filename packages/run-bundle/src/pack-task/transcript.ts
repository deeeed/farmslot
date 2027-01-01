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
  return records.some((record) => {
    if (record.method !== '_x.ai/session/update') return false;
    const params = isRecord(record.params) ? record.params : undefined;
    const update = isRecord(params?.update) ? params.update : undefined;
    return typeof update?.sessionUpdate === 'string' && update.sessionUpdate.length > 0;
  });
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

function isGrokChatHistory(records: readonly Record<string, unknown>[]): boolean {
  if (records.length === 0) return false;
  let hasConversationTurn = false;
  for (const record of records) {
    const role = typeof record.role === 'string' ? record.role : record.type;
    if (typeof role !== 'string' || !GROK_CHAT_ROLES.has(role)) return false;
    const hasContent = typeof record.content === 'string' || Array.isArray(record.content);
    if (!hasContent) return false;
    if (
      (role === 'user' || role === 'assistant') &&
      (typeof record.prompt_index === 'number' ||
        typeof record.role === 'string' ||
        Array.isArray(record.content))
    ) {
      hasConversationTurn = true;
    }
  }
  return hasConversationTurn;
}

function uuidFromTranscriptPath(file: string): string | undefined {
  const segments = path.resolve(file).split(path.sep);
  for (let i = segments.length - 1; i >= 0; i--) {
    const candidate = segments[i]!.replace(/\.jsonl$/i, '');
    if (UUID_PATTERN.test(candidate)) return candidate;
  }
  return undefined;
}

/** Extracts `<session-id>` from `.grok/sessions/<repo>/<session-id>/<file>.jsonl` when present. */
function grokSessionIdFromPath(file: string): string | undefined {
  const segments = path.resolve(file).split(path.sep);
  const idx = segments.lastIndexOf('.grok');
  if (idx >= 0 && segments[idx + 1] === 'sessions' && segments.length >= idx + 5) {
    return segments[idx + 3];
  }
  return uuidFromTranscriptPath(file);
}

function grokExplicitSessionId(records: readonly Record<string, unknown>[]): unknown {
  for (const record of records) {
    if (record.session_id !== undefined) return record.session_id;
    if (record.sessionId !== undefined) return record.sessionId;
    if (record.sid !== undefined) return record.sid;
    if (isRecord(record.params)) {
      if (record.params.sessionId !== undefined) return record.params.sessionId;
      if (record.params.session_id !== undefined) return record.params.session_id;
    }
  }
  return undefined;
}

function antigravityStreamConversationId(records: readonly Record<string, unknown>[]): unknown {
  const init = records.find((record) => record.event === 'init');
  if (!init) return undefined;
  return init.conversation_id ?? (isRecord(init.init) ? init.init.conversation_id : undefined);
}

function identifyAntigravity(
  records: readonly Record<string, unknown>[],
  file: string,
): IdentifiedSession | undefined {
  if (isAntigravityStream(records)) {
    return { runner: 'antigravity', sessionId: antigravityStreamConversationId(records) };
  }
  if (!isAntigravityTranscript(records)) return undefined;
  const explicit = records.find(
    (record) => record.conversation_id !== undefined || record.conversationId !== undefined,
  );
  if (explicit) {
    return {
      runner: 'antigravity',
      sessionId: explicit.conversation_id ?? explicit.conversationId,
    };
  }
  const pathUuid = uuidFromTranscriptPath(file);
  return pathUuid
    ? { runner: 'antigravity', sessionId: pathUuid }
    : { runner: 'antigravity', sessionId: undefined, derivePrefix: 'agy' };
}

function identifyGrok(
  records: readonly Record<string, unknown>[],
  file: string,
): IdentifiedSession | undefined {
  if (!isGrokUpdates(records) && !isGrokEvents(records) && !isGrokChatHistory(records)) {
    return undefined;
  }
  const explicit = grokExplicitSessionId(records);
  if (explicit !== undefined) return { runner: 'grok', sessionId: explicit };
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
