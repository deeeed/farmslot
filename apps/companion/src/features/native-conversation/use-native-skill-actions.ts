import { useCallback, useRef } from 'react';

import { draftWithSkillTokens, skillsForSessionMessage } from '@farmslot/protocol';

import type { useNativeConversationController } from './use-native-conversation-controller';

type Controller = ReturnType<typeof useNativeConversationController>;

/**
 * "Keep for session" goes as its own message only when the session can take one now; otherwise
 * the skills land in the draft as tokens. Either way the operator's unsent draft and attachments
 * stay untouched.
 */
export function skillSessionDelivery(vm: {
  writable: boolean;
  connected: boolean;
  pending: object | undefined;
  session: object | undefined;
}): 'message' | 'draft-tokens' {
  return vm.writable && vm.connected && !vm.pending && vm.session ? 'message' : 'draft-tokens';
}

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
  const loadSkills = useCallback(
    (names: readonly string[]) => {
      const { vm: current } = latest.current;
      if (skillSessionDelivery(current) === 'draft-tokens') {
        insertSkills(names);
        return;
      }
      // `sendText` is the separate-message path: it never reads or clears the composer draft or
      // its attachments. A refused send (already reported by the controller) falls back to tokens.
      void latest.current.actions.sendText(skillsForSessionMessage(names)).then((outcome) => {
        if (outcome.status === 'failed') insertSkills(names);
      });
    },
    [insertSkills],
  );
  return { insertSkills, loadSkills };
}
