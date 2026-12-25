import {
  type ChatClientContext,
  type CopilotRuntimeSession,
  type CopilotStatusResult,
  Methods,
} from '@farmslot/protocol';
import { type NativeConversationState, resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import type { followSessionCardReceipts } from '../../utils/native-card-receipt-sync.js';
import { publishActivityNotice } from '../../utils/notification-tray.js';
import { navigateHash } from '../../utils/url-state.js';
import type { ChatPanel } from '../chat/chat-panel.js';
import type { CopilotPromptRequestDetail } from '../chat/copilot-handoff-prompts.js';
import type {
  CommandCenterOverlayContext,
  CopilotOverlayQuickAsk,
} from '../chat/copilot-overlay-context.js';

import { shellLazyPanels } from './lazy-panels.js';
import { applyShellHash } from './navigation-controller.js';
import type { AppShellHost } from './types.js';

/** Loaded with the alert tracker, so a settled card stops alerting with no chat view open. */
let followReceipts: typeof followSessionCardReceipts | undefined;

const copilotAlertEpochs = new WeakMap<AppShellHost, number>();

function bumpCopilotAlertEpoch(host: AppShellHost): number {
  const next = (copilotAlertEpochs.get(host) ?? 0) + 1;
  copilotAlertEpochs.set(host, next);
  return next;
}

export function stopCopilotAlertSubscription(host: AppShellHost): void {
  bumpCopilotAlertEpoch(host);
  host.stopCopilotAlertStream?.();
  host.stopCopilotAlertStream = undefined;
  host.copilotAlertTargetKey = '';
  host.copilotAlertTracker?.reset();
  host.copilotNeedsAttention = false;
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
  const epoch = bumpCopilotAlertEpoch(host);
  host.copilotAlertTargetKey = key;
  let trackerLoadFailed = false;
  const loadTracker = (): Promise<NonNullable<AppShellHost['copilotAlertTracker']>> => {
    if (host.copilotAlertTracker) return Promise.resolve(host.copilotAlertTracker);
    return Promise.all([
      import('../../utils/copilot-notification-monitor.js'),
      import('../../utils/native-card-receipt-sync.js'),
    ]).then(([{ CopilotConversationAlertTracker }, receiptSync]) => {
      followReceipts = receiptSync.followSessionCardReceipts;
      host.copilotAlertTracker ??= new CopilotConversationAlertTracker((needsAttention) => {
        host.copilotNeedsAttention = needsAttention;
      });
      return host.copilotAlertTracker;
    });
  };
  let observationChain: Promise<void> = Promise.resolve();
  const processSnapshot = (
    tracker: NonNullable<AppShellHost['copilotAlertTracker']>,
    data: Parameters<NonNullable<AppShellHost['copilotAlertTracker']>['observe']>[0],
    ready: boolean,
    subscriptionId: string | undefined,
  ): void => {
    if (copilotAlertEpochs.get(host) !== epoch || host.copilotAlertTargetKey !== key) return;
    followReceipts?.(data.session, subscriptionId);
    host.copilotNeedsAttention = tracker.needsAttention(data);
    const alerts = tracker.observe(data, ready);
    if (alerts.length === 0) return;
    const viewingCopilot =
      typeof document !== 'undefined' &&
      document.hasFocus() &&
      (host.route === 'copilot' ||
        (host.copilotOverlayOpen && host.copilotDrawerTarget === 'primary'));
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
  };
  const receive = (convState: NativeConversationState): void => {
    if (!convState.data || trackerLoadFailed) return;
    const data = convState.data;
    const ready = convState.status === 'ready';
    if (host.copilotAlertTracker) {
      processSnapshot(host.copilotAlertTracker, data, ready, convState.subscriptionId);
      return;
    }
    observationChain = observationChain
      .then(() => (trackerLoadFailed ? undefined : loadTracker()))
      .then((tracker) => {
        if (tracker) processSnapshot(tracker, data, ready, convState.subscriptionId);
      })
      .catch((error: unknown) => {
        if (trackerLoadFailed) return;
        trackerLoadFailed = true;
        // Background alert badges are optional; the Co-Pilot view still streams directly on open.
        console.warn('[copilot-alerts] failed to load alert monitor:', error);
      });
  };
  let stopped = false;
  let stopObserving: (() => void) | undefined;
  const stop = (): void => {
    stopped = true;
    stopObserving?.();
  };
  host.stopCopilotAlertStream = stop;
  // Conversation code loads for a pinned Co-Pilot, not for every page.
  void import('../chat/native-session-observation.js')
    .then(({ observeNativeConversationResource }) => {
      if (!stopped) stopObserving = observeNativeConversationResource(target, receive);
    })
    .catch((error: unknown) => {
      // Optional like the monitor above. Forget the stream so the next status update tries again.
      if (host.stopCopilotAlertStream === stop) host.stopCopilotAlertStream = undefined;
      console.warn('[copilot-alerts] failed to load conversation observation:', error);
    });
}

export async function focusCopilotOverlayTarget(host: AppShellHost): Promise<void> {
  await host.updateComplete;
  if (!host.copilotOverlayOpen) return;
  const nativeView = host.querySelector<HTMLElement>(
    '.fa-copilot-overlay-drawer native-session-view',
  );
  const focusTarget =
    nativeView?.shadowRoot?.querySelector<HTMLElement>('inline-token-composer') ??
    host.querySelector<HTMLElement>('.fa-copilot-overlay-drawer textarea') ??
    host.querySelector<HTMLElement>('[data-testid="cc-copilot-overlay-close"]');
  focusTarget?.focus();
}

export function setCopilotOverlayOpen(host: AppShellHost, open: boolean): void {
  if (host.copilotOverlayOpen === open) return;
  host.copilotOverlayOpen = open;
  if (open) {
    host.quickActionsOpen = false;
    // ⌘J / ✦ always reopen on the primary Co-Pilot, never a sidekick left selected earlier.
    host.copilotDrawerTarget = 'primary';
  }
  const ready = open
    ? Promise.all([
        shellLazyPanels.load('copilot-overlay-drawer'),
        shellLazyPanels.load('copilot'),
      ]).then(([drawerLoaded, copilotLoaded]) => drawerLoaded && copilotLoaded)
    : host.updateComplete.then(() => true);
  void ready.then((ok) => {
    if (open) {
      if (ok) void focusCopilotOverlayTarget(host);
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
  const deliver = async () => {
    if (!host.copilotOverlayOpen) return;
    const panel = host.querySelector<ChatPanel>('.fa-copilot-overlay-drawer chat-panel');
    if (!panel) return;
    if (host.copilotOverlayIncludeContext) {
      const [
        { deliverCopilotPromptToPanel },
        { buildChatClientContext },
        { formatOverlayPromptWithContext },
      ] = await Promise.all([
        import('../chat/copilot-handoff-prompts.js'),
        import('../chat/chat-client-context.js'),
        import('../chat/copilot-overlay-context.js'),
      ]);
      if (!host.copilotOverlayOpen) return;
      const prompt = formatOverlayPromptWithContext(chip.prompt, overlayContext, true);
      deliverCopilotPromptToPanel(panel, { prompt, submit: true }, buildChatClientContext());
      return;
    }
    void panel.submitPrompt(chip.prompt, undefined, 'general');
  };
  if (shellLazyPanels.getState('copilot').status === 'loaded') {
    void deliver().catch((error: unknown) => {
      // Recoverable dynamic chunk load failure on click; log without leaving an unhandled rejection.
      console.warn('[copilot-overlay] failed to deliver quick ask:', error);
    });
    return;
  }
  void shellLazyPanels
    .load('copilot')
    .then(async (loaded) => {
      if (!loaded) return;
      await host.updateComplete;
      await deliver();
    })
    .catch((error: unknown) => {
      // Recoverable dynamic chunk load failure on click; log without leaving an unhandled rejection.
      console.warn('[copilot-overlay] failed to deliver quick ask:', error);
    });
}

export function openQuickAsksSettings(host: AppShellHost): void {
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
  void Promise.all([shellLazyPanels.load('copilot'), import('../chat/copilot-handoff-prompts.js')])
    .then(async ([loaded, { deliverCopilotPromptToPanel }]) => {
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
    })
    .catch((error: unknown) => {
      // Recoverable dynamic chunk load failure; navigation to #copilot still surfaces retry UI if needed.
      console.warn('[copilot-handoff] failed to load prompt helper:', error);
    });
}
