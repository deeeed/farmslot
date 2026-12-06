import { html, nothing } from 'lit';

import { type NodeInfo, sourceObservationAge } from '@farmslot/protocol';

import { COMMAND_CENTER_APP_VERSION, COMMAND_CENTER_RELEASE_NOTES } from '../../build-info.js';
import { gateway } from '../../gateway-client.js';
import { isUpdateNoticeOpen } from '../../utils/notification-tray.js';
import {
  buildCommandPaletteItems,
  type CommandPaletteItem,
} from '../shared/command-palette-model.js';
import { renderLazyView } from '../shared/lazy-view-renderer.js';
import { heldDataIsSaved } from '../shared/resource-query-controller.js';

import { shellLazyPanels } from './lazy-panels.js';
import {
  copyVersionDiagnostics,
  dismissUpdateBanner,
  dismissWhatsNew,
  maybeOpenWhatsNew,
  recheckUpdateSource,
  resolveReleaseState,
  retryVersionReadErrors,
  updateFreshnessLabel,
} from './modals-controller.js';
import { handleCommandPaletteSelect } from './navigation-controller.js';
import type { AppShellHost } from './types.js';

export function renderUpdateBanner(host: AppShellHost) {
  const s = host.updateStatus;
  if (!s || !isUpdateNoticeOpen(s, host.updateDismissedSha)) return nothing;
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
  if (!host.whatsNewOpen || !COMMAND_CENTER_RELEASE_NOTES.items.length) return nothing;
  const state = shellLazyPanels.getState('whats-new');
  if (state.status === 'idle') void shellLazyPanels.load('whats-new');
  if (state.status === 'error') {
    return html`
      <div class="fa-modal-backdrop" @click=${() => dismissWhatsNew(host)}>
        <section class="fa-version-modal" @click=${(event: Event) => event.stopPropagation()}>
          <div class="fa-version-modal-head">
            <h2>What's new</h2>
            <button class="fa-modal-close" @click=${() => dismissWhatsNew(host)}>Close</button>
          </div>
          ${renderLazyView(shellLazyPanels, 'whats-new', () => html``)}
        </section>
      </div>
    `;
  }
  if (state.status !== 'loaded') return nothing;
  return html`
    <whats-new-modal
      .open=${host.whatsNewOpen}
      .notes=${COMMAND_CENTER_RELEASE_NOTES}
      @dismiss=${() => dismissWhatsNew(host)}
    ></whats-new-modal>
  `;
}

function renderVersionCard(title: string, rows: Array<[string, string]>) {
  return html`
    <section class="fa-version-card">
      <h3>${title}</h3>
      ${rows.map(
        ([label, value]) => html`
          <div class="fa-version-row">
            <span>${label}</span>
            <strong>${value}</strong>
          </div>
        `,
      )}
    </section>
  `;
}

function renderNodeVersionRow(node: NodeInfo, gatewayProtocolVersion: string) {
  const match = node.versionMatch;
  return html`
    <div class="fa-node-version-row">
      <div>
        <strong>${node.machine}</strong>
        <span>pid ${node.pid} · connected ${new Date(node.connectedAt).toLocaleTimeString()}</span>
      </div>
      <span
        class="fa-node-version-pill ${match ? 'ok' : 'warn'}"
        title=${node.compatibilityReason ??
        (match
          ? 'Declared peer versions are compatible.'
          : 'Peer version compatibility is unverified.')}
      >
        node ${node.protocolVersion ?? 'unknown'} / gateway ${gatewayProtocolVersion}
      </span>
    </div>
  `;
}

function renderVersionDetailsAlerts(host: AppShellHost) {
  return html`
    ${host.nodeQuery.state.status === 'stale' && host.nodeQuery.state.data
      ? html`<p>Saved nodes, ${sourceObservationAge(host.nodeQuery.state.observedAt)}.</p>`
      : nothing}
    ${heldDataIsSaved(host.updateQuery.state)
      ? html`<p>
          Saved gateway update,
          ${sourceObservationAge(host.updateQuery.state.sourceObservation?.observedAt)}. Updating
          waits for a current source check.
        </p>`
      : nothing}
    ${host.updateQuery.state.error
      ? html`<p role="alert">
          Could not check gateway updates: ${host.updateQuery.state.error.message}
        </p>`
      : nothing}
    ${host.nodeQuery.state.error
      ? html`<p role="alert">Could not read nodes: ${host.nodeQuery.state.error.message}</p>`
      : nothing}
    ${host.versionDetailsError
      ? html`<div class="fa-version-error">${host.versionDetailsError}</div>`
      : nothing}
  `;
}

export function renderVersionDetailsModal(host: AppShellHost) {
  if (!host.versionDetailsOpen) return nothing;
  const status = host.versionDetailsStatus;
  const nodes = host.versionDetailsNodes;
  const update = status?.update ?? host.updateStatus;
  const releaseState = resolveReleaseState(update);

  return html`
    <div class="fa-modal-backdrop" @click=${() => (host.versionDetailsOpen = false)}>
      <section class="fa-version-modal" @click=${(event: Event) => event.stopPropagation()}>
        <div class="fa-version-modal-head">
          <div>
            <div class="fa-version-kicker">Farmslot diagnostics</div>
            <h2>Version details</h2>
          </div>
          <button class="fa-modal-close" @click=${() => (host.versionDetailsOpen = false)}>
            Close
          </button>
        </div>
        <div class="fa-version-actions">
          <button
            @click=${() => void recheckUpdateSource(host)}
            ?disabled=${host.versionDetailsLoading || gateway.connectionState !== 'connected'}
          >
            ${host.versionDetailsLoading ? 'Checking upstream…' : 'Recheck upstream'}
          </button>
          ${host.updateQuery.state.error || host.nodeQuery.state.error
            ? html`<button
                @click=${() => void retryVersionReadErrors(host)}
                ?disabled=${gateway.connectionState !== 'connected'}
              >
                Retry failed read
              </button>`
            : nothing}
          <button
            @click=${() => void copyVersionDiagnostics(host)}
            ?disabled=${host.versionDetailsLoading}
          >
            ${host.versionDetailsCopied ? 'Copied' : 'Copy diagnostics JSON'}
          </button>
          <a href="#doctor" @click=${() => (host.versionDetailsOpen = false)}>Open Doctor</a>
          ${COMMAND_CENTER_RELEASE_NOTES.items.length
            ? html`<button
                @click=${() => {
                  host.versionDetailsOpen = false;
                  maybeOpenWhatsNew(host, true);
                }}
              >
                What's new
              </button>`
            : nothing}
        </div>
        ${renderVersionDetailsAlerts(host)}
        <div class="fa-version-grid">
          ${renderVersionCard('Command Center UI', [
            ['version', COMMAND_CENTER_APP_VERSION],
            ['channel', releaseState],
            ['gateway', gateway.gatewayUrl],
          ])}
          ${renderVersionCard('Gateway', [
            ['version', status?.version ?? '…'],
            ['branch', update?.branch ?? '…'],
            ['local sha', update?.localSha || 'unknown'],
            ['remote sha', update?.remoteSha ?? 'unknown'],
            ['freshness', update?.error ?? updateFreshnessLabel(update)],
          ])}
          ${renderVersionCard('Protocol', [
            ['gateway protocol', nodes?.gatewayProtocolVersion ?? '…'],
            ['connected nodes', String(nodes?.nodes.length ?? 0)],
          ])}
        </div>
        <section class="fa-version-node-section">
          <h3>Connected nodes</h3>
          ${nodes?.nodes.length
            ? nodes.nodes.map((node) => renderNodeVersionRow(node, nodes.gatewayProtocolVersion))
            : html`<div class="fa-version-empty">No connected nodes.</div>`}
        </section>
      </section>
    </div>
  `;
}

export function renderCommandPalette(host: AppShellHost) {
  if (!host.commandPaletteOpen) return nothing;
  return renderLazyView(shellLazyPanels, 'command-palette', () => {
    const items = buildCommandPaletteItems({
      route: host.route,
      featureFlags: host.featureFlags,
      runs: host.runs,
      slots: host.fleetSlots,
      decisionCount: host.decisionCount,
      connection: host.connection,
    });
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
