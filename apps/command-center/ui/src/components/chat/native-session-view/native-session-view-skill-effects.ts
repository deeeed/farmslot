import { draftWithSkillTokens, skillRunPrompt, skillsForSessionMessage } from '@farmslot/protocol';

import { safeLsSet } from '../../../utils/storage.js';
import { isNativeSkillsApplyDetail } from '../native-skills-picker-model.js';

import {
  canSubmitPrompt,
  prepareUnsentDraft,
  takeUnsentDraft,
} from './native-session-view-composer-effects.js';
import { computeCanResumeSend } from './native-session-view-model.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import type { LocalCommand } from './native-session-view-types.js';

function focusComposer(host: NativeSessionViewState): void {
  const textarea = host.renderRoot?.querySelector<HTMLTextAreaElement>(
    '[data-testid="native-message"]',
  );
  textarea?.focus();
}

function canSendSkillDirectly(
  host: NativeSessionViewState,
  options: { idleOnly: boolean },
): { kind: 'deliver' } | { kind: 'resume' } | { kind: 'prefill' } {
  const session = host.session;
  if (!session || !host.selectedId || host.busy || host.draftAttachments?.length) {
    return { kind: 'prefill' };
  }
  if (options.idleOnly && (session.state === 'running' || session.state === 'waiting')) {
    return { kind: 'prefill' };
  }
  if (host.canSend && canSubmitPrompt(host)) return { kind: 'deliver' };
  // Resuming a closed session clears host.draft, so only auto-resume when no unsent draft exists.
  if (!options.idleOnly && !host.draft.trim() && computeCanResumeSend(host, session)) {
    return { kind: 'resume' };
  }
  return { kind: 'prefill' };
}

function prefillDraftForCurrentSession(host: NativeSessionViewState, text: string): void {
  prepareUnsentDraft(host, text);
  focusComposer(host);
}

/**
 * Send an explicit skill message directly without borrowing `host.draft` (preventing draft loss or
 * cross-session overwrites) and without passing through local slash command interception (so skills
 * named `quiet` or `visual` still reach the runner verbatim).
 * - `idleOnly: true` (`Run now`): prefills when the session is running/waiting instead of queueing.
 * - `idleOnly: false` (`Attach for session`): preserves queueing and closed-session resume paths.
 */
function dispatchSkillDirectOrPrefill(
  host: NativeSessionViewState,
  message: string,
  options: { idleOnly: boolean },
  prefillWhenUnavailable: () => string,
): void {
  const route = canSendSkillDirectly(host, options);
  const session = host.session;
  if (route.kind === 'prefill' || !session) {
    prefillDraftForCurrentSession(host, prefillWhenUnavailable());
    return;
  }
  const originSessionId = host.selectedId;
  const originNodeId = host.selectedNodeId;
  const onSendError = (error: unknown) => {
    if (host.selectedId !== originSessionId || host.selectedNodeId !== originNodeId) return;
    host.error = error instanceof Error ? error.message : String(error);
    prefillDraftForCurrentSession(host, prefillWhenUnavailable());
  };
  if (route.kind === 'resume') {
    void host.create(session, { text: message }).then(() => {
      if (host.selectedId !== originSessionId || host.selectedNodeId !== originNodeId) return;
      // Never prefill while a command is tracked for receipt reconciliation (uncertain delivery).
      if (host.error && !host.localCommand && !host.draft.trim()) {
        prefillDraftForCurrentSession(host, prefillWhenUnavailable());
      }
    }, onSendError);
    return;
  }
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
  void host.deliver(command).catch(onSendError);
}

/**
 * Routes a Skills browser choice through the real composer:
 * - `turn`: prefixes `/skill` tokens to the draft for the next turn.
 * - `session`: sends one attach message directly (supporting queue/resume) without disturbing draft.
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
    dispatchSkillDirectOrPrefill(host, prompt, { idleOnly: true }, buildPrefill);
    return;
  }
  const message = skillsForSessionMessage(names);
  dispatchSkillDirectOrPrefill(host, message, { idleOnly: false }, () => {
    const draft = takeUnsentDraft(host);
    return draft.trim() ? `${message}\n\n${draft}` : message;
  });
}
