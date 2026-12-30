// runs/list-summary.ts — compact summary projections for `run.list` and `decision.list`.
//
// Keeps every field list surfaces read (pipeline mini-summary, elapsed time, activity/CI labels,
// linked tickets, evidence summary + visual/video/diff artifact paths, pending gate badges)
// while shedding detail-only prose, arbitrary step outputs, resolved decision payloads, and
// review issue commentary. Full records stay intact on `run.get` / `run.forSlot`.
import type {
  EvidenceManifestEntry,
  PendingDecision,
  Run,
  RunDecision,
  RunDecisionPayload,
} from '../contracts/runs.js';

import { evalFixRounds } from './eval-run-groups.js';
import { evalTrialSetup } from './eval-run-setup.js';
import {
  firstRunEvidenceVisualPair,
  listStepArtifactPaths,
  runEvidenceArtifacts,
  summarizeRunEvidence,
} from './evidence-summary.js';
import {
  type RunListAgentContext,
  type RunListDecision,
  type RunListDecisionPayload,
  type RunListEngineState,
  type RunListEvalExperiment,
  type RunListRow,
  type RunListTicketData,
  stripDetailOnlyRunFields,
} from './list-row.js';
import { isSettledListStatus, settledSummaryRow } from './list-summary-settled.js';
import {
  capText,
  keptArtifacts,
  LIST_FIX_LABEL_MAX_CHARS,
  listDecisionPayload,
  listRunOutput,
  listStepOutput,
  stepOutputsLost,
  trimDecisionForList,
} from './list-trim.js';

const SUMMARY_TEXT_MAX_CHARS = LIST_FIX_LABEL_MAX_CHARS;
const SUMMARY_DONE_DETAIL_MAX_CHARS = 100;
/** Keep at most one before/after visual pair (2 paths) per summary row for RunCard thumbnails. */
const SUMMARY_MAX_ARTIFACT_PATHS = 2;
const SUMMARY_STEP_OUTPUT_KEYS = new Set([
  'awaitingOperator',
  'reason',
  'selectedSlot',
  'runner',
  'model',
  'templateName',
  'gatePrerequisiteDiscardedAt',
  'promptDeliveryUncertain',
  'nativeWorkerOperationUncertain',
  'gatePrerequisiteRefusal',
  'reviewLaunchRejection',
  'verdict',
  'reviewVerdict',
  'maxRetriesExhausted',
  'packageHash',
  'reviewSatisfied',
  'resolvedAction',
  'publicationStatus',
  'phase',
  'fixInProgress',
  'nextPollAt',
  'progressTimeoutAt',
  'totalTimeoutAt',
  'actionableBotCommentCount',
  'checkSummary',
  'failedNames',
  'failedChecks',
  'fixProgress',
  'diffStat',
  'workerSignal',
  'reviewerContextId',
  'contextId',
]);

function summaryStepOutputs(
  outputs: Record<string, unknown> | undefined,
  keptVisualPaths: Set<string>,
  preferredPairPaths: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  if (!outputs) return outputs;
  const candidatePaths = listStepArtifactPaths(outputs);
  const stepPaths = new Set<string>();
  for (const p of candidatePaths) {
    if (preferredPairPaths.has(p)) {
      keptVisualPaths.add(p);
      stepPaths.add(p);
    }
  }
  for (const p of candidatePaths) {
    if (keptVisualPaths.size >= SUMMARY_MAX_ARTIFACT_PATHS) break;
    if (/\.(png|jpe?g|webp|gif)$/i.test(p)) {
      keptVisualPaths.add(p);
      stepPaths.add(p);
    }
  }
  const slim: Record<string, unknown> = {};
  for (const key of Object.keys(outputs)) {
    const read = SUMMARY_STEP_OUTPUT_KEYS.has(key) ? listStepOutput(key, outputs[key]) : undefined;
    const value =
      read !== undefined
        ? read
        : stepPaths.size > 0
          ? keptArtifacts(outputs[key], stepPaths)
          : undefined;
    if (value !== undefined) slim[key] = value;
  }
  return Object.keys(slim).length > 0 ? slim : undefined;
}

function summaryDecisionPayload(
  payload: RunDecisionPayload | undefined,
): RunListDecisionPayload | undefined {
  const base = listDecisionPayload(payload);
  if (base?.kind === 'ready' && Array.isArray(base.reviews)) {
    return {
      ...base,
      reviews: base.reviews.map(({ issues: _issues, ...review }) => ({
        ...review,
        issues: [],
      })),
    };
  }
  return base;
}

function summaryRunDecision(stored: RunDecision): RunListDecision {
  if (stored.resolvedAt) {
    const kind = stored.payload?.kind;
    return {
      id: stored.id,
      type: stored.type,
      title: stored.title,
      description: '',
      createdAt: stored.createdAt,
      resolvedAt: stored.resolvedAt,
      ...(stored.resolvedAction !== undefined ? { resolvedAction: stored.resolvedAction } : {}),
      // Retain only the tiny gate kind discriminator so recent-family shortcuts still classify resolved gates.
      ...(kind ? { payload: { kind } as RunListDecisionPayload } : {}),
      actions: [],
      ...(stored.payload ? { payloadTrimmed: Object.keys(stored.payload) } : {}),
    };
  }
  const {
    selectionData: _selectionData,
    evidenceAttestation: _evidenceAttestation,
    payload,
    payloadTrimmed,
    actions,
    description,
    ...decision
  } = trimDecisionForList(stored);
  const kept = summaryDecisionPayload(payload);
  const trimmed = [
    ...(payloadTrimmed ?? []),
    ...Object.keys(payload ?? {}).filter((key) => kept && !(key in kept)),
  ];
  return {
    ...decision,
    description: capText(description, SUMMARY_TEXT_MAX_CHARS),
    actions: actions.map(({ description: _actionDesc, ...action }) => action),
    ...(kept !== undefined ? { payload: kept } : {}),
    ...(trimmed.length > 0 ? { payloadTrimmed: trimmed } : {}),
  };
}

function summaryExperimentLink(
  experiment: NonNullable<NonNullable<Run['engineState']>['evalExperiment']>,
): RunListEvalExperiment {
  const { trialId, capGroupId, suiteId, reviewRunner, reviewModel, blind } = experiment;
  return {
    trialId,
    ...(capGroupId !== undefined ? { capGroupId } : {}),
    ...(suiteId !== undefined ? { suiteId } : {}),
    ...(reviewRunner !== undefined ? { reviewRunner } : {}),
    ...(reviewModel !== undefined ? { reviewModel } : {}),
    ...(blind?.baseSha !== undefined ? { blind: { baseSha: blind.baseSha } } : {}),
  };
}

function summaryEngineState(run: Run): RunListEngineState | undefined {
  const { engineState } = run;
  if (!engineState) return undefined;
  /* eslint-disable @typescript-eslint/no-unused-vars */
  const {
    openReviewFindings,
    validationPlan,
    profileFitSuggestion,
    interactiveDev,
    evalExperiment,
    publishGate,
    ...rest
  } = engineState;
  /* eslint-enable @typescript-eslint/no-unused-vars */
  // What the eval screens match, group and count trials by. The rest of the link is the trial's own
  // record: frozen outputs, fix attempts, judge
  // inputs and host paths.
  const display = evalExperiment?.display;
  const fixRounds = evalFixRounds(evalExperiment);
  const setup = evalExperiment ? evalTrialSetup(run) : null;
  const kept = {
    ...rest,
    ...(evalExperiment
      ? {
          evalExperiment: {
            ...summaryExperimentLink(evalExperiment),
            ...(display ? { display } : {}),
            ...(fixRounds ? { fixRounds } : {}),
            ...(setup ? { setup } : {}),
          },
        }
      : {}),
  };
  if (!publishGate) return kept;
  const {
    gateSummary: _gateSummary,
    visualRepairs: _visualRepairs,
    reviews,
    ...keptGate
  } = publishGate;
  return {
    ...kept,
    publishGate: {
      ...keptGate,
      ...(Array.isArray(reviews)
        ? {
            reviews: reviews.map(({ issues: _issues, artifactPaths: _paths, ...review }) => ({
              ...review,
              issues: [],
            })),
          }
        : {}),
    },
  };
}

function summaryTicketData(ticketData: Run['ticketData']): RunListTicketData | undefined {
  if (!ticketData) return undefined;
  return {
    source: ticketData.source,
    title: ticketData.title,
    acceptanceCriteria: [],
    affectedArea: ticketData.affectedArea,
    stepsToReproduce: [],
    screenshots: [],
    labels: ticketData.labels,
    ...(ticketData.jiraKey !== undefined ? { jiraKey: ticketData.jiraKey } : {}),
    ...(ticketData.githubIssue !== undefined ? { githubIssue: ticketData.githubIssue } : {}),
    ...(ticketData.linkedTickets
      ? {
          linkedTickets: ticketData.linkedTickets.map(({ description: _desc, ...linked }) => ({
            ...linked,
            description: '',
          })),
        }
      : {}),
  };
}

function summaryAgentContexts(
  agentContexts: Run['agentContexts'],
): RunListAgentContext[] | undefined {
  /* eslint-disable @typescript-eslint/no-unused-vars -- each names what a summary row leaves out */
  return agentContexts?.map(
    ({
      pipelineVisualReviewInput,
      pipelineVisualReviewResult,
      runnerSessionArchive,
      runnerSessionArchives,
      usage,
      nativeCommandText,
      ...context
    }) => context,
  );
  /* eslint-enable @typescript-eslint/no-unused-vars */
}

function summaryRunOutputWithPair(
  run: Run,
  keptVisualPaths: ReadonlySet<string>,
  visualPair: readonly [EvidenceManifestEntry, EvidenceManifestEntry] | undefined,
): RunListRow['output'] {
  const baseOutput = listRunOutput(run);
  if (!visualPair) return baseOutput;
  const missingPairEntries = visualPair.filter(
    (entry) =>
      !keptVisualPaths.has(entry.path) &&
      !baseOutput?.artifactManifest?.some((existing) => existing.path === entry.path),
  );
  if (missingPairEntries.length === 0) return baseOutput;
  return {
    ...(baseOutput ?? {
      workerFinished: run.status === 'done',
      capturedAt: run.updatedAt,
      manifestDigest: '',
    }),
    artifactManifest: [...(baseOutput?.artifactManifest ?? []), ...missingPairEntries],
  };
}

function summaryPrWork(prWork: Run['prWork']): Run['prWork'] {
  if (!prWork) return undefined;
  return {
    kind: prWork.kind,
    id: prWork.id,
    sourceId: prWork.sourceId,
    pr: prWork.pr,
    headSha: prWork.headSha,
    ...(prWork.publication ? { publication: prWork.publication } : {}),
    ...(prWork.review ? { review: prWork.review } : {}),
  };
}

/**
 * Ultra-compact `RunListRow` projection for `run.list({ view: 'summary' })`.
 * Every returned value satisfies `RunListRow` and preserves all list-surface display fields.
 */
export function runListSummaryRow(run: Run): RunListRow {
  const { rest } = stripDetailOnlyRunFields(run);
  /* eslint-disable @typescript-eslint/no-unused-vars */
  const {
    taskNote,
    liveRecipeContext,
    reviewContext,
    reviewQaContract,
    harnessProfile,
    executionTemplate,
    qaAfterReview,
    prWork,
    prPublications,
    ciWatchState,
    reviewPublication,
    repeatReviewContext,
    ...slimRest
  } = rest;
  /* eslint-enable @typescript-eslint/no-unused-vars */

  const {
    subtasks: _s,
    checklistTiming: _ct,
    runnerSessionArchives: _rsa,
    ...metrics
  } = run.metrics;
  const visualPair = firstRunEvidenceVisualPair(runEvidenceArtifacts(run));
  const preferredPairPaths = new Set(visualPair ? [visualPair[0].path, visualPair[1].path] : []);
  const keptVisualPaths = new Set<string>();
  const steps = run.steps.map(({ inputs, outputs, detail, ...step }) => {
    const slim = summaryStepOutputs(outputs, keptVisualPaths, preferredPairPaths);
    const detailMax =
      step.status === 'done' || step.status === 'skipped'
        ? SUMMARY_DONE_DETAIL_MAX_CHARS
        : SUMMARY_TEXT_MAX_CHARS;
    const lost =
      inputs !== undefined ||
      stepOutputsLost(outputs, slim) ||
      (detail !== undefined && detail.length > detailMax);
    return {
      ...step,
      ...(detail !== undefined ? { detail: capText(detail, detailMax) } : {}),
      ...(slim !== undefined ? { outputs: slim } : {}),
      ...(lost ? { outputsTrimmed: true as const } : {}),
    };
  });
  const decisions = run.decisions.map(summaryRunDecision);
  const engineState = summaryEngineState(run);
  const ticketData = summaryTicketData(run.ticketData);
  const agentContexts = summaryAgentContexts(run.agentContexts);
  const reviewResult = run.reviewResult
    ? {
        recommendation: run.reviewResult.recommendation,
        ...(run.reviewResult.session ? { session: run.reviewResult.session } : {}),
      }
    : undefined;
  const reviewWorkspaceSubject = run.reviewWorkspaceSubject
    ? {
        repository: run.reviewWorkspaceSubject.repository,
        repositoryUrl: run.reviewWorkspaceSubject.repositoryUrl,
        headSha: run.reviewWorkspaceSubject.headSha,
        baseSha: run.reviewWorkspaceSubject.baseSha,
        branch: run.reviewWorkspaceSubject.branch,
        title: run.reviewWorkspaceSubject.title,
        capturedAt: run.reviewWorkspaceSubject.capturedAt,
      }
    : undefined;
  const output = summaryRunOutputWithPair(run, keptVisualPaths, visualPair);

  const slimPrWork = summaryPrWork(prWork);
  const slimPrPublications = prPublications?.length
    ? prPublications.map(({ pr, publishedAt }) => ({
        pr: { host: pr.host, repo: pr.repo, number: pr.number },
        publishedAt,
      }))
    : undefined;

  const row: RunListRow = {
    ...slimRest,
    ...(harnessProfile ? { harnessProfile: { id: harnessProfile.id } } : {}),
    ...(slimPrWork ? { prWork: slimPrWork } : {}),
    ...(slimPrPublications ? { prPublications: slimPrPublications } : {}),
    ...(ciWatchState?.lastProgressAt
      ? { ciWatchState: { ...ciWatchState, lastProgressAt: ciWatchState.lastProgressAt } }
      : {}),
    ...(reviewPublication
      ? {
          reviewPublication: {
            ...(reviewPublication.direct ? { direct: reviewPublication.direct } : {}),
            ...(reviewPublication.gate ? { gate: reviewPublication.gate } : {}),
            ...(reviewPublication.receipt ? { receipt: reviewPublication.receipt } : {}),
            ...(reviewPublication.error
              ? { error: capText(reviewPublication.error, SUMMARY_TEXT_MAX_CHARS) }
              : {}),
            checkedAt: reviewPublication.checkedAt,
          },
        }
      : {}),
    ...(repeatReviewContext
      ? {
          repeatReviewContext: {
            ...repeatReviewContext,
            priorGenerations: [],
          },
        }
      : {}),
    ...(output !== undefined ? { output } : {}),
    steps,
    decisions,
    ...(engineState !== undefined ? { engineState } : {}),
    ...(agentContexts !== undefined ? { agentContexts } : {}),
    metrics,
    ...(ticketData !== undefined ? { ticketData } : {}),
    ...(reviewResult !== undefined ? { reviewResult } : {}),
    ...(reviewWorkspaceSubject !== undefined ? { reviewWorkspaceSubject } : {}),
    detailTrimmed: true,
    evidenceSummary: summarizeRunEvidence(run),
  };
  return isSettledListStatus(run.status) ? settledSummaryRow(row) : row;
}

/**
 * Compact `PendingDecision` projection for `decision.list({ view: 'summary' })`.
 * Strips heavy payload blobs (`prPackage`, `reviewMd`, `lineComments`, `workerReport`,
 * `gateSummary`, `recipeJson`, `inputSnapshot`, `currentDescription`) and `context.checkSnapshot`
 * while preserving every field inbox/TUI cards read.
 */
export function decisionListSummaryItem(decision: PendingDecision): PendingDecision {
  const trimmed = trimDecisionForList(decision);
  const kept = summaryDecisionPayload(trimmed.payload);
  const trimmedKeys = [
    ...(trimmed.payloadTrimmed ?? []),
    ...Object.keys(trimmed.payload ?? {}).filter((key) => kept && !(key in kept)),
  ];
  return {
    ...decision,
    description: capText(decision.description, SUMMARY_TEXT_MAX_CHARS),
    ...(trimmed.context !== undefined ? { context: trimmed.context } : {}),
    ...(kept !== undefined ? { payload: kept as RunDecisionPayload } : {}),
    ...(trimmedKeys.length > 0 ? { payloadTrimmed: trimmedKeys } : {}),
  };
}
