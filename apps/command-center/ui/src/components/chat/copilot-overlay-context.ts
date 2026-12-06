import {
  type QuickAskConfig,
  type QuickAskContext,
  resolveQuickAsksForContext,
} from '@farmslot/protocol';

import type { GlobalFilters } from '../../state.js';
import { getQuickAskConfig } from '../../utils/quick-asks.js';
import type { ShellRoute } from '../app-shell-nav-model.js';
import type { PaletteShortcutEvent } from '../shared/command-palette-model.js';

export interface CopilotOverlayQuickAsk {
  id: string;
  label: string;
  prompt: string;
}

export interface CommandCenterOverlayContextInput {
  route: ShellRoute;
  slotParam?: string;
  runParam?: string;
  familyParam?: string;
  decisionGateParam?: string;
  configParam?: string;
  globalFilters?: GlobalFilters;
  locationHash?: string;
  locationHref?: string;
  quickAskConfig?: QuickAskConfig;
}

export interface CommandCenterOverlayContext {
  /** Short human-readable badge label, e.g. "Run f1dcbcd4", "Slot macpro-mm-4", "Fleet · macpro". */
  badgeLabel: string;
  /** Detailed single-line screen summary. */
  screenSummary: string;
  /** Structured context header prepended to outgoing prompts when context is included. */
  contextHeader: string;
  /** Shareable link for the current Command Center view. */
  linkHref: string;
  /** Canonical QuickAskContext mapped from the active Command Center route. */
  quickAskContext: QuickAskContext;
  /** Screen-aware user-configurable quick-ask chips. */
  quickAsks: readonly CopilotOverlayQuickAsk[];
}

export interface CopilotOverlayVisibilityInput {
  workspaceAccess: 'farm' | 'native' | 'none';
  route: ShellRoute;
  devCaptureMode?: boolean;
  copilotOverlayEnabled?: boolean;
}

const CONTEXT_HEADER_PREFIX = '[Current screen:';

export function isCopilotOverlayShortcutKey(event: PaletteShortcutEvent): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return false;
  return event.key.toLowerCase() === 'j';
}

export function shouldShowCopilotOverlayTrigger(input: CopilotOverlayVisibilityInput): boolean {
  if (input.copilotOverlayEnabled === false) return false;
  if (input.workspaceAccess !== 'farm') return false;
  if (input.devCaptureMode) return false;
  if (input.route === 'copilot' || input.route === 'onboarding') return false;
  return true;
}

export function quickAskContextForShellRoute(route: ShellRoute): QuickAskContext {
  switch (route) {
    case 'run':
    case 'family':
      return 'run';
    case 'slot':
      return 'slot';
    case 'fleet':
      return 'fleet';
    case 'decisions':
      return 'decision';
    case 'prs':
      return 'pr';
    case 'drops':
      return 'drops';
    case 'terminal':
      return 'terminal';
    case 'native':
      return 'session';
    default:
      return 'copilot';
  }
}

export function buildCommandCenterOverlayContext(
  input: CommandCenterOverlayContextInput,
): CommandCenterOverlayContext {
  const hash = normalizeHash(input.locationHash, input.route);
  const linkHref = input.locationHref?.trim() || hash;
  const filterTags = collectFilterTags(input.globalFilters);
  const resolved = resolveRouteIdentity(input, hash, filterTags);
  const quickAskContext = quickAskContextForShellRoute(input.route);
  const quickAsks = resolveQuickAsksForContext(
    quickAskContext,
    input.quickAskConfig ?? getQuickAskConfig(),
  ).map((preset) => ({
    id: preset.id,
    label: preset.label,
    prompt: preset.prompt,
  }));

  const headerParts: string[] = [resolved.screenSummary];
  if (filterTags.length > 0 && !resolved.includesFilters) {
    headerParts.push(`Filters: ${filterTags.join(', ')}`);
  }
  if (linkHref) {
    headerParts.push(`Link: ${linkHref}`);
  }

  return {
    badgeLabel: resolved.badgeLabel,
    screenSummary: resolved.screenSummary,
    contextHeader: `${CONTEXT_HEADER_PREFIX} ${headerParts.join(' | ')}]`,
    linkHref,
    quickAskContext,
    quickAsks,
  };
}

export function formatOverlayPromptWithContext(
  prompt: string,
  context: Pick<CommandCenterOverlayContext, 'contextHeader'>,
  includeContext: boolean,
): string {
  const trimmed = prompt.trim();
  if (!trimmed) return '';
  if (!includeContext || !context.contextHeader.trim()) return trimmed;
  if (trimmed.startsWith(CONTEXT_HEADER_PREFIX)) return trimmed;
  return `${context.contextHeader.trim()}\n\n${trimmed}`;
}

interface ResolvedRouteIdentity {
  badgeLabel: string;
  screenSummary: string;
  includesFilters?: boolean;
}

function resolveRouteIdentity(
  input: CommandCenterOverlayContextInput,
  hash: string,
  filterTags: readonly string[],
): ResolvedRouteIdentity {
  const params = parseHashQuery(hash);
  const prParam = params.get('pr')?.trim() || '';

  switch (input.route) {
    case 'run': {
      const id = input.runParam?.trim() || '';
      const label = id ? `Run ${shortId(id)}` : 'Run';
      return {
        badgeLabel: label,
        screenSummary: id ? `Run ${id}` : 'Run detail',
      };
    }

    case 'slot': {
      const slotId = input.slotParam?.trim() || '';
      const label = slotId ? `Slot ${slotId}` : 'Slot';
      return {
        badgeLabel: label,
        screenSummary: label,
      };
    }

    case 'family': {
      const familyId = input.familyParam?.trim() || '';
      const label = familyId ? `Family ${shortId(familyId)}` : 'Run Family';
      return {
        badgeLabel: label,
        screenSummary: familyId ? `Run family ${familyId}` : 'Run family observability',
      };
    }

    case 'fleet': {
      const scopeHint = conciseFilterScope(filterTags);
      const badgeLabel = scopeHint ? `Fleet · ${scopeHint}` : 'Fleet';
      const screenSummary =
        filterTags.length > 0 ? `Fleet (${filterTags.join(', ')})` : 'Fleet overview';
      return {
        badgeLabel,
        screenSummary,
        includesFilters: filterTags.length > 0,
      };
    }

    case 'decisions': {
      const gateId = input.decisionGateParam?.trim() || '';
      const badgeLabel = gateId ? `Decision ${shortId(gateId)}` : 'Decisions';
      return {
        badgeLabel,
        screenSummary: gateId ? `Decision gate ${gateId}` : 'Decision inbox',
      };
    }

    case 'prs': {
      const badgeLabel = prParam ? `PR #${prParam}` : 'PRs';
      const screenSummary =
        filterTags.length > 0 ? `${badgeLabel} (${filterTags.join(', ')})` : badgeLabel;
      return {
        badgeLabel,
        screenSummary,
        includesFilters: filterTags.length > 0,
      };
    }

    case 'drops': {
      const dropId = params.get('drop')?.trim() || params.get('id')?.trim() || '';
      const badgeLabel = dropId ? `Drop ${shortId(dropId)}` : 'Drops';
      return {
        badgeLabel,
        screenSummary: dropId ? `Drop ${dropId}` : 'Drops hub',
      };
    }

    case 'runs':
    case 'run-compare': {
      const scopeHint = conciseFilterScope(filterTags);
      const base = input.route === 'run-compare' ? 'Compare Runs' : 'Runs';
      const badgeLabel = scopeHint ? `${base} · ${scopeHint}` : base;
      const screenSummary = filterTags.length > 0 ? `${base} (${filterTags.join(', ')})` : base;
      return {
        badgeLabel,
        screenSummary,
        includesFilters: filterTags.length > 0,
      };
    }

    case 'terminal':
    case 'native': {
      const slotId = input.slotParam?.trim() || '';
      const badgeLabel = slotId ? `Sessions · ${slotId}` : 'Sessions';
      return {
        badgeLabel,
        screenSummary: badgeLabel,
      };
    }

    case 'config': {
      const configPath = input.configParam?.trim() || '';
      const badgeLabel = configPath ? `Config · ${configPath}` : 'Config';
      return {
        badgeLabel,
        screenSummary: badgeLabel,
      };
    }

    case 'plan':
    case 'backlog':
    case 'roadmap':
    case 'work-graphs': {
      const labelMap: Record<'plan' | 'backlog' | 'roadmap' | 'work-graphs', string> = {
        plan: 'Plan',
        backlog: 'Backlog',
        roadmap: 'Roadmap',
        'work-graphs': 'Work Graphs',
      };
      const badgeLabel = labelMap[input.route];
      return {
        badgeLabel,
        screenSummary: badgeLabel,
      };
    }

    case 'devices':
      return {
        badgeLabel: 'Devices',
        screenSummary: 'Connected devices & simulators',
      };

    case 'dispatch':
      return {
        badgeLabel: 'Dispatch',
        screenSummary: 'Dispatch wizard',
      };

    case 'doctor':
      return {
        badgeLabel: 'Doctor',
        screenSummary: 'Gateway diagnostics & Doctor',
      };

    default: {
      const label = routeDisplayLabel(input.route);
      return {
        badgeLabel: label,
        screenSummary: label,
      };
    }
  }
}

function normalizeHash(locationHash: string | undefined, route: ShellRoute): string {
  const trimmed = locationHash?.trim();
  if (trimmed) return trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
  return `#${route}`;
}

function parseHashQuery(hash: string): URLSearchParams {
  const queryIndex = hash.indexOf('?');
  return queryIndex >= 0 ? new URLSearchParams(hash.slice(queryIndex + 1)) : new URLSearchParams();
}

function collectFilterTags(filters?: GlobalFilters): string[] {
  if (!filters) return [];
  const tags: string[] = [];
  for (const machine of filters.machines) {
    const trimmed = machine.trim();
    if (trimmed) tags.push(trimmed);
  }
  for (const project of filters.projects) {
    const trimmed = project.trim();
    if (trimmed) tags.push(trimmed);
  }
  return tags;
}

function conciseFilterScope(filterTags: readonly string[]): string {
  const [first] = filterTags;
  if (!first) return '';
  if (filterTags.length === 1) return first;
  return `${first} +${filterTags.length - 1}`;
}

function shortId(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 10 ? trimmed.slice(0, 8) : trimmed;
}

function routeDisplayLabel(route: ShellRoute): string {
  return route
    .split('-')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
