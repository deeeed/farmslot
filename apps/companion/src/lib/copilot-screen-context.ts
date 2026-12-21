import {
  defaultQuickAskConfig,
  type QuickAskConfig,
  type QuickAskContext,
  resolveQuickAsksForContext,
  shortFamilyId,
} from '@farmslot/protocol';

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
  quickAskConfig?: QuickAskConfig;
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
  /** Canonical QuickAskContext mapped from the active Companion route. */
  quickAskContext: QuickAskContext;
  /** Screen-aware user-configurable quick-ask chips. */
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

export function quickAskContextForCompanionPath(pathname: string): QuickAskContext {
  const path = stripTabGroup(pathname.trim());
  if (path.startsWith('/decision/') || path === '/inbox' || path.startsWith('/gate-review')) {
    return 'decision';
  }
  if (
    path.startsWith('/run/') ||
    path.startsWith('/workspace/run/') ||
    path.startsWith('/evidence/') ||
    path.startsWith('/artifacts/') ||
    path.startsWith('/family/')
  ) {
    return 'run';
  }
  if (
    path.endsWith('/terminal') ||
    path.startsWith('/terminal') ||
    path.startsWith('/run-terminal')
  ) {
    return 'terminal';
  }
  if (
    path.startsWith('/slot/') ||
    path.startsWith('/workspace/slot/') ||
    path.startsWith('/diff/')
  ) {
    return 'slot';
  }
  if (path === '/prs' || path.startsWith('/prs/') || path.startsWith('/pr-automation')) {
    return 'pr';
  }
  if (path === '/fleet' || path.startsWith('/fleet/')) {
    return 'fleet';
  }
  if (path === '/drops' || path.startsWith('/drops/') || path === '/clipboard') {
    return 'drops';
  }
  if (path === '/native' || path.startsWith('/native/') || path === '/workers') {
    return 'session';
  }
  return 'copilot';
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
  const quickAskContext = quickAskContextForCompanionPath(pathname);
  const quickAsks = resolveQuickAsksForContext(
    quickAskContext,
    input.quickAskConfig ?? defaultQuickAskConfig(),
  ).map((preset) => ({
    id: preset.id,
    label: preset.label,
    prompt: preset.prompt,
  }));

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
    quickAskContext,
    quickAsks,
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
}

function resolveScreenIdentity(
  pathname: string,
  params: WorkspaceCopilotRouteParams,
  workspace: WorkspaceCopilotDraftInput,
  filterTags: readonly string[],
): ResolvedScreenIdentity {
  const path = stripTabGroup(pathname);
  const shortRun = workspace.runId ? shortId(workspace.runId) : null;
  const shortFamily = workspace.familyId ? shortFamilyId(workspace.familyId) : null;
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
    };
  }

  if (path.startsWith('/family/')) {
    const chipLabel = shortFamily ? `Family ${shortFamily}` : 'Run Family';
    return {
      chipLabel,
      screenSummary: chipLabel,
    };
  }

  if (path === '/prs' || path.startsWith('/prs/') || path.startsWith('/pr-automation')) {
    const chipLabel = workspace.prNumber ? `PR #${workspace.prNumber}` : 'PRs';
    const summary = filterTags.length > 0 ? `${chipLabel} (${filterTags.join(', ')})` : chipLabel;
    return {
      chipLabel,
      screenSummary: summary,
      includesFilters: filterTags.length > 0,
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
    };
  }

  if (path === '/drops' || path.startsWith('/drops/') || path === '/clipboard') {
    const dropId = firstParam(params.dropId) ?? firstParam(params.id);
    const chipLabel = dropId ? `Drop ${shortId(dropId)}` : 'Drops';
    return {
      chipLabel,
      screenSummary: dropId ? `Drop ${shortId(dropId)}` : 'Drops hub',
    };
  }

  if (
    path.startsWith('/terminal') ||
    path === '/native' ||
    path.startsWith('/native/') ||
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
    };
  }

  if (path === '/settings' || path === '/advanced' || path === '/connection') {
    const chipLabel = path === '/connection' ? 'Connection' : 'Settings';
    return {
      chipLabel,
      screenSummary: chipLabel,
    };
  }

  const fallbackLabel = workspace.prNumber
    ? `PR #${workspace.prNumber}`
    : formatFallbackPathLabel(path);
  return {
    chipLabel: fallbackLabel,
    screenSummary: fallbackLabel,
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
  if (runFilters?.status) tags.push(`status:${runFilters.status}`);
  if (runFilters?.family) tags.push(`family:${runFilters.family}`);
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
