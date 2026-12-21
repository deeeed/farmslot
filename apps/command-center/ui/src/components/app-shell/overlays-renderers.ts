import { html, nothing } from 'lit';

import { sourceObservationAge } from '@farmslot/protocol';

import { shortcutHint } from '../../utils/keyboard-shortcuts-live.js';
import { isUpdateNoticeOpen } from '../../utils/notification-tray.js';
import type { CommandPaletteItem } from '../shared/command-palette-model.js';
import {
  type LazyViewLoader,
  renderLazyOverlay,
  renderLazyView,
} from '../shared/lazy-view-renderer.js';
import { heldDataIsSaved } from '../shared/resource-query-controller.js';

import {
  getLoadedCommandPaletteBuilder,
  getLoadedPairingModule,
  getLoadedVersionDetailsModule,
} from './lazy-modal-bridges.js';
import { shellLazyPanels } from './lazy-panels.js';
import { dismissUpdateBanner, dismissWhatsNew, recheckUpdateSource } from './modals-controller.js';
import { handleCommandPaletteSelect } from './navigation-controller.js';
import { hiddenToolbarPaletteItems } from './quick-actions-renderers.js';
import type { AppShellHost } from './types.js';

export function renderUpdateBanner(host: AppShellHost) {
  const s = host.updateStatus;
  if (!s || !isUpdateNoticeOpen(s, host.updateDismissedSha)) return nothing;
  const state = shellLazyPanels.getState('update-banner');
  if (state.status === 'idle') void shellLazyPanels.load('update-banner');
  if (state.status !== 'loaded') return nothing;
  return html`<update-banner
    .status=${s}
    .current=${host.updateQuery.ready &&
    host.updateQuery.state.sourceObservation?.status === 'ready'}
    .checking=${host.versionDetailsLoading}
    .age=${heldDataIsSaved(host.updateQuery.state)
      ? sourceObservationAge(host.updateQuery.state.sourceObservation?.observedAt)
      : ''}
    .readError=${host.updateQuery.state.error?.message ?? host.versionDetailsError}
    @recheck=${() => void recheckUpdateSource(host)}
    @retry=${() => void host.updateQuery.retry()}
    @dismiss=${() => dismissUpdateBanner(host)}
  ></update-banner>`;
}

export function renderWhatsNewModal(host: AppShellHost) {
  if (!host.whatsNewOpen) return nothing;
  return renderLazyOverlay(
    shellLazyPanels,
    'whats-new',
    () => html`
      <whats-new-modal
        .open=${host.whatsNewOpen}
        @dismiss=${() => dismissWhatsNew(host)}
      ></whats-new-modal>
    `,
    { onClose: () => dismissWhatsNew(host) },
  );
}

export function renderShortcutsModal(host: AppShellHost) {
  if (!host.shortcutsOpen) return nothing;
  const close = () => {
    host.shortcutsOpen = false;
  };
  return renderLazyOverlay(
    shellLazyPanels,
    'keyboard-shortcuts',
    () => html`<keyboard-shortcuts-modal @dismiss=${close}></keyboard-shortcuts-modal>`,
    { onClose: close },
  );
}

function initializePairingIfOpen(host: AppShellHost): void {
  if (!host.pairingOpen) return;
  getLoadedPairingModule()?.openPairingPanel(host);
}

export function openLazyPairingPanel(
  host: AppShellHost,
  registry: LazyViewLoader<'pairing'> = shellLazyPanels,
): void {
  const loaded = getLoadedPairingModule();
  if (loaded) {
    loaded.openPairingPanel(host);
    return;
  }
  host.pairingOpen = true;
  void registry.load('pairing').then((ok) => {
    if (ok) initializePairingIfOpen(host);
  });
}

export function renderLazyPairingPanel(
  host: AppShellHost,
  registry: LazyViewLoader<'pairing'> = shellLazyPanels,
) {
  if (!host.pairingOpen) return nothing;
  return renderLazyOverlay(
    registry,
    'pairing',
    () => {
      const loaded = getLoadedPairingModule();
      return loaded ? html`${loaded.renderPairingPanel(host)}` : html``;
    },
    {
      onClose: () => {
        host.pairingOpen = false;
      },
      onRetrySuccess: () => initializePairingIfOpen(host),
    },
  );
}

export function renderVersionDetailsModal(host: AppShellHost) {
  if (!host.versionDetailsOpen) return nothing;
  return renderLazyOverlay(
    shellLazyPanels,
    'version-details',
    () => {
      const loaded = getLoadedVersionDetailsModule();
      return loaded ? loaded.renderVersionDetailsModalContent(host) : html``;
    },
    {
      onClose: () => {
        host.versionDetailsOpen = false;
      },
    },
  );
}

export function renderCommandPalette(host: AppShellHost) {
  if (!host.commandPaletteOpen) return nothing;
  return renderLazyView(shellLazyPanels, 'command-palette', () => {
    const buildItems = getLoadedCommandPaletteBuilder();
    const items = buildItems
      ? buildItems({
          route: host.route,
          featureFlags: host.featureFlags,
          runs: host.runs,
          slots: host.fleetSlots,
          needsYouCount: host.needsYouCount,
          connection: host.connection,
          nativeNodeParam: host.nativeNodeParam,
          copilotShortcut: shortcutHint('global.copilot'),
        })
      : [];
    items.unshift(...hiddenToolbarPaletteItems(host));
    return html`
      <command-palette
        .open=${host.commandPaletteOpen}
        .items=${items}
        @palette-close=${() => {
          host.commandPaletteOpen = false;
        }}
        @palette-select=${(event: CustomEvent<CommandPaletteItem>) => {
          handleCommandPaletteSelect(host, event.detail);
        }}
      ></command-palette>
    `;
  });
}
