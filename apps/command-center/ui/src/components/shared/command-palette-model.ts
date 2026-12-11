import {
  defaultFeatureFlags,
  type FeatureFlagsMap,
  isTerminalRunStatus,
  type RunListRow,
  type SlotStatus,
  taskTitleText,
} from '@farmslot/protocol';

import {
  isShellRouteEnabled,
  SHELL_NAV_ITEMS,
  type ShellRoute,
  sidebarRunRoute,
  sidebarRunSummary,
} from '../app-shell-nav-model.js';

export type CommandPaletteCategory = 'Quick Actions' | 'Navigation' | 'Active Runs' | 'Slots';

export type CommandPaletteBadgeTone = 'ok' | 'warn' | 'fail' | 'accent' | 'muted';

export interface CommandPaletteItem {
  id: string;
  category: CommandPaletteCategory;
  title: string;
  subtitle?: string;
  icon: string;
  badge?: string;
  badgeTone?: CommandPaletteBadgeTone;
  shortcut?: string;
  keywords: readonly string[];
  href: string;
  actionId?:
    | 'open-copilot'
    | 'toggle-copilot-overlay'
    | 'new-chat-session'
    | 'switch-chat-session'
    | 'open-afk'
    | 'open-drops'
    | 'open-config';
}

export interface CommandPaletteBuildInput {
  route: ShellRoute;
  alphaEnabled?: boolean;
  featureFlags?: Readonly<FeatureFlagsMap>;
  runs: readonly Pick<
    RunListRow,
    'id' | 'status' | 'project' | 'ticketOrPr' | 'summary' | 'branch' | 'slotId' | 'steps'
  >[];
  slots: readonly Pick<
    SlotStatus,
    'slot' | 'machine' | 'project' | 'branch' | 'lifecycle' | 'phase' | 'currentTicketOrPr'
  >[];
  decisionCount?: number;
  connection?: string;
  /** Machine of the open Chat session, where New Chat Session starts too. */
  nativeNodeParam?: string;
}

export {
  isCommandPaletteShortcutKey,
  type PaletteShortcutEvent,
} from './command-palette-shortcut.js';

export const COMMAND_PALETTE_CATEGORY_ORDER: readonly CommandPaletteCategory[] = [
  'Quick Actions',
  'Navigation',
  'Active Runs',
  'Slots',
];

const NAV_KEYWORDS: Partial<Record<ShellRoute, readonly string[]>> = {
  copilot: ['copilot', 'co-pilot', 'chat', 'agent', 'assistant'],
  fleet: ['fleet', 'slots', 'overview', 'machines', 'map'],
  terminal: ['sessions', 'terminals', 'tmux', 'native', 'chat'],
  devices: ['devices', 'simulators', 'emulators', 'phones'],
  dispatch: ['dispatch', 'launch', 'new run', 'start'],
  plan: ['plan', 'afk', 'execution', 'autonomous', 'queue'],
  roadmap: ['roadmap', 'ideas', 'milestones'],
  backlog: ['backlog', 'tasks', 'tickets'],
  'work-graphs': ['graphs', 'work graphs', 'dag'],
  prs: ['prs', 'pull requests', 'github', 'reviews'],
  decisions: ['decisions', 'review', 'inbox', 'gates', 'approve'],
  runs: ['runs', 'jobs', 'pipelines', 'history'],
  drops: ['drops', 'drop', 'clipboard', 'clip', 'artifacts', 'boards', 'notes', 'paste', 'share'],
  intelligence: ['intelligence', 'audit', 'incidents'],
  analytics: ['analytics', 'metrics', 'spend', 'telemetry'],
  evals: ['evals', 'benchmarks', 'scores'],
  finetune: ['finetune', 'training', 'models'],
  config: ['config', 'settings', 'preferences', 'policies'],
  doctor: ['doctor', 'diagnostics', 'health'],
  onboarding: ['setup', 'onboarding', 'connect'],
};

const NAV_SUBTITLES: Partial<Record<ShellRoute, string>> = {
  copilot: 'Chat with the farm Co-Pilot agent',
  fleet: 'Live fleet slots and machine status',
  terminal: 'Farmslot Chat and terminal agent sessions',
  devices: 'Connected phones and simulators',
  dispatch: 'Launch a new run onto a slot',
  plan: 'AFK execution plan and autonomous queue',
  roadmap: 'Planned ideas and initiatives',
  backlog: 'Backlog items ready for dispatch',
  'work-graphs': 'Multi-step dependency graphs',
  prs: 'Open pull requests across projects',
  decisions: 'Review inbox and pending approval gates',
  runs: 'Active and completed run pipelines',
  drops: 'Shared drops, live HTML boards, links, and snippets',
  intelligence: 'Incidents and quality audit feed',
  analytics: 'Fleet throughput and token analytics',
  evals: 'Evaluation cockpit and scorecards',
  finetune: 'Model fine-tuning workflows',
  config: 'Machines, projects, and gateway policies',
  doctor: 'Gateway health and diagnostics',
  onboarding: 'Connect and configure gateway',
};

const MAX_ACTIVE_RUN_ITEMS = 16;
const MAX_SLOT_ITEMS = 24;

function runBadgeTone(status: string): CommandPaletteBadgeTone {
  if (status === 'blocked' || status === 'waiting' || status === 'paused' || status === 'parked') {
    return 'warn';
  }
  if (status === 'failed') return 'fail';
  if (status === 'done' || status === 'completed') return 'ok';
  return 'accent';
}

function slotBadgeTone(lifecycle: string): CommandPaletteBadgeTone {
  if (lifecycle === 'ready') return 'ok';
  if (lifecycle === 'busy' || lifecycle === 'working') return 'warn';
  if (lifecycle === 'held') return 'accent';
  return 'muted';
}

function runPriority(status: string): number {
  if (status === 'blocked' || status === 'waiting') return 0;
  if (status === 'parked' || status === 'paused') return 1;
  return 2;
}

/** Quick Actions: direct jumps that don't map one-to-one onto a nav surface. */
function buildQuickActionItems(
  input: CommandPaletteBuildInput,
  flags: FeatureFlagsMap,
): CommandPaletteItem[] {
  // Chat, Sessions and Co-Pilot keep the open session's machine in the address.
  const newChatNode =
    /^(native|terminal|copilot)$/.test(input.route) && input.nativeNodeParam
      ? `&executionNodeId=${encodeURIComponent(input.nativeNodeParam)}`
      : '';
  return [
    ...(flags.copilot
      ? [
          {
            id: 'action:open-copilot',
            category: 'Quick Actions' as const,
            title: 'Open Co-Pilot',
            subtitle: 'Jump directly to the farm Co-Pilot conversation',
            icon: '✦',
            keywords: ['copilot', 'co-pilot', 'chat', 'assistant', 'agent', 'quick'],
            href: '#copilot?copilotTarget=copilot',
            actionId: 'open-copilot' as const,
          },
        ]
      : []),
    ...(flags.copilotOverlay && input.route !== 'copilot' && input.route !== 'onboarding'
      ? [
          {
            id: 'action:toggle-copilot-overlay',
            category: 'Quick Actions' as const,
            title: 'Toggle Co-Pilot Overlay',
            subtitle: 'Open or close the slide-over Co-Pilot drawer for this screen',
            icon: '✦',
            shortcut: '⌘J',
            keywords: ['copilot', 'co-pilot', 'overlay', 'drawer', 'sidebar', 'ask', 'quick'],
            href: '#copilot?copilotTarget=copilot',
            actionId: 'toggle-copilot-overlay' as const,
          },
        ]
      : []),
    {
      id: 'action:new-chat-session',
      category: 'Quick Actions',
      title: 'New Chat Session',
      subtitle: 'Start a new Farmslot Chat session',
      icon: '+',
      keywords: ['new', 'session', 'chat', 'native', 'start', 'launch', 'quick'],
      href: `#terminal?view=new&transport=native${newChatNode}`,
      actionId: 'new-chat-session',
    },
    {
      id: 'action:switch-chat-session',
      category: 'Quick Actions',
      title: 'Switch Chat Session',
      subtitle: 'Browse and resume existing sessions',
      icon: '⇄',
      keywords: ['switch', 'resume', 'session', 'sessions', 'chat', 'native', 'quick'],
      href: '#terminal',
      actionId: 'switch-chat-session',
    },
    {
      id: 'action:open-afk',
      category: 'Quick Actions',
      title: 'Open AFK Mode',
      subtitle: 'Manage AFK execution plan and autonomous queue',
      icon: '≡',
      keywords: ['afk', 'plan', 'overnight', 'queue', 'autonomous', 'quick'],
      href: '#plan',
      actionId: 'open-afk',
    },
    ...(flags.drops
      ? [
          {
            id: 'action:open-drops',
            category: 'Quick Actions' as const,
            title: 'Go to Drops',
            subtitle: 'Browse shared drops, live HTML boards, links, and snippets',
            icon: '[]',
            keywords: [
              'drops',
              'drop',
              'clipboard',
              'clip',
              'artifacts',
              'boards',
              'paste',
              'notes',
              'quick',
            ],
            href: '#drops',
            actionId: 'open-drops' as const,
          },
        ]
      : []),
    {
      id: 'action:open-config',
      category: 'Quick Actions',
      title: 'Open Config',
      subtitle: 'Configure machines, projects, and farm policies',
      icon: '~',
      keywords: ['config', 'settings', 'preferences', 'policies', 'quick'],
      href: '#config',
      actionId: 'open-config',
    },
  ];
}

/**
 * Build categorized Command Palette items from current shell state (Quick Actions,
 * Navigation surfaces, active/waiting/parked Runs, and Fleet Slots).
 */
export function buildCommandPaletteItems(input: CommandPaletteBuildInput): CommandPaletteItem[] {
  const items: CommandPaletteItem[] = [];
  const flags: FeatureFlagsMap = input.featureFlags
    ? { ...input.featureFlags }
    : { ...defaultFeatureFlags(), alphaFeatures: Boolean(input.alphaEnabled) };

  // 1. Quick Actions
  items.push(...buildQuickActionItems(input, flags));

  // 2. Navigation
  for (const nav of SHELL_NAV_ITEMS) {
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

    const displayTitle =
      nav.route === 'decisions'
        ? 'Review / Decisions'
        : nav.route === 'plan'
          ? 'AFK Plan'
          : nav.label;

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
      href: `#${nav.route}`,
    });
  }

  // 3. Active / Waiting / Parked Runs
  const activeRuns = input.runs
    .filter((run) => !isTerminalRunStatus(run.status))
    .slice()
    .sort((a, b) => runPriority(a.status) - runPriority(b.status))
    .slice(0, MAX_ACTIVE_RUN_ITEMS);

  for (const run of activeRuns) {
    const summaryText = sidebarRunSummary(run);
    const title = run.summary
      ? `${run.ticketOrPr} · ${taskTitleText(run.summary)}`
      : run.ticketOrPr || run.id;
    const subtitleParts = [
      run.project,
      run.slotId ? `slot ${run.slotId}` : null,
      summaryText && summaryText !== run.ticketOrPr ? summaryText : null,
    ].filter((part): part is string => Boolean(part));

    items.push({
      id: `run:${run.id}`,
      category: 'Active Runs',
      title,
      subtitle: subtitleParts.join(' · ') || run.id,
      icon: '@',
      badge: run.status,
      badgeTone: runBadgeTone(run.status),
      keywords: [
        run.id,
        run.ticketOrPr,
        run.project,
        run.status,
        run.slotId ?? '',
        run.branch ?? '',
        summaryText,
        'run',
      ].filter(Boolean),
      href: sidebarRunRoute(run),
    });
  }

  // 4. Slots
  for (const slot of input.slots.slice(0, MAX_SLOT_ITEMS)) {
    const subtitleParts = [
      slot.machine,
      slot.project,
      slot.currentTicketOrPr ?? slot.branch,
      slot.phase,
    ].filter((part): part is string => Boolean(part));

    items.push({
      id: `slot:${slot.slot}`,
      category: 'Slots',
      title: slot.slot,
      subtitle: subtitleParts.join(' · ') || 'Fleet slot',
      icon: '#',
      badge: slot.lifecycle,
      badgeTone: slotBadgeTone(slot.lifecycle),
      keywords: [
        slot.slot,
        slot.machine,
        slot.project,
        slot.branch,
        slot.lifecycle,
        slot.phase,
        slot.currentTicketOrPr ?? '',
        'slot',
        'fleet',
      ].filter((kw): kw is string => Boolean(kw)),
      href: `#slot/${slot.slot}`,
    });
  }

  return items;
}

function isWordBoundaryMatch(text: string, token: string): boolean {
  const index = text.indexOf(token);
  if (index < 0) return false;
  if (index === 0) return true;
  const prev = text.charAt(index - 1);
  return /[\s/_.:-]/.test(prev);
}

function scoreField(
  value: string,
  token: string,
  weights: { exact: number; prefix: number; word: number; substring: number },
): number {
  if (!value) return 0;
  const lower = value.toLowerCase();
  if (lower === token) return weights.exact;
  if (lower.startsWith(token)) return weights.prefix;
  if (isWordBoundaryMatch(lower, token)) return weights.word;
  if (lower.includes(token)) return weights.substring;
  return 0;
}

function scoreTokenForItem(item: CommandPaletteItem, token: string): number {
  let best = scoreField(item.title, token, {
    exact: 120,
    prefix: 90,
    word: 65,
    substring: 40,
  });

  for (const kw of item.keywords) {
    const kwScore = scoreField(kw, token, {
      exact: 75,
      prefix: 55,
      word: 40,
      substring: 25,
    });
    if (kwScore > best) best = kwScore;
  }

  if (item.subtitle) {
    const subScore = scoreField(item.subtitle, token, {
      exact: 50,
      prefix: 35,
      word: 28,
      substring: 16,
    });
    if (subScore > best) best = subScore;
  }

  const catScore = scoreField(item.category, token, {
    exact: 30,
    prefix: 24,
    word: 20,
    substring: 12,
  });
  if (catScore > best) best = catScore;

  if (item.badge) {
    const badgeScore = scoreField(item.badge, token, {
      exact: 32,
      prefix: 24,
      word: 18,
      substring: 10,
    });
    if (badgeScore > best) best = badgeScore;
  }

  return best;
}

/**
 * Smart case-insensitive multi-token filter and ranker across title, subtitle, keywords,
 * badge, and category (prefix > word-boundary > substring), with stable tie-breaking.
 */
export function filterCommandPaletteItems(
  items: readonly CommandPaletteItem[],
  query: string,
): CommandPaletteItem[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);

  if (tokens.length === 0) {
    return [...items];
  }

  const scored: Array<{ item: CommandPaletteItem; score: number; index: number }> = [];

  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    let totalScore = 0;
    let matchedAll = true;
    for (const token of tokens) {
      const tokenScore = scoreTokenForItem(item, token);
      if (tokenScore <= 0) {
        matchedAll = false;
        break;
      }
      totalScore += tokenScore;
    }
    if (matchedAll) {
      scored.push({ item, score: totalScore, index });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((entry) => entry.item);
}

/**
 * Clamp an active selection index into `[0, count - 1]`, or `-1` when the list is empty.
 * Ensures keyboard execution (`Enter`) always targets the exact visually highlighted row
 * even when live updates shrink the result list.
 */
export function clampPaletteActiveIndex(count: number, current: number): number {
  if (count <= 0) return -1;
  if (!Number.isFinite(current) || current < 0) return 0;
  if (current >= count) return count - 1;
  return Math.floor(current);
}

/**
 * Wrap-around keyboard index stepping for ↑ / ↓ navigation in the Command Palette.
 */
export function stepPaletteIndex(count: number, current: number, delta: number): number {
  if (count <= 0) return -1;
  const normalizedCurrent = current >= 0 && current < count ? current : delta >= 0 ? -1 : 0;
  return (((normalizedCurrent + delta) % count) + count) % count;
}
