import {
  assertPRMonitorConfig,
  assertPRRepairExecutionProfile,
  assertPRReviewRequest,
  assertPRSlotExecutionProfile,
  DEFAULT_PR_REVIEW_OPTIONS,
  evaluateRunLongTermHandoffEligibility,
  isPRWorkspaceExecutionProfile,
  Methods,
  monitoredPRKey,
  monitoredPRUrl,
  parseGitHubPullUrl,
  parseGitHubRef,
  type PRExecutionProfile,
  type PRMonitor,
  type PRMonitorConfig,
  type ProjectConfig,
  type PRProjectMonitorPolicy,
  type PRRepairTier,
  type PRReviewIntent,
  type PRReviewOptions,
  type PRReviewRequest,
  prReviewWorkflow,
  type PRSlotExecutionProfile,
  type PRTeamProfile,
  resolvePRWorkflowDefaults,
  resolveQaProfileId,
  reviewResultForRun,
  type Run,
  selectQaProfile,
  type SlotStatus,
  workspacePolicyTargetLabel,
  workspaceTransportLabel,
} from '@farmslot/protocol';
import type { CommandMethod } from '@farmslot/protocol/client-cache';
import {
  defaultReviewDispatchExecutionModels,
  executionModelsFromReviewSequence,
  reviewSequenceForExecution,
} from '@farmslot/review-dispatch';

export function newPRExecution(): PRSlotExecutionProfile {
  return {
    slotPolicy: { kind: 'pool', allowedSlots: [] },
    models: defaultReviewDispatchExecutionModels(),
  };
}
export function normalizePRExecution(profile: PRExecutionProfile): PRExecutionProfile {
  return {
    ...profile,
    models: executionModelsFromReviewSequence(
      reviewSequenceForExecution(profile.models),
      profile.models.map((model) => ({
        ...(model.allowedSlots
          ? { allowedSlots: model.allowedSlots.map((slot) => slot.trim()).filter(Boolean) }
          : {}),
        ...(model.allowedMachines
          ? {
              allowedMachines: model.allowedMachines
                .map((machine) => machine.trim())
                .filter(Boolean),
            }
          : {}),
      })),
    ),
  };
}
export interface PRRequestDraft {
  url: string;
  teamId: string;
  autoStart: boolean;
  overrideReview: boolean;
  overrideExecution: boolean;
  review: PRReviewOptions;
  execution: PRExecutionProfile;
  qaInputsText?: string;
  sourceReview?: { runId: string; url: string };
}
export function newPRRequestDraft(): PRRequestDraft {
  return {
    url: '',
    teamId: '',
    autoStart: false,
    overrideReview: false,
    overrideExecution: false,
    review: { ...DEFAULT_PR_REVIEW_OPTIONS },
    execution: newPRExecution(),
  };
}
export function effectivePRRequest(
  draft: PRRequestDraft,
  teams: PRTeamProfile[],
  farms: Pick<ProjectConfig, 'name' | 'qa' | 'workflowDefaults'>[] = [],
) {
  const team = teams.find((item) => item.id === draft.teamId);
  const repo = parseGitHubPullUrl(draft.url)?.repo;
  const policy = team?.config.repositories.find(
    (item) => item.repo.toLowerCase() === repo?.toLowerCase(),
  );
  const farm = farms.find((item) => item.name === policy?.project);
  const resolved = resolvePRWorkflowDefaults({
    request: { review: draft.overrideReview ? draft.review : undefined },
    repository: policy,
    team: team?.config,
    farm: farm?.workflowDefaults,
  });
  const review =
    prReviewWorkflow(resolved.review) === 'qa'
      ? {
          ...resolved.review,
          qaProfileId: resolveQaProfileId(farm?.qa, resolved.review.qaProfileId),
        }
      : resolved.review;
  const profile = farm?.qa?.profiles.find((item) => item.id === review.qaProfileId);
  return {
    project: policy?.project ?? '',
    reviewProfile: policy?.reviewProfile ?? 'standard',
    review,
    execution: draft.overrideExecution ? draft.execution : resolved.execution,
    sources: resolved.sources,
    qa: farm?.qa,
    qaInputs: { ...profile?.inputs, ...resolved.review.qaInputs },
  };
}

export function updatePRReviewOptions(
  value: PRReviewOptions,
  patch: Partial<PRReviewOptions>,
): PRReviewOptions {
  const next = { ...value, workflow: prReviewWorkflow(value), ...patch };
  if (next.workflow === 'qa') {
    delete next.publishReview;
    next.mode = 'cold';
    delete next.reviewContext;
  } else {
    delete next.qaProfileId;
    delete next.qaInputs;
  }
  return next;
}

export function buildPRRequest(
  draft: PRRequestDraft,
  idempotencyKey: string,
  resolved?: ReturnType<typeof effectivePRRequest>,
): PRReviewRequest {
  const pr = parseGitHubPullUrl(draft.url);
  if (!pr) throw new Error('Enter a GitHub pull request URL');
  let review = draft.overrideReview ? draft.review : undefined;
  if (resolved && prReviewWorkflow(resolved.review) === 'qa') review = resolved.review;
  if (review && prReviewWorkflow(review) === 'qa' && draft.qaInputsText !== undefined) {
    const inputs: unknown = JSON.parse(draft.qaInputsText);
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs))
      throw new Error('QA inputs must be a JSON object');
    review = { ...review, qaInputs: { ...review.qaInputs, ...inputs } };
  }
  if (resolved && review && prReviewWorkflow(review) === 'qa') {
    const qaProfileId = review.qaProfileId ?? selectQaProfile(resolved.qa).profile.id;
    review = { ...review, qaProfileId };
  }
  const request: PRReviewRequest = {
    teamId: draft.teamId,
    pr: { host: 'github.com', repo: pr.repo, number: pr.number },
    idempotencyKey,
    autoStart: draft.autoStart,
    ...(review ? { review } : {}),
    ...(draft.overrideExecution ? { execution: normalizePRExecution(draft.execution) } : {}),
    ...(review && prReviewWorkflow(review) === 'qa' && draft.sourceReview?.url === draft.url
      ? { sourceReviewRunId: draft.sourceReview.runId }
      : {}),
    source: { client: 'companion' },
  };
  assertPRReviewRequest(request);
  return request;
}

export interface PRMonitorDraft {
  url: string;
  host: string;
  login: string;
  project: string;
  automatic: boolean;
  execution: PRExecutionProfile;
  defaultTier?: PRRepairTier;
  autoHandoffToLongTermMonitoring?: boolean;
  checks: string;
  intervalSeconds: string;
  attemptLimit: string;
  cooldownMinutes: string;
  enabled: boolean;
}
export function newPRMonitorDraft(
  monitor?: PRMonitor,
  policy?: PRProjectMonitorPolicy,
): PRMonitorDraft {
  const config = monitor?.config ?? policy?.config;
  return {
    url: monitor ? monitoredPRUrl(monitor.config.pr) : '',
    host: config?.account.host ?? 'github.com',
    login: config?.account.login ?? '',
    project: monitor?.config.project ?? policy?.project ?? '',
    automatic: config?.policy.mode === 'automatic-repair',
    execution:
      config?.policy.mode === 'automatic-repair'
        ? structuredClone(config.policy.execution)
        : newPRExecution(),
    ...(config?.policy.mode === 'automatic-repair' && config.policy.defaultTier
      ? { defaultTier: config.policy.defaultTier }
      : {}),
    ...(policy?.config.autoHandoffToLongTermMonitoring !== undefined
      ? { autoHandoffToLongTermMonitoring: policy.config.autoHandoffToLongTermMonitoring }
      : {}),
    checks: config?.watchedChecks.join('\n') ?? '',
    intervalSeconds: String((config?.pollIntervalMs ?? 300_000) / 1000),
    attemptLimit: String(config?.automaticAttemptLimit ?? 3),
    cooldownMinutes: String((config?.cooldownMs ?? 900_000) / 60_000),
    enabled: policy?.enabled ?? false,
  };
}
export function buildPRMonitorConfig(
  draft: PRMonitorDraft,
  original?: PRMonitor,
  publication = false,
): PRMonitorConfig {
  const repairExecution = normalizePRExecution(draft.execution);
  let policy: PRMonitorConfig['policy'] = { mode: 'notify-only' };
  if (draft.automatic) {
    assertPRRepairExecutionProfile(repairExecution);
    policy = {
      mode: 'automatic-repair',
      execution: repairExecution,
      ...(draft.defaultTier ? { defaultTier: draft.defaultTier } : {}),
    };
  }
  const parsed = parseGitHubPullUrl(draft.url);
  if (!publication && !original && !parsed) throw new Error('Enter a GitHub pull request URL');
  if (publication && !draft.project.trim()) throw new Error('Choose a project');
  const config: PRMonitorConfig = {
    pr:
      original?.config.pr ??
      (parsed
        ? { host: 'github.com', repo: parsed.repo, number: parsed.number }
        : { host: draft.host.trim(), repo: 'validation/validation', number: 1 }),
    account: original?.config.account ?? { host: draft.host.trim(), login: draft.login.trim() },
    ...(original?.config.teamId ? { teamId: original.config.teamId } : {}),
    ...(draft.project.trim() ? { project: draft.project.trim() } : {}),
    policy,
    pollIntervalMs: Number(draft.intervalSeconds) * 1000,
    watchedChecks: draft.checks
      .split('\n')
      .map((value) => value.trim())
      .filter(Boolean),
    automaticAttemptLimit: Number(draft.attemptLimit),
    cooldownMs: Number(draft.cooldownMinutes) * 60_000,
  };
  assertPRMonitorConfig(config);
  return config;
}
export function buildPRProjectPolicyPayload(
  config: PRMonitorConfig,
  draft: PRMonitorDraft,
  original?: PRProjectMonitorPolicy,
) {
  const { pr: _pr, project, teamId: _team, ...settings } = config;
  const autoHandoff =
    draft.autoHandoffToLongTermMonitoring ?? original?.config.autoHandoffToLongTermMonitoring;
  return {
    project,
    enabled: draft.enabled,
    revision: original?.revision,
    config: {
      ...settings,
      ...(autoHandoff !== undefined ? { autoHandoffToLongTermMonitoring: autoHandoff } : {}),
    },
  };
}
export function validatePRRepair(project: string, execution: PRExecutionProfile) {
  if (!project.trim()) throw new Error('Choose a project for repair');
  const selected = normalizePRExecution(execution);
  assertPRSlotExecutionProfile(selected);
  return { project: project.trim(), execution: selected };
}
export function togglePRSlot(execution: PRExecutionProfile, slotId: string): PRExecutionProfile {
  if (isPRWorkspaceExecutionProfile(execution))
    throw new Error('Workspace review cannot select a device slot');
  const previous =
    execution.slotPolicy.kind === 'exact'
      ? [execution.slotPolicy.slotId]
      : execution.slotPolicy.allowedSlots;
  const slots = previous.includes(slotId)
    ? previous.filter((id) => id !== slotId)
    : [...previous, slotId];
  return {
    ...execution,
    slotPolicy:
      slots.length === 1
        ? { kind: 'exact', slotId: slots[0] }
        : { kind: 'pool', allowedSlots: slots },
  };
}
export function prExecutionText(profile?: PRExecutionProfile): string {
  if (!profile) return 'No execution profile configured';
  if (isPRWorkspaceExecutionProfile(profile)) {
    const machines = workspacePolicyTargetLabel(profile.workspacePolicy);
    return `Review machines: ${machines} · ${workspaceTransportLabel(profile.transport)} · ${profile.models.map((model) => `${model.runner}/${model.model || 'default model'}/${model.effort || 'default effort'}`).join(' or ')}`;
  }
  return `${profile.slotPolicy.kind === 'exact' ? profile.slotPolicy.slotId : profile.slotPolicy.allowedSlots.join(', ')} · ${profile.models.map((model) => `${model.runner}/${model.model || 'default model'}/${model.effort || 'default effort'}${model.allowedSlots?.length ? ` on ${model.allowedSlots.join(', ')}` : ''}`).join(' or ')}`;
}
export function prReviewText(options: PRReviewOptions = DEFAULT_PR_REVIEW_OPTIONS): string {
  if (prReviewWorkflow(options) === 'qa')
    return options.qaProfileId ? `QA · ${options.qaProfileId}` : 'QA';
  return `${options.mode.toUpperCase()} review · Static review · ${options.publishReview === undefined ? 'Publication inherited' : options.publishReview ? 'Publish to PR' : 'Farmslot results only'}`;
}
export function prMonitorFreshness(monitor: PRMonitor, now = Date.now()): string {
  if (!monitor.observation) return 'Awaiting observation';
  const stale =
    now - Date.parse(monitor.observation.checkedAt) > monitor.config.pollIntervalMs + 60_000;
  return `${stale ? 'Stale observation' : 'Observed'} ${new Date(monitor.observation.checkedAt).toLocaleString()}`;
}

export function qaRequestFromReview(
  intent: PRReviewIntent,
  run: Run | undefined,
  principalId: string | null,
): PRRequestDraft {
  const draft = newPRRequestDraft();
  draft.url = monitoredPRUrl(intent.pr);
  const contribution = intent.contributions.find((source) => source.ownerId === principalId);
  draft.teamId = contribution?.teamId ?? '';
  draft.overrideReview = true;
  draft.review = updatePRReviewOptions(draft.review, { workflow: 'qa' });
  const owners = run
    ? [run.createdByPrincipalId, run.nativeOwnerPrincipalId, run.prWork?.review?.ownerId].filter(
        Boolean,
      )
    : [];
  const result = run && reviewResultForRun(run);
  const ref = run && parseGitHubRef(run.ticketOrPr);
  const pr =
    run?.prWork?.pr ??
    (ref ? { host: 'github.com', repo: ref.repo, number: ref.number } : undefined);
  if (
    run &&
    principalId &&
    owners.length &&
    owners.every((owner) => owner === principalId) &&
    intent.runId === run.id &&
    intent.status === 'completed' &&
    run.flowType === 'review-pr' &&
    run.status === 'done' &&
    !!contribution?.project &&
    run.project === contribution.project &&
    !!pr &&
    monitoredPRKey(pr) === monitoredPRKey(intent.pr) &&
    /^[a-f0-9]{40}$/.test(intent.headSha) &&
    ['github-pr', 'local-git'].includes(result?.reviewSnapshot?.source ?? '') &&
    run.reviewValidationDepth !== 'full-live' &&
    run.reviewQaContract?.legacy?.validationDepth !== 'full-live' &&
    intent.contributions.every((source) => prReviewWorkflow(source.review) === 'review') &&
    result?.reviewSnapshot?.headSha === intent.headSha &&
    result.reviewMd?.trim() &&
    !('stale' in result && result.stale)
  ) {
    draft.sourceReview = { runId: run.id, url: draft.url };
  }
  return draft;
}

export function eligibleCompanionHandoffRun(
  monitor: PRMonitor,
): NonNullable<PRMonitor['activeRuns']>[number] | undefined {
  const work = monitor.activeRuns ?? [];
  if (!work.length) return undefined;
  if (work.some((run) => !evaluateRunLongTermHandoffEligibility({ status: run.status }).eligible)) {
    return undefined;
  }
  return work[0];
}

export function buildCompanionZeroSlotActions(params: {
  mutate: <T>(method: CommandMethod, payload: unknown) => Promise<T | undefined>;
  slots: readonly SlotStatus[];
  openRepair: (monitor: PRMonitor) => void;
}) {
  const { mutate, openRepair } = params;
  return {
    handoffMonitorRun: (monitor: PRMonitor, runId?: string) => {
      const targetRunId = runId ?? eligibleCompanionHandoffRun(monitor)?.id;
      if (targetRunId) void mutate(Methods.PR_WATCH_HANDOFF, { runId: targetRunId });
    },
    pruneMonitorWorkspace: (monitor: PRMonitor) => {
      void mutate(Methods.PR_WATCH_PRUNE_WORKSPACE, {
        id: monitor.id,
        revision: monitor.revision,
        ...(monitor.repairWorkspace
          ? {
              machine: monitor.repairWorkspace.machine,
              workspaceId: monitor.repairWorkspace.workspaceId,
            }
          : {}),
      });
    },
    escalateMonitorToFullSlot: (monitor: PRMonitor) => {
      const execution: PRSlotExecutionProfile | undefined =
        monitor.config.policy.mode === 'automatic-repair' &&
        !isPRWorkspaceExecutionProfile(monitor.config.policy.execution)
          ? structuredClone(monitor.config.policy.execution)
          : undefined;
      if (execution && monitor.config.project) {
        void mutate(Methods.PR_WATCH_ESCALATE, {
          id: monitor.id,
          revision: monitor.revision,
          project: monitor.config.project,
          execution,
          reason: 'Escalated to full slot from Companion #prs',
        });
        return;
      }
      openRepair(monitor);
    },
  };
}
