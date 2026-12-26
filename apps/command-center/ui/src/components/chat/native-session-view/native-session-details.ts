import { html, nothing } from 'lit';

import type {
  NativeSessionAnalytics,
  NativeSessionInfo,
  NativeSessionSwitchProfileResult,
} from '@farmslot/protocol';

import '../native-instruction-preview.js';
import '../native-session-profile-switch.js';

import { copyTextToClipboard } from '../../../utils/clipboard.js';
import { renderSessionCostDetail } from '../native-session-cost-ui.js';
import { renderSessionInstructionsDisclosure } from '../native-session-origin-ui.js';
import { nativeWorkerViewPin } from '../native-worker-target.js';

import { showChangedSession } from './native-session-view-action-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

/** The instructions pill, and the file its chips opened, for the header and the compact menu. */
function renderSessionInstructions(host: NativeSessionViewState, session: NativeSessionInfo) {
  const { instructions } = session;
  return html`${renderSessionInstructionsDisclosure({
    instructions,
    expanded: host.instructionsOpen,
    canOpen: host.workspaceAllowed,
    onToggle: () => {
      host.instructionsOpen = !host.instructionsOpen;
    },
    onOpen: (source) => {
      host.instructionFile = source;
    },
  })}
  ${host.instructionFile && host.workspaceAllowed
    ? html`<native-instruction-preview
        .file=${host.instructionFile}
        .path=${instructions?.sourceTargets?.[host.instructionFile] ?? host.instructionFile}
        .cwd=${session.cwd}
        .sessionId=${session.id}
        .executionNodeId=${session.executionNodeId}
        .worker=${host.worker ? nativeWorkerViewPin(host.worker) : undefined}
        @preview-close=${() => {
          host.instructionFile = '';
        }}
      ></native-instruction-preview>`
    : nothing}`;
}

function sessionIdentifier(label: string, value: string) {
  return html`<div class="session-id">
    <span>${label}</span><code>${value || '—'}</code> ${value
      ? html`<button
          type="button"
          aria-label=${`Copy ${label}`}
          @click=${async (event: Event) => {
            const button = event.currentTarget;
            if (!(button instanceof HTMLButtonElement)) return;
            try {
              await copyTextToClipboard(value);
              button.textContent = 'Copied';
            } catch {
              button.textContent = 'Copy failed';
            }
          }}
        >
          Copy
        </button>`
      : nothing}
  </div>`;
}

function renderSessionProfileSwitch(host: NativeSessionViewState, session: NativeSessionInfo) {
  if (host.worker || host.fixedTarget || session.workerManaged) return nothing;
  return html`<native-session-profile-switch
    .api=${host.api}
    .session=${session}
    ?disabled=${host.busy || !host.connected}
    @native-session-profile-switched=${(event: CustomEvent<NativeSessionSwitchProfileResult>) => {
      showChangedSession(host, event.detail.session);
    }}
  ></native-session-profile-switch>`;
}

export function renderSessionDetails(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  analytics?: NativeSessionAnalytics | null,
) {
  return html`<button
      type="button"
      class="compact-details-trigger"
      data-testid="native-session-details-toggle"
      aria-label="Session details"
      aria-haspopup="dialog"
      @click=${(event: Event) => {
        const trigger = event.currentTarget;
        if (
          trigger instanceof HTMLButtonElement &&
          trigger.nextElementSibling instanceof HTMLDialogElement
        )
          trigger.nextElementSibling.showModal();
      }}
    >
      ${host.compact ? 'Details' : 'Session details'}
    </button>
    <dialog
      class="session-details"
      aria-label="Session details"
      data-testid="native-session-details"
      @keydown=${(event: KeyboardEvent) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
      @click=${(event: MouseEvent) => {
        if (event.target === event.currentTarget && event.target instanceof HTMLDialogElement)
          event.target.close();
      }}
    >
      <section data-testid="native-session-details-popover">
        <form method="dialog">
          <strong>Session details</strong><button aria-label="Close session details">×</button>
        </form>
        <div>
          ${session.name ? `${session.name} · ` : ''}${session.runner} ·
          ${session.observedModel ?? session.model ?? 'Runner default'} · ${session.mode}
        </div>
        <div>${session.cwd}${session.profileId ? ` · Profile ${session.profileId}` : ''}</div>
        ${host.compact ? renderSessionProfileSwitch(host, session) : nothing}
        ${host.compact ? renderSessionInstructions(host, session) : nothing}
        ${renderSessionCostDetail({ session, analytics })}
        ${sessionIdentifier('Session ID', session.id)}${sessionIdentifier(
          'Conversation ID',
          session.nativeSessionId,
        )}
        <div>Node: ${session.executionNodeId} · Version: ${session.version}</div>
        <div>Account: ${session.accountContextId}</div>
      </section>
    </dialog>`;
}

export function renderSessionIdentityBar(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  sessionAnalytics?: NativeSessionAnalytics | null,
) {
  if (host.compact) return nothing;
  return html`<div class="identity">
    <strong
      >${session.name ? `${session.name} · ` : ''}${session.runner} ·
      ${session.model ?? 'Runner default'} · ${session.mode}</strong
    ><span class="meta"
      >${session.cwd}${session.profileId ? ` · Profile ${session.profileId}` : ''}</span
    >
    ${host.renderApprovalMode(session)} ${renderSessionProfileSwitch(host, session)}
    ${renderSessionInstructions(host, session)}
    ${renderSessionDetails(host, session, sessionAnalytics)}
  </div>`;
}
