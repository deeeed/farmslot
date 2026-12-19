import { useCallback, useEffect, useMemo, useState } from 'react';

import { deriveNativeSessionActivity } from '@farmslot/protocol';

import type { useNativeConversationController } from './use-native-conversation-controller';
import type { NativeSessionWatchesModel } from './use-native-session-watches';

type Screen = ReturnType<typeof useNativeConversationController>;

/** Header pill summary; one object so the memoized header only re-renders when it changes. */
export interface NativeHeaderActivity {
  label: string;
  blocked: boolean;
  onOpen: () => void;
}

export interface NativeSessionActivityModel {
  header: NativeHeaderActivity;
  open: boolean;
  close: () => void;
  watches: NativeSessionWatchesModel;
}

/** Owns the Live Activity Inspector: open state, session watches, and the header pill summary. */
export function useNativeSessionActivity(
  vm: Screen['viewModel'],
  watches: NativeSessionWatchesModel,
): NativeSessionActivityModel {
  const { session, events, commands, requests, localCommands } = vm;
  const [open, setOpen] = useState(false);
  const scope = session ? `${session.executionNodeId}:${session.id}` : '';

  useEffect(() => {
    setOpen(false);
  }, [scope]);

  // The label carries counts only, so it is derived without a clock.
  const { label, blocked } = useMemo(
    () =>
      deriveNativeSessionActivity({
        session,
        events,
        receipts: commands,
        pendingRequests: requests,
        watches: watches.watches,
        localCommand: localCommands,
      }).pill,
    [session, events, commands, requests, watches.watches, localCommands],
  );
  const onOpen = useCallback(() => setOpen(true), []);
  const close = useCallback(() => setOpen(false), []);
  const header = useMemo(() => ({ label, blocked, onOpen }), [label, blocked, onOpen]);
  return { header, open, close, watches };
}
