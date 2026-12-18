import { useCallback, useRef } from 'react';

import { draftWithSkillTokens, skillsForSessionMessage } from '@farmslot/protocol';

import type { useNativeConversationController } from './use-native-conversation-controller';

type Controller = ReturnType<typeof useNativeConversationController>;

/**
 * Stable skill actions for the header chip. They read the latest draft through a ref so typing
 * never re-renders the memoized header.
 */
export function useNativeSkillActions(vm: Controller['viewModel'], actions: Controller['actions']) {
  const latest = useRef({ vm, actions });
  latest.current = { vm, actions };
  const insertSkills = useCallback((names: readonly string[]) => {
    const { vm: current, actions: act } = latest.current;
    act.setDraft(draftWithSkillTokens(current.draft, names));
  }, []);
  const loadSkills = useCallback((names: readonly string[]) => {
    const { vm: current, actions: act } = latest.current;
    const message = skillsForSessionMessage(names);
    // Mirrors quick-send: deliver now when the session takes input, else leave it as the draft.
    if (current.canSendInput && !current.busy && !current.pending)
      void act.send(undefined, message);
    else act.setDraft(message);
  }, []);
  return { insertSkills, loadSkills };
}
