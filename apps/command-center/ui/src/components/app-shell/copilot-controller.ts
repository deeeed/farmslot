import {
  type ChatClientContext,
  type CopilotRuntimeSession,
  type CopilotStatusResult,
  Methods,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import { publishActivityNotice } from '../../utils/notification-tray.js';
import { navigateHash } from '../../utils/url-state.js';
import { buildChatClientContext } from '../chat/chat-client-context.js';
import type { ChatPanel } from '../chat/chat-panel.js';
import {
  type CopilotPromptRequestDetail,
  deliverCopilotPromptToPanel,
} from '../chat/copilot-handoff-prompts.js';
import {
  type CommandCenterOverlayContext,
  type CopilotOverlayQuickAsk,
  formatOverlayPromptWithContext,
} from '../chat/copilot-overlay-context.js';
import { observeNativeConversationResource } from '../chat/native-session-observation.js';

import { shellLazyPanels } from './lazy-panels.js';
import { applyShellHash } from './navigation-controller.js';
import type { AppShellHost } from './types.js';

export function stopCopilotAlertSubscription(host: AppShellHost): void {
  host.stopCopilotAlertStream?.();
  host.stopCopilotAlertStream = undefined;
  host.copilotAlertTargetKey = '';
  host.copilotAlertTracker.reset();
}

export function bindCopilotAlertStatus(host: AppShellHost): void {
  if (host.shownWorkspaceAccess === 'farm' && host.featureFlags.copilot) {
    host.copilotAlertStatusQuery.setQuery(
      resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {}),
    );
    return;
  }
  host.copilotAlertStatusQuery.setQuery(undefined);
  stopCopilotAlertSubscription(host);
}

export function syncCopilotAlertSubscription(
  host: AppShellHost,
  session?: CopilotRuntimeSession,
): void {
  const target = session?.nativeSession;
  if (
    !target ||
    !target.sessionId ||
    !host.featureFlags.copilot ||
    host.shownWorkspaceAccess !== 'farm'
  ) {
    stopCopilotAlertSubscription(host);
    return;
  }
  const key = `${target.executionNodeId ?? 'local'}:${target.sessionId}`;
  if (key === host.copilotAlertTargetKey && host.stopCopilotAlertStream) {
    return;
  }
  stopCopilotAlertSubscription(host);
  host.copilotAlertTargetKey = key;
  host.stopCopilotAlertStream = observeNativeConversationResource(target, (convState) => {
    if (!convState.data) return;
    const alerts = host.copilotAlertTracker.observe(convState.data, convState.status === 'ready');
    if (alerts.length === 0) return;
    const viewingCopilot =
      typeof document !== 'undefined' &&
      document.hasFocus() &&
      (host.route === 'copilot' || host.copilotOverlayOpen);
    if (viewingCopilot) return;
    const owner = getResourceWorkspaceKey();
    for (const alert of alerts) {
      publishActivityNotice(owner, {
        id: alert.id,
        category: 'copilot',
        title: alert.title,
        body: alert.body,
        route: '#copilot',
        openCopilotOverlay: true,
      });
    }
  });
}

export function setCopilotOverlayOpen(host: AppShellHost, open: boolean): void {
  if (host.copilotOverlayOpen === open) return;
  host.copilotOverlayOpen = open;
  const ready = open
    ? shellLazyPanels.load('copilot').then((loaded) => (loaded ? host.updateComplete : false))
    : host.updateComplete;
  void ready.then((ok) => {
    if (open) {
      if (!ok || !host.copilotOverlayOpen) return;
      const nativeView = host.querySelector<HTMLElement>(
        '.fa-copilot-overlay-drawer native-session-view',
      );
      const focusTarget =
        nativeView?.shadowRoot?.querySelector<HTMLElement>('textarea') ??
        host.querySelector<HTMLElement>('.fa-copilot-overlay-drawer textarea') ??
        host.querySelector<HTMLElement>('[data-testid="cc-copilot-overlay-close"]');
      focusTarget?.focus();
    } else {
      host.querySelector<HTMLElement>('[data-testid="cc-copilot-overlay-trigger"]')?.focus();
    }
  });
}

export function openFullCopilot(host: AppShellHost): void {
  host.copilotOverlayOpen = false;
  if (!host.featureFlags.copilot) return;
  navigateHash('#copilot?copilotTarget=copilot');
  applyShellHash(host);
}

export function handleOpenCopilotOverlayEvent(host: AppShellHost): void {
  if (host.featureFlags.copilotOverlay) {
    setCopilotOverlayOpen(host, true);
    return;
  }
  if (host.featureFlags.copilot) {
    navigateHash('#copilot');
  }
}

export async function copyCopilotOverlayLink(host: AppShellHost, href: string): Promise<void> {
  if (!href) return;
  try {
    await copyTextToClipboard(href);
    host.copilotOverlayCopyState = 'copied';
  } catch {
    // Surface the failure state on the button so the user knows the link was not copied.
    host.copilotOverlayCopyState = 'failed';
  }
  clearTimeout(host.copilotOverlayCopyTimer);
  host.copilotOverlayCopyTimer = setTimeout(() => {
    host.copilotOverlayCopyState = 'idle';
  }, 1800);
}

export function sendCopilotOverlayQuickAsk(
  host: AppShellHost,
  chip: CopilotOverlayQuickAsk,
  overlayContext: CommandCenterOverlayContext,
): void {
  const deliver = () => {
    if (!host.copilotOverlayOpen) return;
    const panel = host.querySelector<ChatPanel>('.fa-copilot-overlay-drawer chat-panel');
    if (!panel) return;
    if (host.copilotOverlayIncludeContext) {
      const prompt = formatOverlayPromptWithContext(chip.prompt, overlayContext, true);
      deliverCopilotPromptToPanel(panel, { prompt, submit: true }, buildChatClientContext());
      return;
    }
    void panel.submitPrompt(chip.prompt, undefined, 'general');
  };
  if (shellLazyPanels.getState('copilot').status === 'loaded') {
    deliver();
    return;
  }
  void shellLazyPanels.load('copilot').then(async (loaded) => {
    if (!loaded) return;
    await host.updateComplete;
    deliver();
  });
}

export function openQuickAsksSettings(host: AppShellHost): void {
  host.copilotOverlayOpen = false;
  navigateHash('#config/settings?section=quick-asks');
  applyShellHash(host);
}

export function handleCopilotPromptRequest(
  host: AppShellHost,
  event: CustomEvent<CopilotPromptRequestDetail>,
): void {
  if (gateway.workspaceAccess !== 'farm' || !host.featureFlags.copilot) return;
  const detail = event.detail;
  if (!detail?.prompt) return;
  const expectedWorkspaceKey = getResourceWorkspaceKey();
  navigateHash('#copilot?copilotTarget=copilot');
  applyShellHash(host);
  void shellLazyPanels.load('copilot').then(async (loaded) => {
    if (!loaded) return;
    await host.updateComplete;
    if (getResourceWorkspaceKey() !== expectedWorkspaceKey) return;
    const panel = host.querySelector<ChatPanel>('chat-panel');
    const contextOverride: Partial<ChatClientContext> = {
      ...(detail.contextOverride ?? {}),
      ...(detail.runId ? { selectedRunId: detail.runId } : {}),
      ...(detail.stepName ? { selectedStepName: detail.stepName } : {}),
      ...(detail.sourceSurface ? { surfaceId: detail.sourceSurface } : {}),
      affordances: [...(detail.contextOverride?.affordances ?? []), 'failure-diagnosis'],
    };
    deliverCopilotPromptToPanel(panel, detail, contextOverride);
  });
}
