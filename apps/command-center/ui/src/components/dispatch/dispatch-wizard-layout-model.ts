import type { DispatchCandidatesResult, FlowType, SlotStatus } from '@farmslot/protocol';

import type { EffortLevel } from '../../utils/runner-options.js';
import type { PreferredDispatchTransport } from '../../utils/ui-preferences-storage.js';

export const PROJECT_FILTER_THRESHOLD = 6;

type DispatchCandidate = DispatchCandidatesResult['candidates'][number];

export interface FilteredProjectsResult {
  showFilter: boolean;
  visibleProjects: string[];
  totalCount: number;
}

export function filterDispatchProjects(
  availableProjects: readonly string[],
  selectedProject: string,
  filterQuery: string,
): FilteredProjectsResult {
  const showFilter = availableProjects.length > PROJECT_FILTER_THRESHOLD;
  const query = showFilter ? filterQuery.trim().toLowerCase() : '';
  if (!query) {
    return {
      showFilter,
      visibleProjects: [...availableProjects],
      totalCount: availableProjects.length,
    };
  }
  const matches = availableProjects.filter((project) => project.toLowerCase().includes(query));
  if (
    selectedProject &&
    availableProjects.includes(selectedProject) &&
    !matches.includes(selectedProject)
  ) {
    return {
      showFilter,
      visibleProjects: [selectedProject, ...matches],
      totalCount: availableProjects.length,
    };
  }
  return {
    showFilter,
    visibleProjects: matches,
    totalCount: availableProjects.length,
  };
}

export interface ExecutionSummaryInput {
  runner: string;
  model: string;
  effort: EffortLevel;
  transport: 'tmux' | 'native';
  flowType: FlowType | null;
  skipPrepare: boolean;
  prepareProfile: string;
  appLabel?: string;
  domain: string;
  selectedSlotOverride: string;
  explicitSlot: boolean;
  reviewCount: number;
}

export function formatRunnerLabel(runner: string): string {
  if (!runner) return 'Default runner';
  return runner.charAt(0).toUpperCase() + runner.slice(1);
}

export function formatTransportLabel(transport: 'tmux' | 'native'): string {
  return transport === 'native' ? 'Chat' : 'CLI Terminal';
}

/** Runner and model render as the shared badge; `details` are the remaining summary chips. */
export interface ExecutionSummary {
  engine: { runner: string; model: string };
  details: string[];
}

export function buildExecutionSummary(input: ExecutionSummaryInput): ExecutionSummary {
  const parts: string[] = [];
  if (input.effort) parts.push(input.effort);
  parts.push(formatTransportLabel(input.transport));
  if (input.flowType !== 'review-pr') {
    if (input.skipPrepare) parts.push('Skip Prepare');
    else if (input.prepareProfile.trim()) parts.push(`Prepare: ${input.prepareProfile.trim()}`);
    else parts.push('Full Prepare');
  }
  if (input.appLabel?.trim()) parts.push(`app: ${input.appLabel.trim()}`);
  if (input.domain.trim()) parts.push(`domain: ${input.domain.trim()}`);
  if (input.explicitSlot && input.selectedSlotOverride)
    parts.push(`slot: ${input.selectedSlotOverride}`);
  if (input.reviewCount > 0) {
    parts.push(`${input.reviewCount} review${input.reviewCount === 1 ? '' : 's'}`);
  }
  return { engine: { runner: input.runner, model: input.model }, details: parts };
}

export interface CustomExecutionOptionsInput {
  model: string;
  effort: EffortLevel;
  skipPrepare: boolean;
  prepareProfile: string;
  selectedApp: string;
  domain: string;
  explicitSlot: boolean;
  reviewSequenceLength: number;
  selectedTaskTemplateNonDefault: boolean;
  hasQaInputsOverride: boolean;
  hasReviewMachineOverride: boolean;
  hasTemplateError: boolean;
}

export function hasCustomExecutionOptions(input: CustomExecutionOptionsInput): boolean {
  return Boolean(
    input.model.trim() ||
    input.effort ||
    input.skipPrepare ||
    input.prepareProfile.trim() ||
    input.selectedApp.trim() ||
    input.domain.trim() ||
    input.explicitSlot ||
    input.reviewSequenceLength > 0 ||
    input.selectedTaskTemplateNonDefault ||
    input.hasQaInputsOverride ||
    input.hasReviewMachineOverride ||
    input.hasTemplateError,
  );
}

export function shouldAutoExpandDispatchAdvanced(input: {
  userToggled: boolean;
  currentExpanded: boolean;
  persistedExpanded: boolean | null;
  customOptions: CustomExecutionOptionsInput;
}): boolean {
  if (input.userToggled) return input.currentExpanded;
  if (hasCustomExecutionOptions(input.customOptions)) return true;
  if (input.persistedExpanded !== null) return input.persistedExpanded;
  return false;
}

export interface ResolveEffectiveDispatchTransportInput {
  sessionOverride?: 'tmux' | 'native';
  pinnedTransport?: 'tmux' | 'native';
  preferredTransport: PreferredDispatchTransport | null;
  workflowDefaultTransport?: 'tmux' | 'native';
  nativeCatalogReady: boolean;
  nativeWorkerAvailable: boolean;
  terminalWorkerAvailable: boolean;
}

export type EffectiveDispatchTransportSource =
  | 'session'
  | 'pinned'
  | 'workflow'
  | 'preference'
  | 'default'
  | 'fallback';

export interface EffectiveDispatchTransportResult {
  transport: 'tmux' | 'native';
  fallbackNotice: string;
  source: EffectiveDispatchTransportSource;
}

export function formatTransportHint(source: EffectiveDispatchTransportSource): string {
  switch (source) {
    case 'session':
      return 'Selected for this run';
    case 'pinned':
      return 'Pinned by link or baseline';
    case 'workflow':
      return 'Project workflow default';
    case 'preference':
      return 'Saved default for this client';
    case 'fallback':
      return 'Fallback for selected runner';
    default:
      return 'Default for this client';
  }
}

export function resolveEffectiveDispatchTransport(
  input: ResolveEffectiveDispatchTransportInput,
): EffectiveDispatchTransportResult {
  if (input.nativeCatalogReady && !input.terminalWorkerAvailable) {
    return { transport: 'native', fallbackNotice: '', source: 'fallback' };
  }
  const desired =
    input.sessionOverride ??
    input.pinnedTransport ??
    input.workflowDefaultTransport ??
    input.preferredTransport ??
    (input.nativeCatalogReady && input.nativeWorkerAvailable ? 'native' : 'tmux');
  const source: EffectiveDispatchTransportSource = input.sessionOverride
    ? 'session'
    : input.pinnedTransport
      ? 'pinned'
      : input.workflowDefaultTransport
        ? 'workflow'
        : input.preferredTransport
          ? 'preference'
          : 'default';

  if (desired === 'native' && input.nativeCatalogReady && !input.nativeWorkerAvailable) {
    return {
      transport: 'tmux',
      fallbackNotice:
        source === 'preference'
          ? 'Saved preference (Farmslot Chat) is unavailable for this runner — using CLI Terminal without changing your default.'
          : 'Farmslot Chat is unavailable for this runner — using CLI Terminal.',
      source: 'fallback',
    };
  }
  if (
    desired === 'native' &&
    !input.nativeCatalogReady &&
    !input.pinnedTransport &&
    !input.sessionOverride
  ) {
    return { transport: 'tmux', fallbackNotice: '', source: 'default' };
  }
  return { transport: desired, fallbackNotice: '', source };
}

export interface TargetSlotSummary {
  mode: 'empty' | 'review-workspace' | 'slot';
  slotId: string;
  machine: string;
  platform: string;
  branch: string;
  automatic: boolean;
  readyCount: number;
  totalCount: number;
  reviewMachineLabel: string;
}

export function resolveTargetSlotSummary(input: {
  flowType: FlowType | null;
  project: string;
  selectedSlotOverride: string;
  allowAutomaticSlot: boolean;
  candidates: readonly DispatchCandidate[];
  dispatchableCandidates: readonly DispatchCandidate[];
  allProjectSlots: readonly SlotStatus[];
  reviewMachine: string;
}): TargetSlotSummary {
  if (!input.project) {
    return {
      mode: 'empty',
      slotId: '',
      machine: '',
      platform: '',
      branch: '',
      automatic: true,
      readyCount: 0,
      totalCount: 0,
      reviewMachineLabel: '',
    };
  }
  if (input.flowType === 'review-pr') {
    return {
      mode: 'review-workspace',
      slotId: '',
      machine: input.reviewMachine,
      platform: '',
      branch: '',
      automatic: !input.reviewMachine,
      readyCount: 0,
      totalCount: 0,
      reviewMachineLabel: input.reviewMachine || 'Automatic workspace',
    };
  }
  const firstDispatchable = input.dispatchableCandidates[0];
  const activeSlotId =
    input.selectedSlotOverride ||
    (input.allowAutomaticSlot ? '' : (firstDispatchable?.slotId ?? ''));
  const candidate = activeSlotId
    ? input.candidates.find((item) => item.slotId === activeSlotId)
    : firstDispatchable;
  const slotMeta = activeSlotId
    ? input.allProjectSlots.find((item) => item.slot === activeSlotId)
    : candidate
      ? input.allProjectSlots.find((item) => item.slot === candidate.slotId)
      : undefined;
  return {
    mode: 'slot',
    slotId: activeSlotId || (input.allowAutomaticSlot ? 'Any eligible slot' : ''),
    machine: slotMeta?.machine ?? candidate?.pressureAdmission?.machine ?? '',
    platform: slotMeta?.platform ?? '',
    branch: candidate?.branch ?? slotMeta?.branch ?? '',
    automatic: !input.selectedSlotOverride,
    readyCount: input.dispatchableCandidates.length,
    totalCount: input.candidates.length,
    reviewMachineLabel: '',
  };
}

export interface DispatchAdvancedViewStateInput {
  runner: string;
  model: string;
  effort: EffortLevel;
  transport: 'tmux' | 'native';
  transportSource: EffectiveDispatchTransportSource;
  flowType: FlowType | null;
  skipPrepare: boolean;
  prepareProfile: string;
  selectedApp: string;
  appLabel?: string;
  domain: string;
  selectedSlotOverride: string;
  explicitSlot: boolean;
  reviewSequenceLength: number;
  selectedTaskTemplateNonDefault: boolean;
  hasQaInputsOverride: boolean;
  hasReviewMachineOverride: boolean;
  hasTemplateError: boolean;
  userToggled: boolean;
  currentExpanded: boolean;
  persistedExpanded: boolean | null;
}

export interface DispatchAdvancedViewState {
  expanded: boolean;
  hasCustomOptions: boolean;
  summaryEngine: ExecutionSummary['engine'];
  summaryDetails: string[];
  transportPreferenceHint: string;
}

export function deriveDispatchAdvancedViewState(
  input: DispatchAdvancedViewStateInput,
): DispatchAdvancedViewState {
  const customOptions: CustomExecutionOptionsInput = {
    model: input.model,
    effort: input.effort,
    skipPrepare: input.skipPrepare,
    prepareProfile: input.prepareProfile,
    selectedApp: input.selectedApp,
    domain: input.domain,
    explicitSlot: input.explicitSlot,
    reviewSequenceLength: input.reviewSequenceLength,
    selectedTaskTemplateNonDefault: input.selectedTaskTemplateNonDefault,
    hasQaInputsOverride: input.hasQaInputsOverride,
    hasReviewMachineOverride: input.hasReviewMachineOverride,
    hasTemplateError: input.hasTemplateError,
  };
  const summary = buildExecutionSummary({
    runner: input.runner,
    model: input.model,
    effort: input.effort,
    transport: input.transport,
    flowType: input.flowType,
    skipPrepare: input.skipPrepare,
    prepareProfile: input.prepareProfile,
    appLabel: input.appLabel,
    domain: input.domain,
    selectedSlotOverride: input.selectedSlotOverride,
    explicitSlot: input.explicitSlot,
    reviewCount: input.reviewSequenceLength,
  });
  return {
    expanded: shouldAutoExpandDispatchAdvanced({
      userToggled: input.userToggled,
      currentExpanded: input.currentExpanded,
      persistedExpanded: input.persistedExpanded,
      customOptions,
    }),
    hasCustomOptions: hasCustomExecutionOptions(customOptions),
    summaryEngine: summary.engine,
    summaryDetails: summary.details,
    transportPreferenceHint: formatTransportHint(input.transportSource),
  };
}
