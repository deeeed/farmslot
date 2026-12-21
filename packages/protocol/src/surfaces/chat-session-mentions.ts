import type { NativeSessionInfo } from '../rpc/native-session.js';

/** The `native.session.list` fields a chat mention can resolve against. */
export type ChatSessionMentionSource = Pick<
  NativeSessionInfo,
  'id' | 'executionNodeId' | 'name' | 'workerManaged'
>;

export interface ChatSessionRef {
  readonly id: string;
  readonly executionNodeId: string;
}

export interface ChatSessionMention {
  readonly sessionId: string;
  readonly executionNodeId: string;
  /** Command Center route: `#native?sessionId=…&executionNodeId=…`. */
  readonly hash: string;
  /** Shareable view link for the same route (Companion opens it in app). */
  readonly farmslotUrl: string;
}

/** A session a mention names, or `null` when two or more sessions share the name or ID. */
type Entry = ChatSessionRef | null;

export interface ChatSessionMentionIndex {
  /** Changes whenever a mention may resolve differently; part of rendered-markdown cache keys. */
  readonly key: string;
  readonly byName: ReadonlyMap<string, Entry>;
  /** Full session IDs and their 8-character prefixes. */
  readonly byId: ReadonlyMap<string, Entry>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID_PREFIX = /^[0-9a-f]{8}$/;
// A slug names one session: long enough, joined by `-` or `_`, and not shaped like a path,
// file, URL or address.
const SLUG = /^(?=.{5,}$)(?=.*[-_])[\w.-]+$/;
const FILE_EXTENSION = /\.[A-Za-z0-9]{1,10}$/;

function add(map: Map<string, Entry>, key: string, ref: ChatSessionRef): void {
  const seen = map.get(key);
  if (seen === undefined) map.set(key, ref);
  else if (seen && (seen.id !== ref.id || seen.executionNodeId !== ref.executionNodeId))
    map.set(key, null);
}

/** FNV-1a: a short fingerprint so cache keys do not carry the whole session list. */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Sessions a chat message may link to by name or ID. Worker-managed sessions open from their run,
 * never from a chat link, so they are left out.
 */
export function buildChatSessionMentionIndex(
  sessions: readonly ChatSessionMentionSource[],
): ChatSessionMentionIndex {
  const byName = new Map<string, Entry>();
  const byId = new Map<string, Entry>();
  const parts: string[] = [];
  for (const session of sessions) {
    if (session.workerManaged) continue;
    const ref = { id: session.id, executionNodeId: session.executionNodeId };
    add(byId, session.id, ref);
    if (UUID.test(session.id)) add(byId, session.id.slice(0, 8), ref);
    const name = session.name?.trim();
    if (name) add(byName, name, ref);
    parts.push(`${session.executionNodeId}\t${session.id}\t${name ?? ''}`);
  }
  const key = parts.length ? `${parts.length}.${fingerprint(parts.sort().join('\n'))}` : '';
  return { key, byName, byId };
}

const indexes = new WeakMap<readonly ChatSessionMentionSource[], ChatSessionMentionIndex>();

/** `buildChatSessionMentionIndex`, built once per session list array. */
export function chatSessionMentionIndex(
  sessions: readonly ChatSessionMentionSource[],
): ChatSessionMentionIndex {
  let index = indexes.get(sessions);
  if (!index) {
    index = buildChatSessionMentionIndex(sessions);
    indexes.set(sessions, index);
  }
  return index;
}

/**
 * The session an inline code span names: a distinctive slug matching exactly one session name,
 * or a full session ID / 8-character lowercase hex prefix matching exactly one session. Anything
 * else (prose words, paths, files, URLs, ambiguous or unknown names, the current session) is not.
 */
export function resolveChatSessionMention(
  code: string,
  index: ChatSessionMentionIndex,
  currentSession?: ChatSessionRef,
): ChatSessionMention | undefined {
  const text = code.trim();
  let entry: Entry | undefined;
  if (UUID.test(text) || ID_PREFIX.test(text)) entry = index.byId.get(text);
  else if (SLUG.test(text) && !FILE_EXTENSION.test(text)) entry = index.byName.get(text);
  if (!entry) return undefined;
  if (
    currentSession &&
    entry.id === currentSession.id &&
    entry.executionNodeId === currentSession.executionNodeId
  )
    return undefined;
  const params = new URLSearchParams({
    sessionId: entry.id,
    executionNodeId: entry.executionNodeId,
  });
  const hash = `#native?${params}`;
  return {
    sessionId: entry.id,
    executionNodeId: entry.executionNodeId,
    hash,
    farmslotUrl: `farmslot://view/${hash}`,
  };
}
