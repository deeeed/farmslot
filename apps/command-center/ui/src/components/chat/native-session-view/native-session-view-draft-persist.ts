import { safeLsRemove, safeLsSet } from '../../../utils/storage.js';

import type { NativeSessionViewState } from './native-session-view-state.js';

/**
 * What of the draft the view renders: whether it is empty, blank or text, and the whole of a
 * slash command. Typing that keeps it updates only the textarea, never the timeline.
 */
export function composerDraftRenderKey(draft: string): string {
  if (/^\s*\//.test(draft)) return `slash:${draft}`;
  return draft.trim() ? 'text' : draft ? 'blank' : 'empty';
}

/** Views whose only pending change is typed text with an unchanged render key. */
const typedDraftOnly = new WeakSet<NativeSessionViewState>();

export function markTypedDraftOnly(host: NativeSessionViewState): void {
  typedDraftOnly.add(host);
}

/** Whether this update carries nothing but such typing, so the view can skip it. Always consumes. */
export function isTypedDraftOnlyUpdate(
  host: NativeSessionViewState,
  changed: ReadonlyMap<PropertyKey, unknown>,
): boolean {
  const typed = typedDraftOnly.delete(host);
  return typed && changed.size === 1 && changed.has('draft');
}

const DRAFT_PERSIST_MS = 300;
const pendingDraftPersist = new WeakMap<
  NativeSessionViewState,
  { timer: ReturnType<typeof setTimeout>; flush: () => void }
>();

/** Write a typed draft once typing pauses, to the session it was typed in. */
export function scheduleDraftPersist(host: NativeSessionViewState): void {
  const sessionId = host.selectedId;
  const key = host.sessionKey(`draft:${sessionId}`);
  const typed = host.draft;
  const prior = pendingDraftPersist.get(host);
  if (prior) clearTimeout(prior.timer);
  const flush = () => {
    clearTimeout(entry.timer);
    if (pendingDraftPersist.get(host) === entry) pendingDraftPersist.delete(host);
    // A send or clear since then owns the stored draft; write what the session holds now.
    const value = host.selectedId === sessionId ? host.draft : typed;
    if (value) safeLsSet(key, value);
    else safeLsRemove(key);
  };
  const entry = { timer: setTimeout(flush, DRAFT_PERSIST_MS), flush };
  pendingDraftPersist.set(host, entry);
}

/** Write a draft still waiting on its typing pause now (teardown, page hide). */
export function flushDraftPersist(host: NativeSessionViewState): void {
  pendingDraftPersist.get(host)?.flush();
}
