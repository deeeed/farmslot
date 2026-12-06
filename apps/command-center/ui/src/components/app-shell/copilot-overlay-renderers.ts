import { html, nothing } from 'lit';

import { currentLocationSnapshot } from '../../utils/app-shell-routing.js';
import {
  buildCommandCenterOverlayContext,
  type CommandCenterOverlayContext,
  shouldShowCopilotOverlayTrigger,
} from '../chat/copilot-overlay-context.js';
import { renderLazyView } from '../shared/lazy-view-renderer.js';

import {
  copyCopilotOverlayLink,
  openFullCopilot,
  openQuickAsksSettings,
  sendCopilotOverlayQuickAsk,
  setCopilotOverlayOpen,
} from './copilot-controller.js';
import { shellLazyPanels } from './lazy-panels.js';
import type { AppShellHost } from './types.js';

function renderCopilotFab(host: AppShellHost) {
  return html`
    <button
      type="button"
      class="fa-copilot-fab"
      data-testid="cc-copilot-overlay-trigger"
      aria-label="Open Co-Pilot Overlay (Cmd+J)"
      title="Co-Pilot Overlay (⌘J)"
      @click=${() => {
        setCopilotOverlayOpen(host, true);
      }}
    >
      <span class="fa-copilot-fab-glyph" aria-hidden="true">✦</span>
      <span>Co-Pilot</span>
      <kbd class="fa-copilot-fab-kbd">⌘J</kbd>
    </button>
  `;
}

function renderCopilotOverlayHeader(
  host: AppShellHost,
  overlayContext: CommandCenterOverlayContext,
) {
  const copyLabel =
    host.copilotOverlayCopyState === 'copied'
      ? 'Copied'
      : host.copilotOverlayCopyState === 'failed'
        ? 'Copy failed'
        : 'Copy link';
  return html`
    <header class="fa-copilot-overlay-header">
      <div class="fa-copilot-overlay-title-group">
        <span class="fa-copilot-overlay-title">
          <span class="fa-copilot-overlay-title-glyph" aria-hidden="true">✦</span>
          Co-Pilot
        </span>
        <button
          type="button"
          class="fa-copilot-overlay-context ${host.copilotOverlayIncludeContext ? '' : 'detached'}"
          data-testid="cc-copilot-overlay-context-toggle"
          aria-pressed=${host.copilotOverlayIncludeContext ? 'true' : 'false'}
          title=${host.copilotOverlayIncludeContext
            ? `Screen context attached (${overlayContext.screenSummary}). Click to exclude.`
            : `Screen context excluded. Click to attach ${overlayContext.screenSummary}.`}
          @click=${() => {
            host.copilotOverlayIncludeContext = !host.copilotOverlayIncludeContext;
          }}
        >
          <span aria-hidden="true">${host.copilotOverlayIncludeContext ? '📍' : '+'}</span>
          <span
            class="fa-copilot-overlay-context-text"
            data-testid="cc-copilot-overlay-context-badge"
          >
            ${host.copilotOverlayIncludeContext ? overlayContext.badgeLabel : 'Attach screen'}
          </span>
          ${host.copilotOverlayIncludeContext ? html`<span aria-hidden="true">×</span>` : nothing}
        </button>
      </div>
      <div class="fa-copilot-overlay-actions">
        <button
          type="button"
          class="fa-copilot-overlay-btn ${host.copilotOverlayCopyState === 'copied'
            ? 'copied'
            : ''}"
          data-testid="cc-copilot-overlay-copy-link"
          title="Copy link to current screen"
          @click=${() => void copyCopilotOverlayLink(host, overlayContext.linkHref)}
        >
          ${copyLabel}
        </button>
        <button
          type="button"
          class="fa-copilot-overlay-btn"
          data-testid="cc-copilot-overlay-expand"
          title="Expand to full-screen Co-Pilot"
          @click=${() => openFullCopilot(host)}
        >
          Full view ↗
        </button>
        <button
          type="button"
          class="fa-copilot-overlay-btn fa-copilot-overlay-close"
          data-testid="cc-copilot-overlay-close"
          aria-label="Close Co-Pilot Overlay"
          title="Close (Esc)"
          @click=${() => {
            setCopilotOverlayOpen(host, false);
          }}
        >
          ×
        </button>
      </div>
    </header>
  `;
}

function renderCopilotOverlayQuickAsks(
  host: AppShellHost,
  overlayContext: CommandCenterOverlayContext,
) {
  return html`
    <div class="fa-copilot-overlay-quick-asks" aria-label="Quick prompts for this screen">
      ${overlayContext.quickAsks.map(
        (chip) => html`
          <button
            type="button"
            class="fa-copilot-overlay-chip"
            data-testid="cc-copilot-overlay-quick-ask-${chip.id}"
            title=${chip.prompt}
            @click=${() => sendCopilotOverlayQuickAsk(host, chip, overlayContext)}
          >
            <span aria-hidden="true">✦</span>
            <span>${chip.label}</span>
          </button>
        `,
      )}
      <button
        type="button"
        class="fa-copilot-overlay-chip fa-copilot-overlay-chip--config"
        data-testid="cc-copilot-overlay-quick-asks-config"
        aria-label="Configure Quick Asks"
        title="Configure Quick Asks in Settings"
        @click=${() => openQuickAsksSettings(host)}
      >
        <span aria-hidden="true">⚙</span>
      </button>
    </div>
  `;
}

export function renderCopilotOverlay(host: AppShellHost) {
  const canShowTrigger = shouldShowCopilotOverlayTrigger({
    workspaceAccess: host.shownWorkspaceAccess,
    route: host.route,
    devCaptureMode: host.devCaptureMode,
    copilotOverlayEnabled: host.featureFlags.copilotOverlay,
  });
  if (!canShowTrigger) return nothing;
  if (!host.copilotOverlayOpen) return renderCopilotFab(host);

  const loc = currentLocationSnapshot();
  const overlayContext = buildCommandCenterOverlayContext({
    route: host.route,
    slotParam: host.slotParam,
    runParam: host.runParam,
    familyParam: host.familyParam,
    decisionGateParam: host.decisionGateParam,
    configParam: host.configParam,
    globalFilters: host.globalFilters,
    locationHash: loc.hash,
    locationHref: loc.href,
    quickAskConfig: host.quickAskConfig,
  });

  return html`
    <div
      class="fa-copilot-overlay-backdrop"
      data-testid="cc-copilot-overlay-backdrop"
      @click=${(event: Event) => {
        if (event.target === event.currentTarget) {
          setCopilotOverlayOpen(host, false);
        }
      }}
    >
      <aside
        class="fa-copilot-overlay-drawer"
        data-testid="cc-copilot-overlay-drawer"
        role="dialog"
        aria-modal="false"
        aria-label="Co-Pilot Overlay"
        @click=${(event: Event) => event.stopPropagation()}
      >
        ${renderCopilotOverlayHeader(host, overlayContext)}
        ${renderCopilotOverlayQuickAsks(host, overlayContext)}
        <div class="fa-copilot-overlay-body">
          ${renderLazyView(
            shellLazyPanels,
            'copilot',
            () =>
              html`<chat-panel
                open
                overlay
                .globalFilters=${host.globalFilters}
                .screenContextPrefix=${host.copilotOverlayIncludeContext
                  ? overlayContext.contextHeader
                  : ''}
              ></chat-panel>`,
          )}
        </div>
      </aside>
    </div>
  `;
}
