import { html, nothing } from 'lit';
import { keyed } from 'lit/directives/keyed.js';

import '../../shared/workspace-pin.js';

import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { type ChatOpenSessionDetail, closeSessionPeek } from '../chat-session-link.js';
import { renderWorkspaceExpandToggle } from '../native-workspace/workspace-chrome-controls.js';

import type { NativeSessionViewState } from './native-session-view-state.js';

/** The peeked session's name when this view has listed it, else its short id. */
function peekTitle(host: NativeSessionViewState, peek: ChatOpenSessionDetail): string {
  const listed = host.sessions.find(
    (session) => session.id === peek.sessionId && session.executionNodeId === peek.executionNodeId,
  );
  return listed?.name?.trim() || peek.sessionId.slice(0, 8);
}

/**
 * A linked session, live and compact, beside the conversation. Keyed by target so another link
 * mounts a fresh view; compact, it binds no URL state and leaves session links to this view.
 */
export function renderSessionPeek(host: NativeSessionViewState) {
  const peek = host.peekSession;
  if (!peek || host.compact) return undefined;
  return html`<section class="session-peek" data-testid="session-peek">
    <div class="session-peek-bar">
      <span class="session-peek-title" title=${peek.sessionId}>${peekTitle(host, peek)}</span>
      <span class="session-peek-node">${peek.executionNodeId}</span>
      <a class="session-peek-open" data-testid="session-peek-open-full" href=${peek.hash}
        >Open full</a
      >
      ${host.hasFarmWorkspaceAccess
        ? html`<workspace-pin
            compact
            data-testid="session-peek-pin"
            .nativeSessionId=${peek.sessionId}
            .executionNodeId=${peek.executionNodeId}
            .workspaceScope=${host.storageScope || getResourceWorkspaceKey() || ''}
            .label=${peekTitle(host, peek)}
          ></workspace-pin>`
        : nothing}
      ${renderWorkspaceExpandToggle({
        expandable: true,
        expanded: host.workspaceExpanded,
        className: 'session-peek-btn',
        onToggle: () => {
          host.workspaceExpanded = !host.workspaceExpanded;
        },
      })}
      <button
        type="button"
        class="session-peek-btn"
        data-testid="session-peek-close"
        aria-label="Close session"
        title="Close session"
        @click=${() => closeSessionPeek(host)}
      >
        ×
      </button>
    </div>
    ${keyed(
      `${peek.executionNodeId}\0${peek.sessionId}`,
      html`<native-session-view
        fixedTarget
        compact
        navigationRoute="native"
        data-testid="session-peek-view"
        .api=${host.api}
        .initialSessionId=${peek.sessionId}
        .initialExecutionNodeId=${peek.executionNodeId}
      ></native-session-view>`,
    )}
  </section>`;
}
