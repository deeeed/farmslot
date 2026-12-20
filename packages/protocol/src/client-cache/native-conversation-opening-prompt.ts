import { extractOpeningPromptFromEvents } from '../native-session-models/session-origin.js';
import type {
  NativeConversationCursor,
  NativeConversationReset,
  NativeSessionOpeningPrompt,
  NativeSessionReadParams,
  NativeSessionReadResult,
  NativeSessionTargetParams,
} from '../rpc/native-session.js';

import { canonicalResourceJson } from './keys.js';
import { storedNativeHistoryMatches } from './native-history.js';

/**
 * Maximum number of early journal events fetched in the single best-effort fallback probe
 * against older gateways/nodes that do not yet send `openingPrompt` on reset snapshots.
 */
export const OPENING_PROMPT_FALLBACK_PAGE_LIMIT = 20;

/**
 * Backwards-compatible fallback for older gateways/nodes that do not yet send `openingPrompt`
 * on reset snapshots when `historyBefore > scopeStart`: fetches a single bounded early page.
 */
export async function fetchOpeningPromptFallback(options: {
  target: NativeSessionTargetParams;
  snapshot: Pick<
    NativeConversationReset,
    'openingPrompt' | 'events' | 'historyBefore' | 'scope' | 'session'
  >;
  readPage: (params: NativeSessionReadParams) => Promise<NativeSessionReadResult>;
  isCurrent: () => boolean;
  onResolved: (prompt: NativeSessionOpeningPrompt) => void;
}): Promise<NativeSessionOpeningPrompt | undefined> {
  const { target, snapshot, readPage, isCurrent, onResolved } = options;
  if (snapshot.openingPrompt) return snapshot.openingPrompt;
  const scopeStart = snapshot.scope?.startAfter ?? 0;
  if (snapshot.historyBefore <= scopeStart) {
    return extractOpeningPromptFromEvents(snapshot.events);
  }
  try {
    const page = await readPage({
      ...target,
      after: scopeStart,
      limit: OPENING_PROMPT_FALLBACK_PAGE_LIMIT,
    });
    if (!isCurrent()) return undefined;
    if (
      !storedNativeHistoryMatches(target, page) ||
      page.session.ownerPrincipalId !== snapshot.session.ownerPrincipalId ||
      page.session.generation !== snapshot.session.generation
    ) {
      return undefined;
    }
    const prompt = extractOpeningPromptFromEvents(page.events);
    if (prompt) onResolved(prompt);
    return prompt;
  } catch (error) {
    // Fallback read is best-effort against older hosts; callers still have the active window.
    void error;
    return undefined;
  }
}

export function openingPromptSourceKey(
  snapshot: Pick<NativeConversationReset, 'session'> & { streamCursor?: NativeConversationCursor },
): string {
  const cursor = snapshot.streamCursor;
  return canonicalResourceJson({
    hostGeneration: cursor?.hostGeneration ?? '',
    generation: snapshot.session.generation,
    worker: cursor?.worker ?? null,
  });
}

export function resolveEntryOpeningPrompt<
  TSnapshot extends NativeConversationReset & { streamCursor?: NativeConversationCursor },
  TState extends { status: string; data?: TSnapshot },
>(options: {
  entry: {
    state: TState;
    subscriptionId?: string;
    ticket: number;
    openingPromptAttemptedSource?: string;
  };
  target: NativeSessionTargetParams;
  readPage?: (params: NativeSessionReadParams) => Promise<NativeSessionReadResult>;
  isDisposed: () => boolean;
  currentEpoch: () => number;
  notify: () => void;
  save: () => Promise<void>;
}): Promise<NativeSessionOpeningPrompt | undefined> {
  const { entry, target, readPage, isDisposed, currentEpoch, notify, save } = options;
  const source = entry.state.data;
  if (entry.state.status !== 'ready' || !entry.subscriptionId || !source || !readPage)
    return Promise.resolve(source?.openingPrompt);
  if (source.openingPrompt) return Promise.resolve(source.openingPrompt);
  if (source.historyBefore <= (source.scope?.startAfter ?? 0)) return Promise.resolve(undefined);
  const sourceKey = openingPromptSourceKey(source);
  const ticket = entry.ticket;
  const readingEpoch = currentEpoch();
  // Leaving the session or losing the connection cuts a read off, so the next subscription reads
  // again; a read that ended is not repeated for the same source.
  const attempt = `${readingEpoch}:${ticket}:${sourceKey}`;
  if ([sourceKey, attempt].includes(entry.openingPromptAttemptedSource ?? ''))
    return Promise.resolve(undefined);
  entry.openingPromptAttemptedSource = attempt;
  const isCurrent = () =>
    !isDisposed() && entry.ticket === ticket && currentEpoch() === readingEpoch;
  return fetchOpeningPromptFallback({
    target,
    snapshot: source,
    readPage,
    isCurrent,
    onResolved: (openingPrompt) => {
      const current = entry.state.data;
      if (!current || openingPromptSourceKey(current) !== sourceKey) return;
      entry.state = { ...entry.state, data: { ...current, openingPrompt } };
      notify();
      void save();
    },
  }).finally(() => {
    if (isCurrent()) entry.openingPromptAttemptedSource = sourceKey;
  });
}
