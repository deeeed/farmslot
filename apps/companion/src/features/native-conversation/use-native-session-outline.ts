import { useCallback, useDeferredValue, useEffect, useMemo, useReducer, useState } from 'react';

import {
  Events,
  type NativeSessionInfo,
  type NativeSessionOutlineChangedPayload,
  type NativeSessionOutlineResult,
} from '@farmslot/protocol';
import {
  NativeSessionOutlineModel,
  type NativeTimelineEntry,
  SESSION_OUTLINE_FIELDS,
} from '@farmslot/protocol/client-cache';

import { useViewChoice } from '../../components/view-state';
import { operatorPrefs, useOperatorPrefs } from '../../lib/operator-prefs';
import { useConnectionStore } from '../../store/connection';

/** Pause between slices of the word index, so touches and scrolling go first. */
const IDLE_MS = 16;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The open session's outline: bookmarks, words and chapters derived on this device, the choices
 * kept in the screen's URL, and the gateway's chapter titles when the operator turned them on.
 */
export function useNativeSessionOutline(
  session: NativeSessionInfo | undefined,
  entries: readonly NativeTimelineEntry[],
  titlesAvailable: boolean,
) {
  const client = useConnectionStore((state) => state.client);
  const connected = useConnectionStore((state) => state.status === 'connected');
  const [tab, setTab] = useViewChoice(SESSION_OUTLINE_FIELDS.tab);
  const [hiddenKinds, setHiddenKinds] = useViewChoice(SESSION_OUTLINE_FIELDS.hiddenKinds);
  const [termKey, setTermKey] = useViewChoice(SESSION_OUTLINE_FIELDS.term);
  const [settingsError, setSettingsError] = useState('');
  const [, changed] = useReducer((count: number) => count + 1, 0);
  // Following a streamed answer comes before re-reading the whole session for the navigator.
  const settled = useDeferredValue(entries);
  const model = useMemo(
    () =>
      new NativeSessionOutlineModel({
        request: (method, params) => {
          if (!client) return Promise.reject(new Error('Connect to the gateway to read titles.'));
          return client.request<NativeSessionOutlineResult>(method, params);
        },
        changed,
        whenIdle: (work) => {
          const timer = setTimeout(work, IDLE_MS);
          return () => clearTimeout(timer);
        },
      }),
    [client],
  );
  useEffect(() => () => model.dispose(), [model]);

  const sessionId = session?.id;
  const executionNodeId = session?.executionNodeId;
  const open = tab !== 'closed';
  const wantTerms = tab === 'words' || termKey !== '';
  useEffect(() => {
    model.select(sessionId ? { sessionId, executionNodeId } : undefined);
    // Nothing beside the chat shows the outline, so a closed navigator reads no history.
    if (!open) return;
    model.update(settled, wantTerms);
    changed();
  }, [model, sessionId, executionNodeId, open, settled, wantTerms]);

  const readTitles = titlesAvailable && connected && tab === 'chapters' && Boolean(sessionId);
  const { 'chat.chapters.enabled': enabled } = useOperatorPrefs();
  useEffect(() => {
    if (readTitles) void model.readTitles();
  }, [model, readTitles, sessionId, executionNodeId, enabled]);
  useEffect(
    () =>
      readTitles && client
        ? client.subscribe(Events.NATIVE_SESSION_OUTLINE_CHANGED, (payload) =>
            model.receive(payload as NativeSessionOutlineChangedPayload),
          )
        : undefined,
    [client, model, readTitles],
  );
  // Runs after every render; the model asks at most once for the same stretch of history.
  useEffect(() => {
    if (readTitles) model.refreshIfDue(session?.state);
  });

  const setEnabled = useCallback((next: boolean) => {
    setSettingsError('');
    operatorPrefs
      .save({ 'chat.chapters.enabled': next })
      .catch((error: unknown) => setSettingsError(messageOf(error)));
  }, []);

  const openBookmarks = useCallback(() => setTab('bookmarks'), [setTab]);

  return {
    sessionId: sessionId ?? '',
    open: openBookmarks,
    model,
    entries: settled,
    tab,
    setTab,
    hiddenKinds,
    setHiddenKinds,
    termKey,
    setTermKey,
    titlesAvailable,
    connected,
    setEnabled,
    settingsError,
  };
}

export type NativeSessionOutline = ReturnType<typeof useNativeSessionOutline>;
