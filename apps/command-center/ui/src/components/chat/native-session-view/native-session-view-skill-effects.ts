import { draftWithSkillTokens, skillRunPrompt, skillsForSessionMessage } from '@farmslot/protocol';

import { safeLsSet } from '../../../utils/storage.js';
import { isNativeSkillsApplyDetail } from '../native-skills-picker-model.js';

import {
  canSubmitPrompt,
  prepareUnsentDraft,
  takeUnsentDraft,
} from './native-session-view-composer-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import type { LocalCommand } from './native-session-view-types.js';

function focusComposer(host: NativeSessionViewState): void {
  const textarea = host.renderRoot?.querySelector<HTMLTextAreaElement>(
    '[data-testid="native-message"]',
  );
  textarea?.focus();
}

function canSendSkillDirectly(host: NativeSessionViewState): boolean {
  const state = host.session?.state;
  return (
    Boolean(host.session && host.selectedId) &&
    host.canSend &&
    canSubmitPrompt(host) &&
    !host.busy &&
    !host.draftAttachments?.length &&
    state !== 'running' &&
    state !== 'waiting'
  );
}

function prefillDraftForCurrentSession(host: NativeSessionViewState, text: string): void {
  prepareUnsentDraft(host, text);
  focusComposer(host);
}

/**
 * Send an explicit skill message directly through `host.deliver` without borrowing `host.draft`
 * (preventing draft loss or cross-session overwrites) and without passing through local slash
 * command interception (so skills named `quiet` or `visual` still reach the runner verbatim).
 */
function dispatchSkillDirectOrPrefill(
  host: NativeSessionViewState,
  message: string,
  prefillWhenUnavailable: () => string,
): void {
  if (!canSendSkillDirectly(host) || !host.session) {
    prefillDraftForCurrentSession(host, prefillWhenUnavailable());
    return;
  }
  const session = host.session;
  const originSessionId = host.selectedId;
  const originNodeId = host.selectedNodeId;
  const command: LocalCommand = {
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
    generation: session.generation,
    commandId: crypto.randomUUID(),
    text: message,
  };
  if (!safeLsSet(host.sessionKey(`command:${command.sessionId}`), JSON.stringify(command))) {
    host.error =
      'Browser storage is unavailable. Enable storage to preserve delivery receipts across refresh.';
    prefillDraftForCurrentSession(host, prefillWhenUnavailable());
    return;
  }
  host.localCommand = command;
  void host.deliver(command).catch((error: unknown) => {
    if (host.selectedId !== originSessionId || host.selectedNodeId !== originNodeId) return;
    host.error = error instanceof Error ? error.message : String(error);
    prefillDraftForCurrentSession(host, prefillWhenUnavailable());
  });
}

/**
 * Routes a Skills browser choice through the real composer:
 * - `turn`: prefixes `/skill` tokens to the draft for the next turn.
 * - `session`: sends one attach message directly without disturbing the unsent draft.
 * - `run`: directly invokes one skill (submits immediately when idle, or prefills composer).
 */
export function applyNativeSkillsChoice(host: NativeSessionViewState, event: Event): void {
  if (!(event instanceof CustomEvent) || !isNativeSkillsApplyDetail(event.detail)) return;
  const { names, mode, args, prefill } = event.detail;
  if (mode === 'turn') {
    const draft = takeUnsentDraft(host);
    prefillDraftForCurrentSession(host, draftWithSkillTokens(draft, names));
    return;
  }
  if (mode === 'run') {
    const prompt = skillRunPrompt(names[0]!, args);
    const buildPrefill = () => {
      const draft = takeUnsentDraft(host);
      const trimmedDraft = draft.trim();
      return args?.trim()
        ? trimmedDraft
          ? `${prompt}\n\n${draft}`
          : prompt
        : trimmedDraft
          ? `${prompt} ${trimmedDraft}`
          : `${prompt} `;
    };
    if (prefill) {
      prefillDraftForCurrentSession(host, buildPrefill());
      return;
    }
    dispatchSkillDirectOrPrefill(host, prompt, buildPrefill);
    return;
  }
  const message = skillsForSessionMessage(names);
  dispatchSkillDirectOrPrefill(host, message, () => {
    const draft = takeUnsentDraft(host);
    return draft.trim() ? `${message}\n\n${draft}` : message;
  });
}
