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
const SAFE_ID = /^[\w.:@-]{1,200}$/;
// A slug names one session: long enough, joined by `-` or `_`, and not shaped like a path,
// file, URL or address.
const SLUG = /^(?=.{5,}$)(?=.*[-_])[\w.-]+$/;
// A last dot segment holding a letter is a file extension (`.md`, `.7z`, `.code-workspace`); an
// all-digit one is a version (`perf-v1.2`).
const FILE_EXTENSION = /\.(?=[^.]*[A-Za-z])[^.]*$/;

function add(map: Map<string, Entry>, key: string, ref: ChatSessionRef): void {
  const seen = map.get(key);
  if (seen === undefined) map.set(key, ref);
  else if (seen && (seen.id !== ref.id || seen.executionNodeId !== ref.executionNodeId))
    map.set(key, null);
}

// Index keys stand for exact index content: equal content gets the same key, and a key is never
// reused for other content, so a cache keyed on it cannot serve a stale link. Bounded: content
// seen again after eviction gets a fresh key, which only costs a cache miss.
const contentKeys = new Map<string, string>();
const CONTENT_KEY_LIMIT = 32;
let nextContentKey = 0;

function contentKey(content: string): string {
  let key = contentKeys.get(content);
  if (key === undefined) {
    key = (++nextContentKey).toString(36);
    if (contentKeys.size >= CONTENT_KEY_LIMIT)
      contentKeys.delete(contentKeys.keys().next().value ?? '');
  } else contentKeys.delete(content);
  contentKeys.set(content, key);
  return key;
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
  const key = parts.length ? contentKey(parts.sort().join('\n')) : '';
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
 * The session an inline code span's content (after CommonMark's one-space strip) names: a
 * distinctive slug matching exactly one session name,
 * or a full session ID / 8-character lowercase hex prefix matching exactly one session. Anything
 * else (prose words, paths, files, URLs, ambiguous or unknown names, the current session) is not.
 */
export function resolveChatSessionMention(
  code: string,
  index: ChatSessionMentionIndex,
  currentSession?: ChatSessionRef,
): ChatSessionMention | undefined {
  let entry: Entry | undefined;
  if (UUID.test(code) || ID_PREFIX.test(code)) entry = index.byId.get(code);
  else if (SLUG.test(code) && !FILE_EXTENSION.test(code)) entry = index.byName.get(code);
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

/**
 * The session a link names when it is exactly a mention link (`farmslot://view/#native?sessionId=…
 * &executionNodeId=…`, nothing else), so a client can route mention taps without opening every
 * view link a message might hold.
 */
export function parseChatSessionMentionLink(href: string): ChatSessionRef | undefined {
  const prefix = 'farmslot://view/#native?';
  if (!href.startsWith(prefix)) return undefined;
  const params = new URLSearchParams(href.slice(prefix.length));
  const id = params.get('sessionId');
  const executionNodeId = params.get('executionNodeId');
  if (!id || !executionNodeId || [...params.keys()].length !== 2) return undefined;
  if (!SAFE_ID.test(id) || !SAFE_ID.test(executionNodeId)) return undefined;
  return { id, executionNodeId };
}
