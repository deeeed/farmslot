import type { FeatureFlagsMap } from '@farmslot/protocol';

import { isShellRouteEnabled, SHELL_NAV_ITEMS, type ShellRoute } from '../app-shell-nav-model.js';

import type {
  CommandPaletteBadgeTone,
  CommandPaletteBuildInput,
  CommandPaletteItem,
} from './command-palette-model.js';

const NAV_KEYWORDS: Partial<Record<ShellRoute, readonly string[]>> = {
  copilot: ['copilot', 'co-pilot', 'chat', 'agent', 'assistant'],
  fleet: ['fleet', 'slots', 'overview', 'machines', 'map'],
  terminal: ['sessions', 'terminals', 'tmux', 'native', 'chat'],
  devices: ['devices', 'simulators', 'emulators', 'phones'],
  dispatch: ['dispatch', 'launch', 'new run', 'start'],
  plan: [
    'plan',
    'graph',
    'graphs',
    'work graphs',
    'canvas',
    'dag',
    'swimlanes',
    'queue',
    'backlog',
    'tasks',
    'tickets',
    'roadmap',
    'ideas',
    'milestones',
    'afk',
    'execution',
    'autonomous',
  ],
  prs: ['prs', 'pull requests', 'github', 'reviews'],
  decisions: ['decisions', 'review', 'inbox', 'gates', 'approve'],
  runs: ['runs', 'jobs', 'pipelines', 'history'],
  drops: ['drops', 'drop', 'clipboard', 'clip', 'artifacts', 'boards', 'notes', 'paste', 'share'],
  intelligence: ['intelligence', 'audit', 'incidents'],
  analytics: ['analytics', 'metrics', 'spend', 'telemetry'],
  evals: ['evals', 'benchmarks', 'scores'],
  finetune: ['finetune', 'training', 'models'],
  config: ['config', 'settings', 'preferences', 'policies', 'interface', 'toolbar', 'density'],
  doctor: ['doctor', 'diagnostics', 'health'],
  onboarding: ['setup', 'onboarding', 'connect'],
};

const NAV_SUBTITLES: Partial<Record<ShellRoute, string>> = {
  copilot: 'Chat with the farm Co-Pilot agent',
  fleet: 'Live fleet slots and machine status',
  terminal: 'Farmslot Chat and terminal agent sessions',
  devices: 'Connected phones and simulators',
  dispatch: 'Launch a new run onto a slot',
  plan: 'Visual multi-graph canvas, execution queue, and ideas',
  prs: 'Open pull requests across projects',
  decisions: 'Review inbox and pending approval gates',
  runs: 'Active and completed run pipelines',
  drops: 'Shared drops, live HTML boards, links, and snippets',
  intelligence: 'Incidents and quality audit feed',
  analytics: 'Fleet throughput and token analytics',
  evals: 'Evaluation cockpit and scorecards',
  finetune: 'Model fine-tuning workflows',
  config: 'Machines, projects, gateway policies, interface, and doctor',
  doctor: 'Gateway health and diagnostics',
  onboarding: 'Connect and configure gateway',
};

/** The sidebar's entries, and the run list, which lives inside Sessions and has no entry there. */
const PALETTE_NAV_ITEMS: typeof SHELL_NAV_ITEMS = SHELL_NAV_ITEMS.flatMap((nav) =>
  nav.route === 'terminal'
    ? [nav, { ...nav, route: 'runs', label: 'Runs', icon: '@', shortcut: undefined }]
    : [nav],
);

/** The palette's Navigation category: every page this viewer can open. */
export function buildNavigationItems(
  input: CommandPaletteBuildInput,
  flags: FeatureFlagsMap,
): CommandPaletteItem[] {
  const items: CommandPaletteItem[] = [];
  for (const nav of PALETTE_NAV_ITEMS) {
    if (nav.route === 'onboarding' && input.connection === 'connected') continue;
    if (!isShellRouteEnabled(nav.route, flags)) continue;

    let badge: string | undefined;
    let badgeTone: CommandPaletteBadgeTone | undefined;
    if (nav.route === 'decisions' && (input.decisionCount ?? 0) > 0) {
      badge = `${input.decisionCount} pending`;
      badgeTone = 'warn';
    } else if (nav.route === input.route) {
      badge = 'Current';
      badgeTone = 'accent';
    } else if (nav.maturity === 'alpha') {
      badge = 'Alpha';
      badgeTone = 'muted';
    }

    const displayTitle = nav.route === 'decisions' ? 'Review / Decisions' : nav.label;

    items.push({
      id: `nav:${nav.route}`,
      category: 'Navigation',
      title: displayTitle,
      subtitle: NAV_SUBTITLES[nav.route] ?? `Open ${nav.label}`,
      icon: nav.icon,
      badge,
      badgeTone,
      shortcut: nav.shortcut,
      keywords: [nav.route, nav.label.toLowerCase(), ...(NAV_KEYWORDS[nav.route] ?? [])],
      href: nav.route === 'runs' ? '#sessions?kind=run' : `#${nav.route}`,
    });
  }
  return items;
}
