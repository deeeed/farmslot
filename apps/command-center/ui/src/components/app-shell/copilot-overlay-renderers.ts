import { html, nothing } from 'lit';

import { shouldShowCopilotOverlayTrigger } from '../chat/copilot-overlay-trigger.js';
import { renderLazyOverlay } from '../shared/lazy-view-renderer.js';

import { focusCopilotOverlayTarget, setCopilotOverlayOpen } from './copilot-controller.js';
import { getLoadedCopilotOverlayDrawerModule } from './lazy-modal-bridges.js';
import { shellLazyPanels } from './lazy-panels.js';
import { renderQuickActionsLauncher, shouldShowQuickActions } from './quick-actions-renderers.js';
import type { AppShellHost } from './types.js';

export function renderCopilotOverlay(host: AppShellHost) {
  const canShowOverlay = shouldShowCopilotOverlayTrigger({
    workspaceAccess: host.shownWorkspaceAccess,
    route: host.route,
    devCaptureMode: host.devCaptureMode,
    copilotOverlayEnabled: host.featureFlags.copilotOverlay,
  });
  if (!canShowOverlay || !host.copilotOverlayOpen) {
    return shouldShowQuickActions(host) ? renderQuickActionsLauncher(host) : nothing;
  }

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
