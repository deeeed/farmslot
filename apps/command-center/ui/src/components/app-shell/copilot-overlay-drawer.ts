import { html, nothing, type TemplateResult } from 'lit';

import { copilotDisplayName, type CopilotStartResult, Methods } from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { colors, fonts } from '../../styles/theme-tokens.js';
import { currentLocationSnapshot } from '../../utils/app-shell-routing.js';
import { getQuickAskConfig } from '../../utils/quick-asks.js';
import type { ChatPanel } from '../chat/chat-panel.js';
import { canRotateCopilotSession } from '../chat/chat-panel-actions.js';
import {
  buildCommandCenterOverlayContext,
  type CommandCenterOverlayContext,
} from '../chat/copilot-overlay-context.js';
import { renderLazyView } from '../shared/lazy-view-renderer.js';

import {
  copyCopilotOverlayLink,
  openFullCopilot,
  openQuickAsksSettings,
  sendCopilotOverlayQuickAsk,
  setCopilotOverlayOpen,
} from './copilot-controller.js';
import {
  COPILOT_SIDEKICK_CSS,
  copilotDrawerShowsPrimary,
  renderCopilotDrawerSwitcher,
  renderCopilotDrawerTarget,
} from './copilot-sidekicks.js';
import { shellLazyPanels } from './lazy-panels.js';
import type { AppShellHost } from './types.js';

const rotatingOverlayHosts = new WeakSet<AppShellHost>();
const overlayRotateErrors = new WeakMap<AppShellHost, string>();

async function rotateCopilotOverlaySession(host: AppShellHost): Promise<void> {
  if (rotatingOverlayHosts.has(host)) return;
  rotatingOverlayHosts.add(host);
  overlayRotateErrors.delete(host);
  host.requestUpdate?.();
  try {
    let panel = host.querySelector<ChatPanel>('.fa-copilot-overlay-drawer chat-panel');
    if (!panel && shellLazyPanels.getState('copilot').status !== 'loaded') {
      const loaded = await shellLazyPanels.load('copilot');
      if (loaded) {
        await host.updateComplete;
        panel = host.querySelector<ChatPanel>('.fa-copilot-overlay-drawer chat-panel');
      }
    }
    if (panel && typeof panel.rotateSession === 'function') {
      await panel.rotateSession();
      return;
    }
    await gateway.request<CopilotStartResult>(Methods.COPILOT_START, {
      mode: 'rotate',
      reason: 'operator-requested',
    });
  } catch (error) {
    // Surface fallback rotation failures visibly in the overlay drawer.
    overlayRotateErrors.set(host, error instanceof Error ? error.message : String(error));
  } finally {
    rotatingOverlayHosts.delete(host);
    host.requestUpdate?.();
  }
}

const COPILOT_OVERLAY_DRAWER_CSS = `
      farm-app .fa-copilot-overlay-backdrop {
        position: fixed;
        inset: 0;
        z-index: 45;
        background: transparent;
        pointer-events: none;
        display: flex;
        justify-content: flex-end;
        align-items: stretch;
      }
      farm-app .fa-copilot-overlay-drawer {
        width: min(520px, calc(100vw - 24px));
        height: calc(100vh - 24px);
        height: calc(100dvh - 24px);
        margin: 12px;
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        pointer-events: auto;
        background: rgba(13, 16, 24, 0.82);
        backdrop-filter: blur(18px);
        -webkit-backdrop-filter: blur(18px);
        border: 1px solid rgba(148, 163, 184, 0.22);
        border-radius: 16px;
        box-shadow:
          0 24px 64px rgba(0, 0, 0, 0.5),
          0 0 0 1px ${colors.accent}24;
        overflow: hidden;
      }
      farm-app .fa-copilot-overlay-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 10px 12px;
        background: rgba(18, 22, 34, 0.56);
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        flex: none;
      }
      farm-app .fa-copilot-overlay-title-group {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
        flex: 1;
      }
      farm-app .fa-copilot-overlay-title {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        font-size: ${fonts.sizeMd};
        font-weight: 800;
        color: ${colors.textPrimary};
        white-space: nowrap;
      }
      farm-app .fa-copilot-overlay-title-glyph {
        color: ${colors.accent};
      }
      farm-app .fa-copilot-overlay-context {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        min-width: 0;
        max-width: 200px;
        padding: 3px 8px;
        border-radius: 999px;
        border: 1px solid ${colors.accent}66;
        background: ${colors.accent}1a;
        color: ${colors.textPrimary};
        font-family: ${fonts.mono};
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
      }
      farm-app .fa-copilot-overlay-context.detached {
        border-color: ${colors.bgCardHover};
        background: ${colors.bgCard};
        color: ${colors.textSecondary};
      }
      farm-app .fa-copilot-overlay-context-text {
        overflow: hidden;
        text-overflow: ellipsis;
      }
      farm-app .fa-copilot-overlay-actions {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex: none;
      }
      farm-app .fa-copilot-overlay-btn {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 4px 8px;
        border-radius: 6px;
        border: 1px solid ${colors.bgCardHover};
        background: ${colors.bgCard};
        color: ${colors.textPrimary};
        font-family: ${fonts.mono};
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
      }
      farm-app .fa-copilot-overlay-btn:hover:not(:disabled) {
        border-color: ${colors.accent};
        background: ${colors.bgCardHover};
      }
      farm-app .fa-copilot-overlay-btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      farm-app .fa-copilot-overlay-btn.copied {
        border-color: ${colors.statusOk}88;
        color: ${colors.statusOk};
      }
      farm-app .fa-copilot-overlay-close {
        width: 26px;
        height: 26px;
        padding: 0;
        justify-content: center;
        font-size: 16px;
        line-height: 1;
      }
      farm-app .fa-copilot-overlay-quick-asks {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
        padding: 7px 12px;
        background: rgba(13, 16, 24, 0.34);
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        flex: none;
      }
      farm-app .fa-copilot-overlay-chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 4px 9px;
        border-radius: 999px;
        border: 1px solid ${colors.accent}55;
        background: ${colors.accent}14;
        color: ${colors.textPrimary};
        font-family: ${fonts.mono};
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
      }
      farm-app .fa-copilot-overlay-chip:hover {
        border-color: ${colors.accent};
        background: ${colors.accent}28;
      }
      farm-app .fa-copilot-overlay-chip--config {
        margin-left: auto;
        padding: 4px 7px;
        border-color: rgba(255, 255, 255, 0.16);
        background: rgba(255, 255, 255, 0.05);
        color: ${colors.textSecondary};
      }
      farm-app .fa-copilot-overlay-chip--config:hover {
        border-color: ${colors.accent}99;
        color: ${colors.textPrimary};
      }
      farm-app .fa-copilot-overlay-error {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 12px;
        background: rgba(255, 68, 68, 0.14);
        border-bottom: 1px solid rgba(255, 68, 68, 0.35);
        color: #fca5a5;
        font-family: ${fonts.mono};
        font-size: 11px;
        flex: none;
      }
      farm-app .fa-copilot-overlay-body {
        display: flex;
        flex-direction: column;
        flex: 1 1 0;
        min-height: 0;
        overflow: hidden;
        background: transparent;
      }
      /* Phone widths: the name and screen context keep their own row above the actions. */
      @media (max-width: 560px) {
        farm-app .fa-copilot-overlay-header {
          flex-wrap: wrap;
        }
        farm-app .fa-copilot-overlay-title-group {
          flex: 1 0 100%;
        }
      }
`;

function renderCopilotOverlayDrawerStyles() {
  return html`<style>
    ${COPILOT_OVERLAY_DRAWER_CSS}${COPILOT_SIDEKICK_CSS}
  </style>`;
}

function renderCopilotOverlayHeader(
  host: AppShellHost,
  overlayContext: CommandCenterOverlayContext,
) {
  const copilotRuntime =
    host.copilotAlertStatusQuery?.state?.data?.session ?? host.pinnedCopilotSession ?? undefined;
  const rotateEnabled = canRotateCopilotSession(
    copilotRuntime,
    false,
    rotatingOverlayHosts.has(host),
  );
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
          ${copilotDisplayName(copilotRuntime)}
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
          class="fa-copilot-overlay-btn"
          data-testid="copilot-new-session"
          ?disabled=${!rotateEnabled}
          title=${`Rotate ${copilotDisplayName(copilotRuntime)} into a fresh session (memory carries over)`}
          @click=${() => rotateCopilotOverlaySession(host)}
        >
          Rotate
        </button>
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
          title="Close the overlay and open Co-Pilot in the main workspace"
          @click=${() => openFullCopilot(host)}
        >
          Open full view ↗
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

let fallbackQuickAskConfig: ReturnType<typeof getQuickAskConfig> | null = null;

export function renderCopilotOverlayDrawer(host: AppShellHost): TemplateResult {
  const loc = currentLocationSnapshot();
  const quickAskConfig = host.quickAskConfig ?? (fallbackQuickAskConfig ??= getQuickAskConfig());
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
    quickAskConfig,
  });

  return html`
    ${renderCopilotOverlayDrawerStyles()}
    <div class="fa-copilot-overlay-backdrop" data-testid="cc-copilot-overlay-backdrop">
      <aside
        class="fa-copilot-overlay-drawer"
        data-testid="cc-copilot-overlay-drawer"
        role="dialog"
        aria-modal="false"
        aria-label=${`${copilotDisplayName(host.pinnedCopilotSession)} Overlay`}
      >
        ${renderCopilotOverlayHeader(host, overlayContext)}
        ${overlayRotateErrors.get(host)
          ? html`<div
              class="fa-copilot-overlay-error"
              role="alert"
              data-testid="copilot-overlay-error"
            >
              <span>${overlayRotateErrors.get(host)}</span>
              <button
                type="button"
                class="fa-copilot-overlay-btn fa-copilot-overlay-close"
                aria-label="Dismiss error"
                @click=${() => {
                  overlayRotateErrors.delete(host);
                  host.requestUpdate?.();
                }}
              >
                ×
              </button>
            </div>`
          : nothing}
        ${renderCopilotDrawerSwitcher(host)}
        ${copilotDrawerShowsPrimary(host)
          ? renderCopilotOverlayQuickAsks(host, overlayContext)
          : nothing}
        <div class="fa-copilot-overlay-body">
          ${renderCopilotDrawerTarget(host, () =>
            renderLazyView(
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
            ),
          )}
        </div>
      </aside>
    </div>
  `;
}
