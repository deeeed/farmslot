import { draftWithSkillTokens, skillsForSessionMessage } from '@farmslot/protocol';

import { isNativeSkillsApplyDetail } from '../native-skills-picker-model.js';

import {
  canSubmitPrompt,
  prepareUnsentDraft,
  submitPrompt,
  takeUnsentDraft,
} from './native-session-view-composer-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

/**
 * Routes a Skills picker choice through the real composer: `turn` prefixes `/skill` tokens to
 * the draft; `session` sends one attach message and then restores any unsent draft. When the
 * view cannot send right now, the attach message lands in the draft for the operator to send.
 */
export function applyNativeSkillsChoice(host: NativeSessionViewState, event: Event): void {
  if (!(event instanceof CustomEvent) || !isNativeSkillsApplyDetail(event.detail)) return;
  const { names, mode } = event.detail;
  const draft = takeUnsentDraft(host);
  if (mode === 'turn') {
    prepareUnsentDraft(host, draftWithSkillTokens(draft, names));
    return;
  }
  const message = skillsForSessionMessage(names);
  const merged = draft.trim() ? `${message}\n\n${draft}` : message;
  // Draft attachments belong to the operator's own message, so never send them with this one.
  if (!canSubmitPrompt(host) || host.busy || host.draftAttachments?.length) {
    prepareUnsentDraft(host, merged);
    return;
  }
  void submitPrompt(host, message).then(
    // A send that did not go out keeps its text in the composer; keep the operator's text too.
    () => prepareUnsentDraft(host, host.draft.trim() ? merged : draft),
    (error: unknown) => {
      host.error = error instanceof Error ? error.message : String(error);
      prepareUnsentDraft(host, merged);
    },
  );
}
