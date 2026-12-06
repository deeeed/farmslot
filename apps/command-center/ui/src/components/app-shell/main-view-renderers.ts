import { html, type TemplateResult } from 'lit';

import { hashParams } from '../../utils/url-state.js';
import { contentClassForRoute, SHELL_NAV_ITEMS, type ShellRoute } from '../app-shell-nav-model.js';

import { renderOnboardingScreen } from './auth-renderers.js';
import { loadShellDevHarness, navigateShellRoute } from './navigation-controller.js';
import { ALPHA_COPY, type AppShellHost } from './types.js';

function renderTerminalRoute(host: AppShellHost): TemplateResult {
  if (host.terminalLaunchParam) {
    return html`<terminal-launch-view
      .selection=${host.terminalLaunchParam}
    ></terminal-launch-view>`;
  }
  return html`<terminal-split-view
    .initialSlot=${host.terminalRunParam || hashParams().has('worker') ? '' : host.slotParam}
    .initialRun=${host.terminalRunParam}
  ></terminal-split-view>`;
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
  copilot: (host) => html`<chat-panel open .globalFilters=${host.globalFilters}></chat-panel>`,
  native: (host) =>
    html`<native-session-view
      .initialSessionId=${host.nativeSessionParam}
      .initialExecutionNodeId=${host.nativeNodeParam}
    ></native-session-view>`,
  fleet: () => html`<fleet-canvas></fleet-canvas>`,
  terminal: renderTerminalRoute,
  devices: () => html`<device-grid></device-grid>`,
  dispatch: () => html`<dispatch-wizard></dispatch-wizard>`,
  plan: () => html`<execution-plan-panel .initialTab=${'queue'}></execution-plan-panel>`,
  roadmap: () => html`<execution-plan-panel .initialTab=${'ideas'}></execution-plan-panel>`,
  backlog: () => html`<execution-plan-panel .initialTab=${'queue'}></execution-plan-panel>`,
  'work-graphs': () => html`<execution-plan-panel .initialTab=${'graph'}></execution-plan-panel>`,
  prs: () => html`<pr-board></pr-board>`,
  decisions: (host) =>
    html`<decision-inbox .selectedDecisionId=${host.decisionGateParam}></decision-inbox>`,
  runs: () => html`<run-list></run-list>`,
  drops: () => html`<clipboard-panel></clipboard-panel>`,
  run: (host) => html`<run-detail .runId=${host.runParam}></run-detail>`,
  family: (host) =>
    html`<family-observability
      .familyId=${host.familyParam}
      .initialRunId=${host.familyRunParam}
    ></family-observability>`,
  'run-compare': (host) =>
    html`<run-compare .runIdA=${host.compareIdA} .runIdB=${host.compareIdB}></run-compare>`,
  evals: () => html`<eval-cockpit></eval-cockpit>`,
  finetune: () => html`<finetune-page></finetune-page>`,
  intelligence: () => html`<intelligence-incidents-panel></intelligence-incidents-panel>`,
  analytics: () => html`<analytics-panel></analytics-panel>`,
  config: (host) => html`<config-panel .initialPath=${host.configParam}></config-panel>`,
  doctor: () => html`<gateway-doctor></gateway-doctor>`,
  slot: (host) =>
    html`<slot-view
      .slotId=${host.slotParam}
      @slot-back=${() => navigateShellRoute('fleet')}
    ></slot-view>`,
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
