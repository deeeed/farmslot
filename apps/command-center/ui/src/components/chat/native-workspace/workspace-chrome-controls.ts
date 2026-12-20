import { css, html, nothing } from 'lit';

/** Event `<native-workspace>` fires when its Expand / Restore control is pressed. */
export const WORKSPACE_EXPAND_TOGGLE_EVENT = 'workspace-expand-toggle';

export function workspaceSidebarToggleTitle(collapsed: boolean): string {
  return collapsed ? 'Show file list' : 'Hide file list (more room for the preview)';
}

export function renderWorkspaceSidebarToggle(collapsed: boolean, onToggle: () => void) {
  return html`<button
    type="button"
    class="ws-icon-btn ws-sidebar-toggle"
    data-testid="workspace-toggle-sidebar"
    aria-expanded=${!collapsed}
    aria-pressed=${!collapsed}
    aria-label=${workspaceSidebarToggleTitle(collapsed)}
    title=${workspaceSidebarToggleTitle(collapsed)}
    @click=${onToggle}
  >
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" />
      <line x1="6" y1="2.5" x2="6" y2="13.5" stroke="currentColor" />
      ${collapsed
        ? html`<path d="M9 6l2 2-2 2" fill="none" stroke="currentColor" />`
        : html`<path d="M4.5 6L3 8l1.5 2" fill="none" stroke="currentColor" />`}
    </svg>
  </button>`;
}

export interface WorkspaceExpandControl {
  expandable: boolean;
  expanded: boolean;
  onToggle: () => void;
  className?: string;
}

/** Below this width Chat and Workspace never sit side by side, so there is no split to expand. */
export const workspaceExpandToggleStyles = css`
  @media (max-width: 1000px) {
    button.ws-expand-toggle {
      display: none;
    }
  }
`;

export function renderWorkspaceExpandToggle(control?: WorkspaceExpandControl) {
  if (!control?.expandable) return nothing;
  const label = control.expanded
    ? 'Restore Chat / Workspace split'
    : 'Expand Workspace to full width';
  return html`<button
    type="button"
    class="ws-expand-toggle ${control.className ?? 'ws-icon-btn'}"
    data-testid="workspace-expand-toggle"
    aria-pressed=${control.expanded}
    aria-label=${label}
    title=${label}
    @click=${control.onToggle}
  >
    ${control.expanded ? '⇲' : '⇱'}
  </button>`;
}

/** Dispatches the expand request from the workspace host; the session view owns the layout. */
export function requestWorkspaceExpand(
  host: Pick<EventTarget, 'dispatchEvent'>,
  expanded: boolean,
): void {
  host.dispatchEvent(
    new CustomEvent(WORKSPACE_EXPAND_TOGGLE_EVENT, {
      detail: { expanded: !expanded },
      bubbles: true,
      composed: true,
    }),
  );
}
