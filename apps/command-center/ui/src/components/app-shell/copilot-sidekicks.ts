import { html, nothing, type TemplateResult } from 'lit';

import {
  copilotDisplayName,
  type CopilotRuntimeSession,
  Methods,
  type NativeSessionInfo,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { colors, fonts } from '../../styles/theme-tokens.js';
import { readCurrentUiDensity } from '../../utils/ui-density.js';
import { renderLazyView } from '../shared/lazy-view-renderer.js';

import { setCopilotOverlayOpen } from './copilot-controller.js';
import {
  type CopilotDrawerTarget,
  type CopilotSidekickRef,
  liveSidekicks,
  quickSidekickCreateParams,
  sidekickTargetKey,
} from './copilot-sidekick-model.js';
import { shellLazyPanels } from './lazy-panels.js';
import type { AppShellHost } from './types.js';

interface SidekickState {
  sidekicks: CopilotSidekickRef[];
  busy: boolean;
  error: string;
}

/** Drawer-local and in-memory on purpose: sidekicks are ephemeral and never pinned implicitly. */
const states = new WeakMap<AppShellHost, SidekickState>();

function stateFor(host: AppShellHost): SidekickState {
  let state = states.get(host);
  if (!state) {
    state = { sidekicks: [], busy: false, error: '' };
    states.set(host, state);
  }
  state.sidekicks = liveSidekicks(state.sidekicks, host.pinnedNativeSessionsByKey);
  // A sidekick that closed falls back to the primary; the host owns the selection so ⌘J and
  // alert suppression see the same conversation the drawer shows.
  if (
    host.copilotDrawerTarget !== 'primary' &&
    !state.sidekicks.some((s) => sidekickTargetKey(s) === host.copilotDrawerTarget)
  ) {
    host.copilotDrawerTarget = 'primary';
  }
  return state;
}

function primaryRuntime(host: AppShellHost): CopilotRuntimeSession | null {
  return host.copilotAlertStatusQuery?.state?.data?.session ?? host.pinnedCopilotSession ?? null;
}

export async function spawnQuickSidekick(host: AppShellHost): Promise<void> {
  const state = stateFor(host);
  const primary = primaryRuntime(host);
  if (state.busy) return;
  state.busy = true;
  state.error = '';
  host.requestUpdate();
  try {
    if (!primary) throw new Error('Start the primary Co-Pilot first so a sidekick can inherit it.');
    const liveNames = [...host.pinnedNativeSessionsByKey.values()]
      .filter((session) => session.state !== 'closed' && session.state !== 'failed')
      .flatMap((session) => (session.name ? [session.name] : []));
    const params = quickSidekickCreateParams(primary, [
      ...state.sidekicks.map((ref) => ref.name),
      ...liveNames,
    ]);
    const result = await gateway.request<{ session: NativeSessionInfo }>(
      Methods.NATIVE_SESSION_CREATE,
      params,
    );
    const ref: CopilotSidekickRef = {
      sessionId: result.session.id,
      executionNodeId: result.session.executionNodeId,
      name: params.name ?? 'Sidekick',
    };
    state.sidekicks = [...state.sidekicks, ref];
    host.copilotDrawerTarget = sidekickTargetKey(ref);
  } catch (error) {
    // Shown inline in the drawer; the primary Co-Pilot stays selected and untouched.
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.busy = false;
    host.requestUpdate();
  }
}

/** Co-Pilot quick asks only apply while the primary Co-Pilot is the visible target. */
export function copilotDrawerShowsPrimary(host: AppShellHost): boolean {
  stateFor(host);
  return host.copilotDrawerTarget === 'primary';
}

export function selectCopilotDrawerTarget(host: AppShellHost, target: CopilotDrawerTarget): void {
  stateFor(host);
  host.copilotDrawerTarget = target;
  host.requestUpdate();
}

export const COPILOT_SIDEKICK_CSS = `
      farm-app .fa-copilot-switcher {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
        padding: 6px 12px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        flex: none;
        font-family: ${fonts.mono};
        font-size: 11px;
      }
      farm-app .fa-copilot-switcher-tab {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 3px 9px;
        border-radius: 999px;
        border: 1px solid ${colors.bgCardHover};
        background: transparent;
        color: ${colors.textSecondary};
        font: inherit;
        cursor: pointer;
        text-decoration: none;
      }
      farm-app .fa-copilot-switcher a.fa-copilot-overlay-btn {
        text-decoration: none;
      }
      farm-app .fa-copilot-switcher-tab:hover {
        color: ${colors.textPrimary};
        background: ${colors.bgCardHover};
      }
      farm-app .fa-copilot-switcher-tab:focus-visible {
        outline: 1.5px solid ${colors.accent};
        outline-offset: -1px;
      }
      farm-app .fa-copilot-switcher-tab[aria-pressed='true'] {
        color: ${colors.textPrimary};
        background: ${colors.bgCard};
        border-color: ${colors.textSecondary};
      }
      farm-app .fa-copilot-switcher-tab--primary {
        border-color: ${colors.accent}88;
        color: ${colors.textPrimary};
        font-weight: 700;
      }
      farm-app .fa-copilot-switcher-tab--primary[aria-pressed='true'] {
        border-color: ${colors.accent};
        background: ${colors.accent}24;
      }
      farm-app .fa-copilot-lead-badge {
        font-size: 9px;
        letter-spacing: 0.05em;
        color: ${colors.accent};
      }
      farm-app .fa-copilot-switcher-spacer {
        flex: 1;
      }
      farm-app .fa-copilot-target {
        display: flex;
        flex-direction: column;
        flex: 1 1 0;
        min-height: 0;
      }
      farm-app .fa-copilot-target[hidden] {
        display: none;
      }
`;

export function renderCopilotDrawerSwitcher(host: AppShellHost): TemplateResult {
  const state = stateFor(host);
  const primaryName = copilotDisplayName(primaryRuntime(host));
  const showQuickSidekick = readCurrentUiDensity().controls.quickSidekick;
  return html`<div class="fa-copilot-switcher" data-testid="copilot-drawer-switcher">
      <button
        type="button"
        class="fa-copilot-switcher-tab fa-copilot-switcher-tab--primary"
        data-testid="copilot-drawer-primary"
        aria-pressed=${host.copilotDrawerTarget === 'primary' ? 'true' : 'false'}
        title=${`${primaryName}: the primary Co-Pilot with persistent memory`}
        @click=${() => selectCopilotDrawerTarget(host, 'primary')}
      >
        <span aria-hidden="true">✦</span>${primaryName}
        <span class="fa-copilot-lead-badge">PRIMARY</span>
      </button>
      ${state.sidekicks.map(
        (ref) =>
          html`<button
            type="button"
            class="fa-copilot-switcher-tab"
            data-testid="copilot-drawer-sidekick"
            aria-pressed=${host.copilotDrawerTarget === sidekickTargetKey(ref) ? 'true' : 'false'}
            title=${`${ref.name}: ephemeral chat on ${ref.executionNodeId}`}
            @click=${() => selectCopilotDrawerTarget(host, sidekickTargetKey(ref))}
          >
            ${ref.name}
          </button>`,
      )}
      <span class="fa-copilot-switcher-spacer"></span>
      ${showQuickSidekick
        ? html`<button
            type="button"
            class="fa-copilot-overlay-btn"
            data-testid="copilot-quick-sidekick"
            title="Spawn an ephemeral chat with the primary Co-Pilot's runner and model"
            ?disabled=${state.busy}
            @click=${() => void spawnQuickSidekick(host)}
          >
            ${state.busy ? 'Starting…' : '+ Quick sidekick'}
          </button>`
        : nothing}
      <a
        class="fa-copilot-overlay-btn"
        data-testid="copilot-customize-new-session"
        href="#sessions?view=new&transport=native"
        title="Open the New Session launcher to pick runner, model, and workspace"
        @click=${() => setCopilotOverlayOpen(host, false)}
        >Customize / New session</a
      >
    </div>
    ${state.error
      ? html`<div
          class="fa-copilot-overlay-error"
          role="alert"
          data-testid="copilot-sidekick-error"
        >
          <span>${state.error}</span>
        </div>`
      : nothing}`;
}

/**
 * The primary Co-Pilot chat stays mounted (hidden) while a sidekick is shown, so switching back
 * keeps its scroll position and never interrupts an in-flight turn.
 */
export function renderCopilotDrawerTarget(
  host: AppShellHost,
  primary: () => TemplateResult,
): TemplateResult {
  const state = stateFor(host);
  const ref = state.sidekicks.find((s) => sidekickTargetKey(s) === host.copilotDrawerTarget);
  return html`<div class="fa-copilot-target" ?hidden=${Boolean(ref)}>${primary()}</div>
    ${ref
      ? html`<div class="fa-copilot-target">
          ${renderLazyView(
            shellLazyPanels,
            'native',
            () =>
              html`<native-session-view
                fixedTarget
                compact
                navigationRoute="copilot"
                data-testid="copilot-sidekick-view"
                .initialSessionId=${ref.sessionId}
                .initialExecutionNodeId=${ref.executionNodeId}
              ></native-session-view>`,
          )}
        </div>`
      : nothing}`;
}
