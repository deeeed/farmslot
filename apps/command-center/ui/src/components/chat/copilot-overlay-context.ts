import type { GlobalFilters } from '../../state.js';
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
  /** 2-3 concise screen-aware quick-ask chips. */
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

export function buildCommandCenterOverlayContext(
  input: CommandCenterOverlayContextInput,
): CommandCenterOverlayContext {
  const hash = normalizeHash(input.locationHash, input.route);
  const linkHref = input.locationHref?.trim() || hash;
  const filterTags = collectFilterTags(input.globalFilters);
  const resolved = resolveRouteIdentity(input, hash, filterTags);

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
    quickAsks: resolved.quickAsks,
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
  quickAsks: readonly CopilotOverlayQuickAsk[];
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
        quickAsks: [
          {
            id: 'run-status',
            label: 'Summarize status',
            prompt: 'Summarize the current status, recent steps, and latest output for this run.',
          },
          {
            id: 'run-blocking',
            label: "What's blocking this?",
            prompt:
              'Inspect this run for any failures, blockers, or pending decisions and propose the safest next action.',
          },
          {
            id: 'run-next',
            label: 'Next step',
            prompt: 'Recommend the best next step for this run based on its current evidence.',
          },
        ],
      };
    }

    case 'slot': {
      const slotId = input.slotParam?.trim() || '';
      const label = slotId ? `Slot ${slotId}` : 'Slot';
      return {
        badgeLabel: label,
        screenSummary: label,
        quickAsks: [
          {
            id: 'slot-status',
            label: 'Summarize status',
            prompt: 'Summarize this slot status, branch, active run, and recent worker activity.',
          },
          {
            id: 'slot-blocking',
            label: "What's blocking this?",
            prompt:
              'Inspect this slot for failing health checks, blockers, or stuck work and suggest remediation.',
          },
          {
            id: 'slot-health',
            label: 'Check health',
            prompt: 'Review slot health probes and confirm if this slot is healthy and ready.',
          },
        ],
      };
    }

    case 'family': {
      const familyId = input.familyParam?.trim() || '';
      const label = familyId ? `Family ${shortId(familyId)}` : 'Run Family';
      return {
        badgeLabel: label,
        screenSummary: familyId ? `Run family ${familyId}` : 'Run family observability',
        quickAsks: [
          {
            id: 'family-summary',
            label: 'Summarize family',
            prompt: 'Summarize all attempts in this run family and highlight the latest state.',
          },
          {
            id: 'family-diff',
            label: 'Compare attempts',
            prompt: 'Compare the attempts in this run family and explain what changed.',
          },
        ],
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
        quickAsks: [
          {
            id: 'fleet-attention',
            label: 'What needs attention?',
            prompt:
              'Inspect the current fleet and summarize unhealthy slots, blocked runs, or machine pressure.',
          },
          {
            id: 'fleet-capacity',
            label: 'Free slots?',
            prompt: 'Which fleet slots are idle and ready to accept new work right now?',
          },
        ],
      };
    }

    case 'decisions': {
      const gateId = input.decisionGateParam?.trim() || '';
      const badgeLabel = gateId ? `Decision ${shortId(gateId)}` : 'Decisions';
      return {
        badgeLabel,
        screenSummary: gateId ? `Decision gate ${gateId}` : 'Decision inbox',
        quickAsks: [
          {
            id: 'decisions-risk',
            label: 'Review risk & recommend',
            prompt:
              'Review the pending decision gate(s) and evidence, assess risk, and recommend the safest action (read-only advice).',
          },
          {
            id: 'decisions-triage',
            label: 'Prioritize inbox',
            prompt: 'Prioritize the pending decisions in the inbox by urgency and risk.',
          },
        ],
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
        quickAsks: [
          {
            id: 'prs-attention',
            label: 'What needs attention?',
            prompt:
              'Summarize open pull requests with failing CI, merge conflicts, or pending reviews.',
          },
          {
            id: 'prs-ready',
            label: 'Ready to merge?',
            prompt: 'Identify PRs that appear ready to merge and call out any remaining blockers.',
          },
        ],
      };
    }

    case 'drops': {
      const dropId = params.get('drop')?.trim() || params.get('id')?.trim() || '';
      const badgeLabel = dropId ? `Drop ${shortId(dropId)}` : 'Drops';
      return {
        badgeLabel,
        screenSummary: dropId ? `Drop ${dropId}` : 'Drops hub',
        quickAsks: [
          {
            id: 'drops-explain',
            label: 'Explain this drop',
            prompt: 'Explain the current shared drop or live board and highlight key takeaways.',
          },
          {
            id: 'drops-recent',
            label: 'Summarize drops',
            prompt: 'Summarize the latest drops and artifacts shared in this workspace.',
          },
        ],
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
        quickAsks: [
          {
            id: 'runs-blocked',
            label: "What's blocked?",
            prompt: 'Summarize any blocked, failing, or waiting runs in this view.',
          },
          {
            id: 'runs-active',
            label: 'Summarize active runs',
            prompt: 'Give a concise progress summary of the currently active runs.',
          },
        ],
      };
    }

    case 'terminal':
    case 'native': {
      const slotId = input.slotParam?.trim() || '';
      const badgeLabel = slotId ? `Sessions · ${slotId}` : 'Sessions';
      return {
        badgeLabel,
        screenSummary: badgeLabel,
        quickAsks: [
          {
            id: 'sessions-attention',
            label: 'What needs attention?',
            prompt: 'Check active agent and terminal sessions for any waiting on input or stuck.',
          },
          {
            id: 'sessions-summary',
            label: 'Summarize sessions',
            prompt: 'Give a concise summary of active sessions across the farm.',
          },
        ],
      };
    }

    case 'config': {
      const configPath = input.configParam?.trim() || '';
      const badgeLabel = configPath ? `Config · ${configPath}` : 'Config';
      return {
        badgeLabel,
        screenSummary: badgeLabel,
        quickAsks: [
          {
            id: 'config-review',
            label: 'Check config health',
            prompt: 'Review current farm configuration and flag any misconfigurations or warnings.',
          },
          {
            id: 'config-explain',
            label: 'Explain this section',
            prompt: 'Explain the settings in this config section and recommended defaults.',
          },
        ],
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
        quickAsks: [
          {
            id: 'plan-next',
            label: "What's next?",
            prompt: 'Summarize the highest-priority ready items and suggest what to dispatch next.',
          },
          {
            id: 'plan-blockers',
            label: 'Any blockers?',
            prompt: 'Highlight blocked items or dependency bottlenecks in the execution plan.',
          },
        ],
      };
    }

    case 'devices':
      return {
        badgeLabel: 'Devices',
        screenSummary: 'Connected devices & simulators',
        quickAsks: [
          {
            id: 'devices-health',
            label: 'Device health?',
            prompt:
              'Check connected phones, simulators, and emulators and flag any offline issues.',
          },
          {
            id: 'devices-free',
            label: 'Available devices?',
            prompt: 'Which devices or simulators are available right now?',
          },
        ],
      };

    case 'dispatch':
      return {
        badgeLabel: 'Dispatch',
        screenSummary: 'Dispatch wizard',
        quickAsks: [
          {
            id: 'dispatch-recommend',
            label: 'Recommend slot & flow',
            prompt: 'Recommend the best available slot and flow setup for dispatching a new run.',
          },
          {
            id: 'dispatch-ready',
            label: 'Check readiness',
            prompt: 'Verify fleet readiness before dispatching a new run.',
          },
        ],
      };

    case 'doctor':
      return {
        badgeLabel: 'Doctor',
        screenSummary: 'Gateway diagnostics & Doctor',
        quickAsks: [
          {
            id: 'doctor-diagnose',
            label: 'Diagnose issues',
            prompt: 'Inspect gateway, nodes, and system diagnostics and explain any warnings.',
          },
          {
            id: 'doctor-summary',
            label: 'Health summary',
            prompt: 'Give a concise health summary of the gateway and connected nodes.',
          },
        ],
      };

    default: {
      const label = routeDisplayLabel(input.route);
      return {
        badgeLabel: label,
        screenSummary: label,
        quickAsks: [
          {
            id: 'default-attention',
            label: 'What needs attention?',
            prompt: 'Inspect the current view and summarize what needs attention right now.',
          },
          {
            id: 'default-summary',
            label: 'Summarize status',
            prompt: 'Summarize the current status and suggest the safest next step.',
          },
        ],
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
