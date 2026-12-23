import { html, type TemplateResult } from 'lit';

import type { ShellRoute } from '../app-shell-nav-model.js';

/** One 16x16 outline per sidebar route, drawn with a 1.5px stroke in the link's own color. */
const NAV_ICON_PATHS = {
  // House
  home: 'M2 7.5 8 2.25 14 7.5M3.75 6.25v7.5h8.5v-7.5M6.5 13.75V9.5h3v4.25',
  // Two servers with their status lights
  fleet: 'M2.75 2.5h10.5v4.25H2.75zM2.75 9.25h10.5v4.25H2.75zM5.25 4.6h.01M5.25 11.4h.01',
  // Bell
  decisions: 'M4 11V7a4 4 0 0 1 8 0v4l1.25 1.5H2.75zM6.75 14.5h2.5',
  // Terminal prompt
  terminal: 'M1.75 2.75h12.5v10.5H1.75zM4.5 6l2 2-2 2M8.5 10h3',
  // Checklist
  plan: 'M2 4.25l1.25 1.25L5.5 3M2 11.25l1.25 1.25L5.5 10M8 4.5h6M8 11.5h6',
  // Activity pulse
  runs: 'M1.5 8h3l2-5 3 10 2-5h3',
  // Pull request: two commits and the branch that joins them
  prs: 'M5.75 3.75a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0zM5.75 12.25a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0zM13.75 12.25a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0zM4 5.5v5M12 10.5V6a2 2 0 0 0-2-2H7.75M9.5 2 7.5 4l2 2',
  // Tray that takes a file
  drops: 'M1.75 9.25h3.5l1 2h3.5l1-2h3.5v4H1.75zM8 1.75v5.5M5.75 5 8 7.25 10.25 5',
  onboarding: 'M8 1.75v5.5M4.75 4a5.25 5.25 0 1 0 6.5 0',
  copilot: 'M8 1.75l1.6 4.65L14.25 8 9.6 9.6 8 14.25 6.4 9.6 1.75 8 6.4 6.4z',
  dispatch: 'M14 2 7 9M14 2 9.75 14 7 9 2 6.25z',
  config:
    'M11.5 4.5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0zM8 11.5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0zM2 4.5h6M11.5 4.5H14M2 11.5h2.5M8 11.5h6',
  devices: 'M4.5 1.75h7v12.5h-7zM7.25 12h1.5',
  intelligence: 'M6 11.25c0-1.5-2-2.25-2-4.75a4 4 0 0 1 8 0c0 2.5-2 3.25-2 4.75zM6.5 14h3',
  analytics: 'M2 13.75h12M4.5 11V8M8 11V3M11.5 11V6',
  evals: 'M6 2h4M7 2v4l-4 7.75h10L9 6V2M5.25 10h5.5',
  finetune: 'M2.5 11.75a5.5 5.5 0 1 1 11 0M8 11.75 10.5 8',
  doctor: 'M6 2.5h4V6h3.5v4H10v3.5H6V10H2.5V6H6z',
  dev: 'M5.5 4 1.75 8l3.75 4M10.5 4l3.75 4-3.75 4',
} as const satisfies Partial<Record<ShellRoute, string>>;

function hasIcon(route: ShellRoute): route is keyof typeof NAV_ICON_PATHS {
  return route in NAV_ICON_PATHS;
}

/** A sidebar route's icon. The label beside it, or on its link, names it. */
export function renderNavIcon(route: ShellRoute): TemplateResult {
  return html`<span class="fa-nav-icon" aria-hidden="true"
    ><svg width="16" height="16" viewBox="0 0 16 16">
      <path d=${hasIcon(route) ? NAV_ICON_PATHS[route] : ''}></path></svg
  ></span>`;
}
