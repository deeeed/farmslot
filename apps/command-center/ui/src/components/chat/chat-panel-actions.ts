import { html, nothing, type TemplateResult } from 'lit';

import type { CopilotRuntimeSession } from '@farmslot/protocol';

import '../shared/workspace-pin.js';

export interface CopilotBarActionsInput {
  targetChoice: 'copilot' | 'agent';
  overlay: boolean;
  soulOpen: boolean;
  settings: boolean;
  nativeCopilotSupported: boolean;
  active: boolean;
  disabled: boolean;
  runtime?: CopilotRuntimeSession;
  onOpenSoul: () => void;
  onToggleSettings: () => void;
  onNewSession: () => unknown;
  onStart: () => unknown;
  onStop: () => unknown;
}

/** Shared enabled decision for Co-Pilot "New session" rotation across `#copilot` and overlay. */
export function canRotateCopilotSession(
  runtime: Pick<CopilotRuntimeSession, 'status'> | null | undefined,
  disabled: boolean,
  inFlight: boolean,
): boolean {
  return !disabled && !inFlight && runtime?.status !== 'starting' && runtime?.status !== 'stopping';
}

/** Render the Co-Pilot header bar action buttons for `#copilot` and embedded overlay modes. */
export function renderCopilotBarActions(input: CopilotBarActionsInput): TemplateResult {
  const {
    targetChoice,
    overlay,
    soulOpen,
    settings,
    nativeCopilotSupported,
    active,
    disabled,
    runtime,
  } = input;
  const canRotate =
    !overlay && targetChoice === 'copilot' && (active || Boolean(runtime?.nativeSession));
  const rotateDisabled = !canRotateCopilotSession(runtime, disabled, false);
  return html`
    ${targetChoice === 'copilot' && !overlay
      ? html`<workspace-pin data-testid="copilot-sidebar-pin" copilot></workspace-pin>`
      : nothing}
    ${targetChoice === 'copilot'
      ? html`<button
            type="button"
            class=${soulOpen ? 'copilot-btn--active' : ''}
            data-testid="copilot-soul"
            ?disabled=${!nativeCopilotSupported}
            @click=${input.onOpenSoul}
          >
            Soul &amp; Memory
          </button>
          ${!overlay
            ? html`<button
                type="button"
                class=${settings ? 'copilot-btn--active' : ''}
                data-testid="copilot-settings"
                @click=${input.onToggleSettings}
              >
                Settings
              </button>`
            : nothing}`
      : nothing}
    ${canRotate
      ? html`<button
          type="button"
          data-testid="copilot-new-session"
          title="Start a fresh Co-Pilot session and archive the current conversation"
          ?disabled=${rotateDisabled}
          @click=${input.onNewSession}
        >
          New session
        </button>`
      : nothing}
    ${!active && runtime?.nativeSession
      ? html`<button
          type="button"
          class="copilot-btn--primary"
          data-testid="copilot-restart"
          ?disabled=${disabled}
          @click=${input.onStart}
        >
          Start Co-Pilot
        </button>`
      : nothing}
    ${active || (runtime?.status === 'failed' && runtime.nativeSession)
      ? html`<button
          type="button"
          class="copilot-btn--danger"
          data-testid="copilot-stop"
          ?disabled=${disabled}
          @click=${input.onStop}
        >
          Stop Co-Pilot
        </button>`
      : nothing}
  `;
}
