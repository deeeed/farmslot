import { html, type TemplateResult } from 'lit';

import { hashParams } from '../../utils/url-state.js';
import { contentClassForRoute, SHELL_NAV_ITEMS, type ShellRoute } from '../app-shell-nav-model.js';
import { renderLazyView } from '../shared/lazy-view-renderer.js';

import { renderOnboardingScreen } from './auth-renderers.js';
import { shellLazyPanels } from './lazy-panels.js';
import { loadShellDevHarness, navigateShellRoute } from './navigation-controller.js';
import { ALPHA_COPY, type AppShellHost } from './types.js';

function renderTerminalRoute(host: AppShellHost): TemplateResult {
  if (host.terminalLaunchParam) {
    return renderLazyView(
      shellLazyPanels,
      'terminal-launch',
      () =>
        html`<terminal-launch-view .selection=${host.terminalLaunchParam}></terminal-launch-view>`,
    );
  }
  return renderLazyView(
    shellLazyPanels,
    'terminal-split',
    () =>
      html`<terminal-split-view
        .initialSlot=${host.terminalRunParam || hashParams().has('worker') ? '' : host.slotParam}
        .initialRun=${host.terminalRunParam}
      ></terminal-split-view>`,
  );
}

function renderDevRoute(host: AppShellHost): TemplateResult {
  if (!host.devHarnessLoaded) {
    void loadShellDevHarness(host);
    return html`<hydrating-placeholder label="Loading dev harness"></hydrating-placeholder>`;
  }
  return html`<dev-harness></dev-harness>`;
}

const ROUTE_CONTENT_RENDERERS: Record<ShellRoute, (host: AppShellHost) => TemplateResult> = {
  onboarding: (host) => renderOnboardingScreen(host, true),
  copilot: (host) =>
    renderLazyView(
      shellLazyPanels,
      'copilot',
      () => html`<chat-panel open .globalFilters=${host.globalFilters}></chat-panel>`,
    ),
  native: (host) =>
    renderLazyView(
      shellLazyPanels,
      'native',
      () =>
        html`<native-session-view
          .initialSessionId=${host.nativeSessionParam}
          .initialExecutionNodeId=${host.nativeNodeParam}
        ></native-session-view>`,
    ),
  fleet: () => html`<fleet-canvas></fleet-canvas>`,
  terminal: renderTerminalRoute,
  devices: () =>
    renderLazyView(shellLazyPanels, 'devices', () => html`<device-grid></device-grid>`),
  dispatch: () =>
    renderLazyView(shellLazyPanels, 'dispatch', () => html`<dispatch-wizard></dispatch-wizard>`),
  plan: () =>
    renderLazyView(
      shellLazyPanels,
      'plan',
      () => html`<execution-plan-panel .initialTab=${'queue'}></execution-plan-panel>`,
    ),
  roadmap: () =>
    renderLazyView(
      shellLazyPanels,
      'plan',
      () => html`<execution-plan-panel .initialTab=${'ideas'}></execution-plan-panel>`,
    ),
  backlog: () =>
    renderLazyView(
      shellLazyPanels,
      'plan',
      () => html`<execution-plan-panel .initialTab=${'queue'}></execution-plan-panel>`,
    ),
  'work-graphs': () =>
    renderLazyView(
      shellLazyPanels,
      'plan',
      () => html`<execution-plan-panel .initialTab=${'graph'}></execution-plan-panel>`,
    ),
  prs: () => renderLazyView(shellLazyPanels, 'prs', () => html`<pr-board></pr-board>`),
  decisions: (host) =>
    renderLazyView(
      shellLazyPanels,
      'decisions',
      () => html`<decision-inbox .selectedDecisionId=${host.decisionGateParam}></decision-inbox>`,
    ),
  runs: () => renderLazyView(shellLazyPanels, 'runs', () => html`<run-list></run-list>`),
  drops: () =>
    renderLazyView(shellLazyPanels, 'drops', () => html`<clipboard-panel></clipboard-panel>`),
  run: (host) =>
    renderLazyView(
      shellLazyPanels,
      'run',
      () => html`<run-detail .runId=${host.runParam}></run-detail>`,
    ),
  family: (host) =>
    renderLazyView(
      shellLazyPanels,
      'family',
      () =>
        html`<family-observability
          .familyId=${host.familyParam}
          .initialRunId=${host.familyRunParam}
        ></family-observability>`,
    ),
  'run-compare': (host) =>
    renderLazyView(
      shellLazyPanels,
      'run-compare',
      () => html`<run-compare .runIdA=${host.compareIdA} .runIdB=${host.compareIdB}></run-compare>`,
    ),
  evals: () => renderLazyView(shellLazyPanels, 'evals', () => html`<eval-cockpit></eval-cockpit>`),
  finetune: () =>
    renderLazyView(shellLazyPanels, 'finetune', () => html`<finetune-page></finetune-page>`),
  intelligence: () =>
    renderLazyView(
      shellLazyPanels,
      'intelligence',
      () => html`<intelligence-incidents-panel></intelligence-incidents-panel>`,
    ),
  analytics: () =>
    renderLazyView(shellLazyPanels, 'analytics', () => html`<analytics-panel></analytics-panel>`),
  config: (host) =>
    renderLazyView(
      shellLazyPanels,
      'config',
      () => html`<config-panel .initialPath=${host.configParam}></config-panel>`,
    ),
  doctor: () =>
    renderLazyView(shellLazyPanels, 'doctor', () => html`<gateway-doctor></gateway-doctor>`),
  slot: (host) =>
    renderLazyView(
      shellLazyPanels,
      'slot',
      () =>
        html`<slot-view
          .slotId=${host.slotParam}
          @slot-back=${() => navigateShellRoute('fleet')}
        ></slot-view>`,
    ),
  dev: renderDevRoute,
};

export function renderRouteContent(host: AppShellHost): TemplateResult {
  return ROUTE_CONTENT_RENDERERS[host.route](host);
}

export function renderMainContent(host: AppShellHost, content: TemplateResult): TemplateResult {
  const item = SHELL_NAV_ITEMS.find((navItem) => navItem.route === host.route);
  if (item?.maturity !== 'alpha') {
    return html`<div class=${contentClassForRoute(host.route)}>${content}</div>`;
  }
  return html`
    <div class="fa-content fa-content--stacked">
      <div class="fa-route-alpha-banner" title=${ALPHA_COPY}>
        <span>ALPHA</span>
        <strong>${item.label}</strong>
        <em>${ALPHA_COPY}</em>
      </div>
      <div class="fa-screen-body">${content}</div>
    </div>
  `;
}
