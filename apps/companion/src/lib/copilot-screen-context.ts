import type { GlobalFilters } from '../store/filters';
import type { RunFilters } from '../store/run-filters';

import {
  type WorkspaceCopilotDraftInput,
  workspaceCopilotInputForRoute,
  type WorkspaceCopilotRouteParams,
} from './workspace-copilot';

export interface CompanionCopilotQuickAskChip {
  id: string;
  label: string;
  prompt: string;
}

export interface CompanionCopilotScreenContextInput {
  pathname: string;
  params: WorkspaceCopilotRouteParams;
  filters?: Partial<GlobalFilters>;
  runFilters?: Partial<RunFilters>;
  sharedViewUrl?: string | null;
}

export interface CompanionCopilotScreenContext {
  /** Human-readable short chip label, e.g. "Run f1dcbcd4", "Slot macpro-mm-4", "Fleet (macpro)". */
  chipLabel: string;
  /** Detailed single-line screen summary included in the structured context header. */
  screenSummary: string;
  /** Optional shareable link for the current view. */
  linkUrl?: string;
  /** Structured context header automatically attached to outgoing messages when enabled. */
  contextHeader: string;
  /** 2-3 concise screen-aware quick-ask chips. */
  quickAsks: readonly CompanionCopilotQuickAskChip[];
}

const CONTEXT_HEADER_PREFIX = '[Current screen:';

export function isFullCopilotRoute(pathname: string): boolean {
  const normalized = pathname.trim().replace(/\/+$/, '');
  return (
    normalized === '/copilot' ||
    normalized === '/(tabs)/copilot' ||
    normalized.startsWith('/copilot/') ||
    normalized.startsWith('/(tabs)/copilot/')
  );
}

export function buildCompanionCopilotScreenContext(
  input: CompanionCopilotScreenContextInput,
): CompanionCopilotScreenContext {
  const pathname = input.pathname.trim();
  const params = input.params ?? {};
  const workspace = workspaceCopilotInputForRoute(pathname, params);
  const linkUrl = normalizeOptionalUrl(input.sharedViewUrl);
  const filterTags = collectFilterTags(input.filters, input.runFilters);

  const resolved = resolveScreenIdentity(pathname, params, workspace, filterTags);
  const details: string[] = [resolved.screenSummary];
  if (filterTags.length > 0 && !resolved.includesFilters) {
    details.push(`Filters: ${filterTags.join(', ')}`);
  }
  if (linkUrl) {
    details.push(`Link: ${linkUrl}`);
  }

  return {
    chipLabel: resolved.chipLabel,
    screenSummary: resolved.screenSummary,
    ...(linkUrl ? { linkUrl } : {}),
    contextHeader: `${CONTEXT_HEADER_PREFIX} ${details.join(' | ')}]`,
    quickAsks: resolved.quickAsks,
  };
}

export function formatMessageWithScreenContext(
  message: string,
  context: Pick<CompanionCopilotScreenContext, 'contextHeader'>,
  attachContext: boolean,
): string {
  const trimmed = message.trim();
  if (!trimmed) return '';
  if (!attachContext || !context.contextHeader.trim()) return trimmed;
  if (trimmed.startsWith(CONTEXT_HEADER_PREFIX)) return trimmed;
  return `${context.contextHeader.trim()}\n\n${trimmed}`;
}

interface ResolvedScreenIdentity {
  chipLabel: string;
  screenSummary: string;
  includesFilters?: boolean;
  quickAsks: readonly CompanionCopilotQuickAskChip[];
}

function resolveScreenIdentity(
  pathname: string,
  params: WorkspaceCopilotRouteParams,
  workspace: WorkspaceCopilotDraftInput,
  filterTags: readonly string[],
): ResolvedScreenIdentity {
  const path = stripTabGroup(pathname);
  const shortRun = workspace.runId ? shortId(workspace.runId) : null;
  const shortFamily = workspace.familyId ? shortId(workspace.familyId) : null;
  const shortDecision = workspace.decisionId ? shortId(workspace.decisionId) : null;
  const sessionId = firstParam(params.sessionId);

  if (path.startsWith('/decision/') || path === '/inbox' || path.startsWith('/gate-review')) {
    const label = shortDecision ? `Decision ${shortDecision}` : 'Decision Gate';
    const summaryParts = [
      label,
      workspace.decisionKind ? `kind=${workspace.decisionKind}` : null,
      shortRun ? `run=${shortRun}` : null,
      workspace.slotId ? `slot=${workspace.slotId}` : null,
    ].filter(Boolean);
    return {
      chipLabel: shortDecision ? `Decision Gate (${shortDecision})` : 'Decision Gate',
      screenSummary: summaryParts.join(', '),
      quickAsks: [
        {
          id: 'decision-risk',
          label: 'Review risk & recommend',
          prompt:
            'Inspect this decision gate and its evidence, assess the risk, and recommend the safest action (read-only advice).',
        },
        {
          id: 'decision-summary',
          label: 'Summarize evidence',
          prompt: 'Summarize the key findings and evidence attached to this decision.',
        },
        {
          id: 'decision-blockers',
          label: 'What could go wrong?',
          prompt: 'Call out any edge cases, regressions, or missing verification before approving.',
        },
      ],
    };
  }

  if (
    path.startsWith('/run/') ||
    path.startsWith('/workspace/run/') ||
    path.startsWith('/evidence/') ||
    path.startsWith('/artifacts/')
  ) {
    const subview = runSubviewLabel(path, firstParam(params.filter));
    const baseLabel = shortRun ? `Run ${shortRun}` : 'Run';
    const chipLabel = subview ? `${baseLabel} · ${subview}` : baseLabel;
    const summaryParts = [
      chipLabel,
      workspace.slotId ? `slot=${workspace.slotId}` : null,
      workspace.prNumber ? `PR #${workspace.prNumber}` : null,
      workspace.artifactPath ? `artifact=${workspace.artifactPath}` : null,
    ].filter(Boolean);
    return {
      chipLabel,
      screenSummary: summaryParts.join(', '),
      quickAsks: [
        {
          id: 'run-status',
          label: 'Summarize status',
          prompt: 'Summarize the current status, completed steps, and latest output for this run.',
        },
        {
          id: 'run-blockers',
          label: "What's blocking this?",
          prompt:
            'Check if anything is blocking or failing in this run and propose the safest next action.',
        },
        {
          id: 'run-next',
          label: 'Propose next step',
          prompt: 'Recommend the best next step for this run based on its current state.',
        },
      ],
    };
  }

  if (
    path.startsWith('/slot/') ||
    path.startsWith('/workspace/slot/') ||
    path.startsWith('/diff/')
  ) {
    const subview = path.endsWith('/terminal')
      ? 'Terminal'
      : path.endsWith('/diff') || path.startsWith('/diff/')
        ? 'Diff'
        : null;
    const baseLabel = workspace.slotId ? `Slot ${workspace.slotId}` : 'Slot';
    const chipLabel = subview ? `${baseLabel} · ${subview}` : baseLabel;
    const summaryParts = [
      chipLabel,
      shortRun ? `run=${shortRun}` : null,
      workspace.prNumber ? `PR #${workspace.prNumber}` : null,
      workspace.artifactPath ? `file=${workspace.artifactPath}` : null,
    ].filter(Boolean);
    return {
      chipLabel,
      screenSummary: summaryParts.join(', '),
      quickAsks: [
        {
          id: 'slot-status',
          label: 'Summarize status',
          prompt: 'Summarize the current state, active work, and health of this slot.',
        },
        {
          id: 'slot-blockers',
          label: "What's blocking this?",
          prompt:
            'Inspect this slot for any blockers, failing health checks, or stuck work and suggest next steps.',
        },
        {
          id: 'slot-health',
          label: 'Check health',
          prompt: 'Verify slot health, branch status, and whether it is ready for the next step.',
        },
      ],
    };
  }

  if (path.startsWith('/family/')) {
    const chipLabel = shortFamily ? `Family ${shortFamily}` : 'Run Family';
    return {
      chipLabel,
      screenSummary: chipLabel,
      quickAsks: [
        {
          id: 'family-summary',
          label: 'Summarize family',
          prompt: 'Summarize the attempts and current status across this run family.',
        },
        {
          id: 'family-blockers',
          label: "What's blocking this?",
          prompt: 'Identify why runs in this family are blocked or failing and suggest next steps.',
        },
      ],
    };
  }

  if (path === '/prs' || path.startsWith('/prs/') || path.startsWith('/pr-automation')) {
    const chipLabel = workspace.prNumber ? `PR #${workspace.prNumber}` : 'PRs';
    const summary = filterTags.length > 0 ? `${chipLabel} (${filterTags.join(', ')})` : chipLabel;
    return {
      chipLabel,
      screenSummary: summary,
      includesFilters: filterTags.length > 0,
      quickAsks: [
        {
          id: 'prs-attention',
          label: 'What needs attention?',
          prompt: 'Summarize which PRs need review, have failing CI, or have merge conflicts.',
        },
        {
          id: 'prs-ready',
          label: 'Ready to merge?',
          prompt: 'List any PRs that look ready to merge and call out remaining blockers.',
        },
      ],
    };
  }

  if (path === '/fleet' || path.startsWith('/fleet/')) {
    const scopeHint = conciseFilterScope(filterTags);
    const chipLabel = scopeHint ? `Fleet (${scopeHint})` : 'Fleet';
    const summary = filterTags.length > 0 ? `Fleet (${filterTags.join(', ')})` : 'Fleet overview';
    return {
      chipLabel,
      screenSummary: summary,
      includesFilters: filterTags.length > 0,
      quickAsks: [
        {
          id: 'fleet-attention',
          label: 'What needs attention?',
          prompt:
            'Inspect the current fleet view and summarize unhealthy slots, blocked runs, or machine pressure.',
        },
        {
          id: 'fleet-capacity',
          label: 'Available slots?',
          prompt: 'Which slots are idle and ready for new work right now?',
        },
      ],
    };
  }

  if (path === '/drops' || path.startsWith('/drops/') || path === '/clipboard') {
    const dropId = firstParam(params.dropId) ?? firstParam(params.id);
    const chipLabel = dropId ? `Drop ${shortId(dropId)}` : 'Drops';
    return {
      chipLabel,
      screenSummary: dropId ? `Drop ${shortId(dropId)}` : 'Drops hub',
      quickAsks: [
        {
          id: 'drops-explain',
          label: 'Explain this drop',
          prompt: 'Explain the latest shared drop or board and summarize the key takeaways.',
        },
        {
          id: 'drops-recent',
          label: 'Summarize recent drops',
          prompt: 'Summarize the most recent drops shared across the farm.',
        },
      ],
    };
  }

  if (
    path.startsWith('/terminal') ||
    path === '/native' ||
    path.startsWith('/native') ||
    path === '/workers' ||
    path.startsWith('/run-terminal')
  ) {
    const slotOrWorker =
      workspace.slotId ?? firstParam(params.session) ?? firstParam(params.slotId);
    const chipLabel = slotOrWorker
      ? `Sessions (${slotOrWorker})`
      : sessionId
        ? `Session ${shortId(sessionId)}`
        : 'Sessions';
    return {
      chipLabel,
      screenSummary: chipLabel,
      quickAsks: [
        {
          id: 'sessions-attention',
          label: 'What needs attention?',
          prompt: 'Check active sessions and highlight any waiting for input or stuck.',
        },
        {
          id: 'sessions-summary',
          label: 'Summarize sessions',
          prompt: 'Give a concise overview of what active agent sessions are working on.',
        },
      ],
    };
  }

  if (path === '/runs' || path.startsWith('/runs/')) {
    const scopeHint = conciseFilterScope(filterTags);
    const chipLabel = scopeHint ? `Runs (${scopeHint})` : 'Runs';
    const summary = filterTags.length > 0 ? `Runs (${filterTags.join(', ')})` : 'Runs list';
    return {
      chipLabel,
      screenSummary: summary,
      includesFilters: filterTags.length > 0,
      quickAsks: [
        {
          id: 'runs-attention',
          label: "What's blocked?",
          prompt: 'Summarize any blocked, failing, or waiting runs in this view.',
        },
        {
          id: 'runs-summary',
          label: 'Summarize active runs',
          prompt: 'Give a concise progress summary of the currently active runs.',
        },
      ],
    };
  }

  if (
    path === '/plan' ||
    path === '/backlog' ||
    path.startsWith('/backlog/') ||
    path === '/roadmap' ||
    path.startsWith('/roadmap/') ||
    path === '/work-graphs' ||
    path === '/dispatch-queue'
  ) {
    const chipLabel = path.startsWith('/backlog')
      ? 'Backlog'
      : path.startsWith('/roadmap')
        ? 'Roadmap'
        : path === '/work-graphs'
          ? 'Work Graphs'
          : 'Plan';
    return {
      chipLabel,
      screenSummary: chipLabel,
      quickAsks: [
        {
          id: 'plan-next',
          label: "What's next?",
          prompt: 'Summarize the highest-priority ready items in the plan and suggest what to run.',
        },
        {
          id: 'plan-blockers',
          label: 'Any blockers?',
          prompt: 'Check for blocked items or dependencies holding up the execution queue.',
        },
      ],
    };
  }

  if (path === '/settings' || path === '/advanced' || path === '/connection') {
    const chipLabel = path === '/connection' ? 'Connection' : 'Settings';
    return {
      chipLabel,
      screenSummary: chipLabel,
      quickAsks: [
        {
          id: 'settings-health',
          label: 'Check farm health',
          prompt: 'Check gateway, nodes, and fleet health and report any issues.',
        },
        {
          id: 'settings-summary',
          label: 'Summarize status',
          prompt: 'Give a brief status overview of the farm right now.',
        },
      ],
    };
  }

  const fallbackLabel = workspace.prNumber
    ? `PR #${workspace.prNumber}`
    : formatFallbackPathLabel(path);
  return {
    chipLabel: fallbackLabel,
    screenSummary: fallbackLabel,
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

function stripTabGroup(pathname: string): string {
  const withoutTabs = pathname.replace(/^\/\(tabs\)(?=\/|$)/, '');
  return withoutTabs || '/';
}

function runSubviewLabel(path: string, artifactFilter: string | null): string | null {
  if (path.endsWith('/diff')) return 'Diff';
  if (path.endsWith('/timeline')) return 'Timeline';
  if (path.endsWith('/evidence') || path.startsWith('/evidence/')) return 'Evidence';
  if (path.endsWith('/files') || path.startsWith('/artifacts/')) {
    if (artifactFilter === 'visual') return 'Visual';
    if (artifactFilter === 'recipes') return 'Recipes';
    if (artifactFilter === 'diffs') return 'Diffs';
    return 'Files';
  }
  return null;
}

function collectFilterTags(
  filters?: Partial<GlobalFilters>,
  runFilters?: Partial<RunFilters>,
): string[] {
  const tags: string[] = [];
  for (const machine of filters?.machines ?? []) {
    const trimmed = machine.trim();
    if (trimmed) tags.push(trimmed);
  }
  for (const project of filters?.projects ?? []) {
    const trimmed = project.trim();
    if (trimmed) tags.push(trimmed);
  }
  if (runFilters?.flow?.trim()) tags.push(`flow:${runFilters.flow.trim()}`);
  if (runFilters?.lane?.trim()) tags.push(`lane:${runFilters.lane.trim()}`);
  if (runFilters?.tag?.trim()) tags.push(`tag:${runFilters.tag.trim()}`);
  if (runFilters?.search?.trim()) tags.push(`q:${runFilters.search.trim()}`);
  return tags;
}

function conciseFilterScope(filterTags: readonly string[]): string {
  const [first] = filterTags;
  if (!first) return '';
  if (filterTags.length === 1) return first;
  return `${first} +${filterTags.length - 1}`;
}

function firstParam(value: string | readonly string[] | undefined): string | null {
  const resolved = typeof value === 'string' ? value : value?.[0];
  const trimmed = resolved?.trim();
  return trimmed || null;
}

function shortId(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 10 ? trimmed.slice(0, 8) : trimmed;
}

function normalizeOptionalUrl(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function formatFallbackPathLabel(path: string): string {
  const segment = path
    .split('/')
    .map((part) => part.trim())
    .find((part) => part.length > 0 && !part.startsWith('['));
  if (!segment) return 'Current screen';
  return segment
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
