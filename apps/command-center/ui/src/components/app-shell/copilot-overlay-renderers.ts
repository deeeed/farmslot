import { html, nothing } from 'lit';

import { copilotDisplayName } from '@farmslot/protocol';

import { shouldShowCopilotOverlayTrigger } from '../chat/copilot-overlay-trigger.js';
import { renderLazyOverlay } from '../shared/lazy-view-renderer.js';

import { focusCopilotOverlayTarget, setCopilotOverlayOpen } from './copilot-controller.js';
import { getLoadedCopilotOverlayDrawerModule } from './lazy-modal-bridges.js';
import { shellLazyPanels } from './lazy-panels.js';
import type { AppShellHost } from './types.js';

function renderCopilotFab(host: AppShellHost) {
  const label = copilotDisplayName(host.pinnedCopilotSession);
  return html`
    <button
      type="button"
      class="fa-copilot-fab"
      data-testid="cc-copilot-overlay-trigger"
      aria-label="Open ${label} Overlay (Cmd+J)"
      title="${label} Overlay (⌘J)"
      @click=${() => {
        setCopilotOverlayOpen(host, true);
      }}
    >
      <span class="fa-copilot-fab-glyph" aria-hidden="true">✦</span>
      <span>${label}</span>
      <kbd class="fa-copilot-fab-kbd">⌘J</kbd>
    </button>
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

  return renderLazyOverlay(
    shellLazyPanels,
    'copilot-overlay-drawer',
    () => {
      const loaded = getLoadedCopilotOverlayDrawerModule();
      return loaded ? loaded.renderCopilotOverlayDrawer(host) : html``;
    },
    {
      onClose: () => setCopilotOverlayOpen(host, false),
      onRetrySuccess: () => {
        void shellLazyPanels.load('copilot').then((loaded) => {
          if (loaded) void focusCopilotOverlayTarget(host);
        });
      },
    },
  );
}
