import { html, nothing, type TemplateResult } from 'lit';

import {
  describeBuild,
  type GatewayBuildFacts,
  nodeDriftDetail,
  type NodeInfo,
  nodesListGateway,
  sourceObservationAge,
} from '@farmslot/protocol';

import { COMMAND_CENTER_APP_VERSION } from '../../build-info.js';
import { gateway } from '../../gateway-client.js';
import { colors, fonts } from '../../styles/theme-tokens.js';
import { heldDataIsSaved } from '../shared/resource-query-controller.js';

import {
  copyVersionDiagnostics,
  maybeOpenWhatsNew,
  recheckUpdateSource,
  resolveReleaseState,
  retryVersionReadErrors,
  updateFreshnessLabel,
  whatsNewHasContent,
} from './modals-controller.js';
import type { AppShellHost } from './types.js';

const VERSION_DETAILS_CSS = `
      farm-app .fa-modal-backdrop {
        position: fixed;
        inset: 0;
        z-index: 90;
        display: flex;
        align-items: center;
        justify-content: center;
        background: rgba(0, 0, 0, 0.66);
        padding: 24px;
        box-sizing: border-box;
      }
      farm-app .fa-version-modal {
        width: min(900px, 100%);
        max-height: min(760px, 92vh);
        overflow: auto;
        border: 1px solid ${colors.bgCardHover};
        border-radius: 14px;
        background: ${colors.bgSurface};
        box-shadow: 0 24px 80px rgba(0, 0, 0, 0.5);
        padding: 18px;
      }
      farm-app .fa-version-modal-head,
      farm-app .fa-version-actions,
      farm-app .fa-node-version-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
      }
      farm-app .fa-version-modal h2,
      farm-app .fa-version-modal h3 {
        margin: 0;
      }
      farm-app .fa-version-kicker {
        color: ${colors.textMuted};
        font-size: 11px;
        font-weight: 800;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        margin-bottom: 4px;
      }
      farm-app .fa-modal-close,
      farm-app .fa-version-actions button,
      farm-app .fa-version-actions a {
        border: 1px solid ${colors.bgCardHover};
        border-radius: 8px;
        background: ${colors.bgCard};
        color: ${colors.textSecondary};
        font-family: ${fonts.mono};
        font-size: ${fonts.sizeSm};
        padding: 8px 10px;
        text-decoration: none;
        cursor: pointer;
      }
      farm-app .fa-version-actions button:hover,
      farm-app .fa-version-actions a:hover,
      farm-app .fa-modal-close:hover {
        color: ${colors.accent};
        border-color: ${colors.accent}88;
      }
      farm-app .fa-version-actions {
        justify-content: flex-start;
        margin: 16px 0;
        flex-wrap: wrap;
      }
      farm-app .fa-version-error {
        border: 1px solid ${colors.statusFail}66;
        border-radius: 8px;
        background: ${colors.statusFail}18;
        color: ${colors.statusFail};
        padding: 10px;
        margin-bottom: 14px;
      }
      farm-app .fa-version-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
        gap: 12px;
      }
      farm-app .fa-version-card,
      farm-app .fa-version-node-section {
        border: 1px solid ${colors.bgCardHover};
        border-radius: 10px;
        background: ${colors.bgCard};
        padding: 12px;
      }
      farm-app .fa-version-card h3,
      farm-app .fa-version-node-section h3 {
        font-size: ${fonts.sizeMd};
        margin-bottom: 10px;
      }
      farm-app .fa-version-row {
        display: grid;
        grid-template-columns: 92px minmax(0, 1fr);
        gap: 8px;
        padding: 5px 0;
        color: ${colors.textMuted};
        font-size: ${fonts.sizeSm};
      }
      farm-app .fa-version-row strong {
        color: ${colors.textSecondary};
        font-weight: 700;
        overflow-wrap: anywhere;
      }
      farm-app .fa-version-node-section {
        margin-top: 12px;
      }
      farm-app .fa-node-version-row {
        border-top: 1px solid ${colors.bgCardHover};
        padding: 10px 0;
      }
      farm-app .fa-node-version-row:first-of-type {
        border-top: 0;
      }
      farm-app .fa-node-version-row div {
        display: flex;
        flex-direction: column;
        gap: 3px;
      }
      farm-app .fa-node-version-row span,
      farm-app .fa-version-empty {
        color: ${colors.textMuted};
        font-size: ${fonts.sizeSm};
      }
      farm-app .fa-node-version-pill {
        border: 1px solid ${colors.bgCardHover};
        border-radius: 999px;
        padding: 5px 8px;
        white-space: nowrap;
      }
      farm-app .fa-node-version-pill.ok {
        color: ${colors.statusOk};
        border-color: ${colors.statusOk}66;
      }
      farm-app .fa-node-version-pill.warn {
        color: ${colors.statusWarn};
        border-color: ${colors.statusWarn}66;
      }
      farm-app .fa-node-version-pill.error {
        color: ${colors.statusFail};
        border-color: ${colors.statusFail}66;
      }
`;

function renderVersionDetailsStyles() {
  return html`<style>
    ${VERSION_DETAILS_CSS}
  </style>`;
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

/** Green only for a node on the gateway's build; amber for behind, ahead or unknown. */
function nodeVersionTone(node: NodeInfo): 'ok' | 'warn' | 'error' {
  if (node.freshness === 'incompatible' || node.versionMatch === false) return 'error';
  return node.freshness === 'current' ? 'ok' : 'warn';
}

function renderNodeVersionRow(node: NodeInfo, gatewayBuild: GatewayBuildFacts) {
  const build = describeBuild(node);
  return html`
    <div class="fa-node-version-row">
      <div>
        <strong>${node.machine}</strong>
        <span>pid ${node.pid} · connected ${new Date(node.connectedAt).toLocaleTimeString()}</span>
        <span>build ${build ?? 'unknown'}</span>
      </div>
      <span
        class="fa-node-version-pill ${nodeVersionTone(node)}"
        data-testid="version-node-freshness-pill"
        data-freshness=${node.freshness ?? 'unknown'}
        title=${node.versionMatch === false && node.compatibilityReason
          ? node.compatibilityReason
          : nodeDriftDetail(node.machine, node, gatewayBuild)}
      >
        ${node.freshness ?? 'unknown'} · node ${node.protocolVersion ?? 'unknown'} / gateway
        ${gatewayBuild.protocolVersion}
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

export function renderVersionDetailsModalContent(host: AppShellHost): TemplateResult {
  const status = host.versionDetailsStatus;
  const nodes = host.versionDetailsNodes;
  const update = status?.update ?? host.updateStatus;
  const releaseState = resolveReleaseState(update);

  return html`
    ${renderVersionDetailsStyles()}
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
          ${whatsNewHasContent()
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
            ? nodes.nodes.map((node) => renderNodeVersionRow(node, nodesListGateway(nodes)))
            : html`<div class="fa-version-empty">No connected nodes.</div>`}
        </section>
      </section>
    </div>
  `;
}
