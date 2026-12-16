import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import type { Command } from 'commander';

import {
  type AgentRole,
  APPROVE_PUBLISH_UNRESOLVED_ACTION,
  assertFreshReviewChainSelection,
  assertPRReviewOptions,
  ATTEST_BEFORE_ATTEMPT_ACTION,
  buildRunDecisionActionRequest,
  buildRunResolveDecisionParams,
  CONFIRM_VISUAL_CLAIM_ACTION,
  deriveRunLifecycleView,
  DISPATCHABLE_AGENT_ROLES,
  type DispatchQueueAddResult,
  type EventFrame,
  evidenceAttestationAvailable,
  failedRunCancelEffects,
  type HumanGrade,
  isAllowedRunDecisionAction,
  isHeldForResultDecision,
  isPrerequisiteGatePayload,
  isRecord,
  isReviewMode,
  MARK_CLAIM_UNTESTABLE_ACTION,
  Methods,
  observedReviewSessionContinuity,
  pendingResultDecision,
  publicationApprovalReasonFields,
  qaDispatchMode,
  REJECT_VISUAL_CLAIM_ACTION,
  type ResultDecisionPayload,
  type ReviewChainEntry,
  reviewChainForRun,
  type ReviewMode,
  reviewPublicationPolicyForRun,
  type ReviewRequestContext,
  reviewRoundBudgetLabel,
  type ReviewSequence,
  type Run,
  type RunAdoptPublishedPrParams,
  type RunAdoptPublishedPrResult,
  type RunCancelEffect,
  type RunCreateParams,
  type RunDecision,
  type RunExtendReviewBudgetResult,
  type RunGetGradeResult,
  type RunGradeResult,
  type RunListRow,
  type RunPauseResult,
  type RunRecipeRunsForRunResult,
  type RunResumeResult,
  type RunSessionCommandResult,
  runStepExecutionMs,
  runStepQueuedMs,
  validVisualJudgmentReason,
  visibleInteractiveHandoffActions,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import {
  parseReviewRequestContext,
  parseReviewSelection,
  parseReviewSequence,
  ReviewDispatchViewModel,
  reviewFallbackLine,
  reviewLineagesForRun,
} from '@farmslot/review-dispatch';

import { bold, cyan, green } from '../colors.js';
import { type CommandContext, resolveContext } from '../context.js';
import { createEmitter, okEnvelope } from '../envelope.js';
import { GatewayRpcError } from '../gateway-client.js';
import { withProgress, withStreamProgress } from '../progress.js';
import { collectRunCreatePlan } from '../wizard/run-create-wizard.js';

import { dispatchBacklogItem, resolveItem } from './backlog.js';
import { registerRunOperatorExitCommands } from './run-operator-exits.js';
import { watchRunLifecycle } from './run-watch.js';

export function assertRunGateActionAvailable(
  decision: NonNullable<Run['decisions']>[number],
  actionId: string,
): void {
  const resultAction =
    decision.payload?.kind === 'result-decision'
      ? decision.payload.actions.find((action) => action.id === actionId)
      : undefined;
  if (resultAction && !resultAction.available)
    throw Object.assign(
      new Error(`Action ${actionId} is unavailable: ${resultAction.unavailableReason ?? ''}`),
      { code: 'GATE_ACTION_UNAVAILABLE' },
    );
  if (isAllowedRunDecisionAction(decision, actionId)) return;
  const available = visibleInteractiveHandoffActions(decision).map((action) => action.id);
  throw Object.assign(
    new Error(
      `Action ${actionId} is not available for decision ${decision.id}.` +
        (available.length ? ` Available actions: ${available.join(', ')}.` : ''),
    ),
    {
      code: 'GATE_ACTION_UNAVAILABLE',
      userAction: 'List current actions with `farmslot run gate <runId>`.',
    },
  );
}

export interface RunGateCliOptions {
  action?: string;
  reason?: string;
  attestEvidence?: boolean;
  claim?: string;
  recipeRun?: string;
  judgmentKind?: import('@farmslot/protocol').RecipeVisualJudgmentKind;
  decision?: string;
  runner?: string;
  model?: string;
  effort?: string;
  reviewMode?: string;
  reviewSequence?: string;
  reviewContext?: string;
  slot?: string;
}

export function buildRunGateParams(
  run: Run,
  decision: RunDecision,
  actionId: string,
  options: RunGateCliOptions,
) {
  let selectionData: Record<string, unknown> | undefined;
  if (actionId === 'request-review') {
    // The first row preselects its runner's latest available lineage in WARM (ADR-063 Amendment 5).
    const model = new ReviewDispatchViewModel({
      context: {
        allowedActions: ['request-review'],
        allowSequence: true,
        reviewLineages: reviewLineagesForRun(run),
        ...(decision.payload?.kind === 'ready' && decision.payload.reviewLineageOptions
          ? { lineageOptions: decision.payload.reviewLineageOptions }
          : {}),
        ...(options.reviewContext
          ? { reviewContext: parseReviewRequestContext(JSON.parse(options.reviewContext)) }
          : {}),
      },
      ...(options.runner
        ? { sequence: [{ runner: options.runner, model: null, effort: null, mode: 'cold' }] }
        : {}),
    });
    if (
      options.runner &&
      !options.reviewContext &&
      decision.payload?.kind === 'ready' &&
      decision.payload.reviewLineageOptions &&
      model.rows[0].context
    )
      model.setMode(model.rows[0].id, 'warm');
    // Apply explicit COLD before submission validates retained WARM availability.
    model.setSequence([
      parseReviewSelection({
        ...model.rows[0].selection,
        ...(options.model ? { model: options.model } : {}),
        ...(options.effort ? { effort: options.effort } : {}),
        ...(options.reviewMode ? { mode: options.reviewMode } : {}),
      }),
      ...(options.reviewSequence
        ? parseReviewSequence(JSON.parse(options.reviewSequence), { allowEmpty: true })
        : []),
    ]);
    selectionData = { reviewRequest: model.toRequestPayload() };
  } else if (
    options.runner ||
    options.model ||
    options.effort ||
    options.reviewMode ||
    options.reviewSequence ||
    options.reviewContext
  ) {
    throw new Error('Review selection options require --action request-review');
  }
  // The gateway binds a picked slot from selectionData; a slot picker without one fails the run.
  const slotPicker = decision.payload?.kind === 'slot_picker' ? decision.payload : undefined;
  if (actionId === 'pick' && slotPicker && !options.slot?.trim())
    throw new Error(
      `Picking a slot requires --slot <id>. Candidates: ${slotPicker.candidates.map((c) => c.slotId).join(', ') || 'none'}.`,
    );
  if (options.slot?.trim()) {
    if (actionId !== 'pick') throw new Error('--slot requires --action pick');
    selectionData = { slotId: options.slot.trim() };
  }
  // A result decision and accepting review findings take a written reason of their own
  // (ADR-065 Amendments 7 and 8); the shared builder binds the findings shown.
  if (actionId === APPROVE_PUBLISH_UNRESOLVED_ACTION && !options.reason?.trim())
    throw new Error('Accepting review findings requires --reason.');
  if (options.attestEvidence && actionId !== APPROVE_PUBLISH_UNRESOLVED_ACTION)
    throw new Error('--attest-evidence requires --action approve-publish-unresolved.');
  if (
    actionId === APPROVE_PUBLISH_UNRESOLVED_ACTION &&
    evidenceAttestationAvailable(
      decision.payload?.kind === 'ready' ? decision.payload.gateReadiness : undefined,
      actionId,
    ) &&
    !options.attestEvidence
  )
    throw new Error('Combined approval requires explicit --attest-evidence and --reason.');
  if (
    decision.payload?.kind === 'result-decision' ||
    actionId === APPROVE_PUBLISH_UNRESOLVED_ACTION
  )
    return buildRunResolveDecisionParams({
      runId: run.id,
      decision,
      actionId,
      selectionData,
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
      ...(options.attestEvidence
        ? publicationApprovalReasonFields(actionId, options.reason ?? '', true)
        : {}),
    });
  return buildRunResolveDecisionParams({
    runId: run.id,
    decision,
    actionId,
    selectionData,
    ...(options.reason !== undefined ? { evidenceAttestationReason: options.reason } : {}),
  });
}

/** The lines `farmslot run gate` prints for a held run's result decision. */
export function formatResultDecision(payload: ResultDecisionPayload): string[] {
  const lines = [`  ${payload.reason}`];
  for (const finding of payload.findings ?? [])
    lines.push(
      `  ${finding.file}${finding.line ? `:${finding.line}` : ''}  ${finding.description}`,
    );
  for (const reason of payload.refusal?.reasons ?? []) lines.push(`  ${reason.message}`);
  // A refused publish package lists no prerequisites, only why.
  if (
    payload.refusal &&
    !payload.refusal.reasons.length &&
    payload.refusal.message !== payload.reason
  )
    lines.push(`  ${payload.refusal.message}`);
  lines.push(
    'headSha' in payload.delivered
      ? `  Delivered ${[payload.delivered.branch, payload.delivered.headSha.slice(0, 12)].filter(Boolean).join(' @ ')}`
      : `  Delivered ${payload.delivered.reportPath}`,
  );
  for (const action of payload.actions)
    lines.push(
      `  - ${action.id}${action.available ? '' : `  (unavailable: ${action.unavailableReason ?? 'not offered'})`}${action.requiresReason ? '  --reason required' : ''}`,
    );
  return lines;
}

export function buildReviewChainResult(run: Run): { chain: ReviewChainEntry[] } {
  return { chain: reviewChainForRun(run) };
}

/**
 * `run list` rows. A long status, such as a blocked run's reason, is clamped
 * so the columns stay aligned.
 */
export function formatRunListLines(runs: readonly RunListRow[]): string[] {
  const rows = runs.map((r) => {
    const label = deriveRunLifecycleView(r).activityLabel ?? r.status;
    return { r, label: label.length > 40 ? `${label.slice(0, 39)}…` : label };
  });
  const width = Math.max(14, ...rows.map(({ label }) => label.length));
  return rows.map(
    ({ r, label }) =>
      `${String(r.id).slice(0, 8)}  ${label.padEnd(width)} ${String(r.flowType ?? '-').padEnd(12)} ${String(r.ticketOrPr ?? '-')}`,
  );
}

export function formatReviewChainLine(entry: ReviewChainEntry): string {
  return `G${entry.generation} ${entry.runId.slice(0, 8)}  ${entry.baseSha?.slice(0, 7) ?? '-'} -> ${entry.headSha?.slice(0, 7) ?? 'pending'}  ${entry.mode}/${entry.validationDepth}  ${entry.verdict}  ${entry.unresolvedCount == null ? 'unresolved pending' : `${entry.unresolvedCount} unresolved`}  ${observedReviewSessionContinuity(entry)}`;
}

function createRunWithEvents(
  ctx: CommandContext,
  emit: ReturnType<typeof createEmitter>,
  params: Record<string, unknown>,
): Promise<{ run: Run }> {
  return withStreamProgress(
    'Creating run',
    (onData) =>
      ctx.client.callWithEvents<{ run: Run }>(
        params.transport === 'native' ? Methods.RUN_CREATE_NATIVE : Methods.RUN_CREATE,
        params,
        (event: EventFrame) => {
          const payload = event.payload;
          if (payload && typeof payload === 'object' && 'data' in payload) {
            const data = payload.data;
            if (typeof data === 'string') onData(data);
          }
        },
      ),
    !emit.machine,
  );
}

/** The run.create pipeline shared by the flag path and the wizard entry points. */
export async function executeRunCreate(
  ctx: CommandContext,
  emit: ReturnType<typeof createEmitter>,
  opts: RunCreateCliOptions,
): Promise<void> {
  const params = buildRunCreateParams(opts);
  let result: { run: Run };
  try {
    result = await createRunWithEvents(ctx, emit, params);
  } catch (error) {
    // A full review machine is a wait, not a refusal: the gateway queue starts it once a slot frees.
    if (
      !(error instanceof GatewayRpcError) ||
      error.code !== 'REVIEW_WORKSPACE_CAPACITY' ||
      params.flowType !== 'review-pr'
    )
      throw error;
    const queued = await ctx.client.call<DispatchQueueAddResult>(
      Methods.DISPATCH_QUEUE_ADD,
      params,
    );
    if (emit.machine) emit.ok({ queued: queued.item, reason: error.message });
    else
      ctx.output.write(
        `${error.message}; ${green('queued')} ${bold(queued.item.id.slice(0, 8))} to start when a review slot frees\n`,
      );
    return;
  }
  if (emit.machine) {
    emit.ok(result);
  } else {
    ctx.output.write(
      `${green('Run created')} ${bold(result.run.id.slice(0, 8))} for ${bold(
        result.run.reviewWorkspaceTarget
          ? `workspace on ${result.run.reviewWorkspaceTarget.machine}`
          : result.run.slotId || '(slot pending)',
      )} (${result.run.flowType})\n`,
    );
    const publication = reviewPublicationPolicyForRun(result.run);
    if (publication)
      ctx.output.write(
        `Publication: ${publication.enabled ? `PR review as ${publication.account!.login}` : 'Farmslot results only'} · ${publication.source}\n`,
      );
  }
}

/**
 * Guided TTY path for a missing input source. Returns true when the wizard
 * fully handled the invocation (backlog dispatch or operator cancel); false
 * when it collected ticket-route options and the normal create path should
 * continue with them.
 */
export async function runWizardDispatch(
  ctx: CommandContext,
  opts: RunCreateCliOptions,
): Promise<boolean> {
  const plan = await collectRunCreatePlan(ctx.client);
  if (!plan) return true; // operator cancelled — exit 0, nothing dispatched
  if (plan.kind === 'backlog') {
    if (opts.freshReviewChain)
      throw new Error(
        '--fresh-review-chain applies to a new ticket review-pr request, not a backlog dispatch.',
      );
    // A backlog dispatch carries the item's own policies; the flag would be dropped silently.
    if (opts.pipelineReview === false)
      throw new Error('--no-pipeline-review applies to a ticket run, not a backlog dispatch.');
    const item = await resolveItem(ctx, plan.backlogRef ?? plan.backlogItemId ?? '');
    await dispatchBacklogItem(ctx, item, (promoted) => {
      ctx.output.write(`Promoted ${promoted.sourceRef ?? promoted.id} to ready\n`);
    });
    ctx.output.write(
      `${green('Dispatch requested')} for ${bold(item.sourceRef ?? item.id)} — watch with \`farmslot fleet status\` / \`farmslot run list\`\n`,
    );
    return true;
  }
  // Overwrite unconditionally: a stray pre-set flag (e.g. --slot without a
  // source) must not survive a wizard choice that contradicts it.
  opts.project = plan.project;
  opts.flowType = plan.flowType;
  opts.ticket = plan.ticket;
  opts.slot = plan.slotId;
  return false;
}

// Map task subdirectory names to FlowType values.
const SUBDIR_TO_FLOW: Record<string, string> = {
  fix: 'fix-bug',
  feat: 'dev',
  review: 'review-pr',
  dev: 'dev',
  'pr-complete': 'pr-complete',
  'update-branch': 'update-branch',
};

function farmslotRoot(): string {
  return currentFarmPaths('gateway').code.checkout;
}

function resolveReadableTaskFile(taskFile: string): string {
  if (path.isAbsolute(taskFile)) return taskFile;
  const cwdPath = path.resolve(taskFile);
  if (existsSync(cwdPath)) return cwdPath;
  const rootPath = path.join(farmslotRoot(), taskFile);
  if (existsSync(rootPath)) return rootPath;
  return taskFile;
}

function readTaskJson(taskFile: string, relativePath: string): Record<string, unknown> | null {
  const jsonPath = path.join(path.dirname(taskFile), relativePath);
  if (!existsSync(jsonPath)) return null;
  try {
    return JSON.parse(readFileSync(jsonPath, 'utf-8')) as Record<string, unknown>;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid task metadata ${jsonPath}: ${detail}`);
  }
}

function taskRelativePathFromSegments(taskFile: string, normalized: string): string {
  const parts = normalized.split('/').filter(Boolean);
  const start = parts.length - 6;
  if (start >= 0 && parts[start] === 'projects' && parts[start + 2] === 'tasks') {
    return parts.slice(start).join('/');
  }
  throw new Error(
    `Cannot parse task path — expected "projects/<name>/tasks/<flow>/<id>/TASK.md": ${taskFile}`,
  );
}

/**
 * Parse a task file path to extract project, flowType, and ticketOrPr.
 * Expected path structure: projects/<project>/tasks/<flow>/<ticket-folder>/TASK.md
 */
export function parseTaskPath(taskFile: string): {
  project: string;
  flowType: string;
  ticketOrPr: string;
  relativePath: string;
} {
  const resolvedTaskFile = resolveReadableTaskFile(taskFile);
  const normalized = resolvedTaskFile.replace(/\\/g, '/');
  const relative = taskRelativePathFromSegments(taskFile, normalized);
  const parts = relative.split('/');
  if (parts.length < 6 || parts[0] !== 'projects' || parts[2] !== 'tasks') {
    throw new Error(
      `Cannot parse task path — expected "projects/<name>/tasks/<flow>/<id>/TASK.md": ${taskFile}`,
    );
  }

  const project = parts[1];
  const flowSubdir = parts[3];
  const ticketFolder = parts[4];
  // handoff.json is the task record; the pre-0.9 provenance file is read as a fallback.
  const handoff = readTaskJson(resolvedTaskFile, 'inputs/handoff.json');
  const provenance =
    typeof handoff?.flow === 'string'
      ? null
      : readTaskJson(resolvedTaskFile, 'inputs/template-provenance.json');
  const ticketData = readTaskJson(resolvedTaskFile, 'inputs/bug-input.json');
  const flowType =
    typeof handoff?.flow === 'string'
      ? handoff.flow
      : typeof provenance?.flowType === 'string'
        ? provenance.flowType
        : SUBDIR_TO_FLOW[flowSubdir] || flowSubdir;
  const ticketOrPr =
    typeof ticketData?.githubIssue === 'string'
      ? ticketData.githubIssue
      : typeof ticketData?.jiraKey === 'string'
        ? ticketData.jiraKey
        : typeof (handoff?.task as Record<string, unknown> | undefined)?.ticket === 'string'
          ? (handoff!.task as Record<string, string>).ticket
          : ticketFolder.split('-').slice(0, 2).join('-').toUpperCase();

  return { project, flowType, ticketOrPr, relativePath: relative };
}

export interface RunCreateCliOptions {
  freshReviewChain?: boolean;
  publishReview?: boolean;
  reviewTeam?: string;
  team?: string;
  project?: string;
  flowType?: string;
  ticket?: string;
  task?: string;
  taskNote?: string;
  slot?: string;
  reviewMachine?: string;
  qaMode?: string;
  priorQaRun?: string;
  qaProfile?: string;
  qaInputs?: string;
  effort?: string;
  reviewMode?: string;
  reviewSequence?: string;
  reviewContext?: string;
  reviewSequenceContext?: string;
  skipPrepare?: boolean;
  prepareProfile?: string;
  mode?: string;
  runner?: string;
  harnessProfile?: string;
  transport?: string;
  model?: string;
  app?: string;
  domain?: string;
  executionTemplate?: string;
  skillsSourceOverride?: string;
  skillsRef?: string;
  familyId?: string;
  parentRunId?: string;
  familyRootTicketOrPr?: string;
  lane?: string;
  variant?: string;
  scriptedScenario?: string;
  scriptedStepDelayMs?: string;
  scriptedCommandRef?: string;
  scriptedTimeoutMs?: string;
  pressureMachine?: string;
  pressureGeneration?: string;
  pressureOverrideReason?: string;
  /** `--no-pipeline-review` sets this false. */
  pipelineReview?: boolean;
}

export const NO_PIPELINE_REVIEW_OPTION =
  'Artifact-only dev or fix-bug run: close on the retained output with no pipeline review';

/** `--no-pipeline-review`: an artifact-only run that closes on its retained output, unreviewed. */
export function buildValidationRunParams(opts: {
  pipelineReview?: boolean;
}): Record<string, unknown> {
  return opts.pipelineReview === false
    ? { completionPolicy: 'artifact-only', pipelineReview: 'none' }
    : {};
}

function optionalPositiveInteger(value: string | undefined, field: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0)
    throw new Error(`${field} must be a positive integer`);
  return parsed;
}

function optionalNonNegativeInteger(value: string | undefined, field: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0)
    throw new Error(`${field} must be a non-negative integer`);
  return parsed;
}

function buildScriptedConfig(opts: RunCreateCliOptions): Record<string, unknown> | undefined {
  if (opts.scriptedScenario && opts.scriptedCommandRef) {
    throw new Error('Use either --scripted-scenario or --scripted-command-ref, not both.');
  }
  if (opts.scriptedScenario) {
    return {
      mode: 'scenario',
      scenario: opts.scriptedScenario,
      stepDelayMs: optionalNonNegativeInteger(opts.scriptedStepDelayMs, '--scripted-step-delay-ms'),
    };
  }
  if (opts.scriptedCommandRef) {
    return {
      mode: 'command',
      commandRef: opts.scriptedCommandRef,
      timeoutMs: optionalPositiveInteger(opts.scriptedTimeoutMs, '--scripted-timeout-ms'),
    };
  }
  return undefined;
}

/**
 * Backend-decision pass-through only: the pair --pressure-machine +
 * --pressure-generation echoes the decision the gateway printed at preview
 * time (preview identity). Adding --pressure-override-reason turns the same
 * pair into a deliberate one-dispatch override. The CLI computes nothing.
 */
function buildPressureAdmissionParams(opts: RunCreateCliOptions): Record<string, unknown> {
  const machine = opts.pressureMachine?.trim();
  const generation = opts.pressureGeneration?.trim();
  const overrideReason = opts.pressureOverrideReason?.trim();
  if (!machine && !generation && !overrideReason) return {};
  if (!machine || !generation) {
    throw new Error(
      'Pressure options require both --pressure-machine and --pressure-generation (copy them from `farmslot dispatch preview`).',
    );
  }
  if (overrideReason) {
    return {
      pressureOverride: { machine, pressureGeneration: generation, reason: overrideReason },
    };
  }
  return { pressureAdmissionRef: { machine, pressureGeneration: generation } };
}

/** Typed flags share the same wire placement as preview and direct run creation. */
export function buildReviewDispatchParams(
  opts: Pick<
    RunCreateCliOptions,
    | 'slot'
    | 'reviewMachine'
    | 'freshReviewChain'
    | 'flowType'
    | 'reviewMode'
    | 'reviewSequence'
    | 'reviewContext'
    | 'reviewSequenceContext'
  >,
) {
  if (opts.reviewMachine && opts.slot)
    throw new Error('--review-machine cannot be combined with --slot');
  if (opts.reviewMode !== undefined && !isReviewMode(opts.reviewMode))
    throw new Error('--review-mode must be warm or cold');
  let reviewSequence: ReviewSequence | undefined;
  if (opts.reviewSequence !== undefined) {
    let value: unknown;
    try {
      value = JSON.parse(opts.reviewSequence);
    } catch {
      throw new Error('--review-sequence must be a valid JSON array');
    }
    reviewSequence = parseReviewSequence(value);
  }
  let reviewContext: ReviewRequestContext | undefined;
  if (opts.reviewContext !== undefined) {
    let value: unknown;
    try {
      value = JSON.parse(opts.reviewContext);
    } catch {
      throw new Error('--review-context must be valid JSON');
    }
    reviewContext = parseReviewRequestContext(value, 1);
  }
  if (opts.freshReviewChain) {
    if (opts.flowType !== 'review-pr')
      throw new Error('--fresh-review-chain requires --flow-type review-pr');
    reviewContext = {
      freshChain: true,
      reviewLineages: reviewContext?.reviewLineages ?? [null],
    };
    assertFreshReviewChainSelection({ ...reviewContext, mode: opts.reviewMode });
  }
  let reviewSequenceContext: ReviewRequestContext | undefined;
  if (opts.reviewSequenceContext !== undefined) {
    if (!reviewSequence) throw new Error('--review-sequence-context requires --review-sequence');
    let value: unknown;
    try {
      value = JSON.parse(opts.reviewSequenceContext);
    } catch {
      throw new Error('--review-sequence-context must be valid JSON');
    }
    reviewSequenceContext = parseReviewRequestContext(value, reviewSequence.length);
    if (reviewSequenceContext.freshChain)
      throw new Error('--fresh-review-chain applies to the primary review-pr request only');
  }
  return {
    ...(opts.reviewMachine ? { reviewWorkspaceTarget: { machine: opts.reviewMachine } } : {}),
    ...(opts.freshReviewChain
      ? { reviewMode: 'cold' as const }
      : opts.reviewMode !== undefined
        ? { reviewMode: opts.reviewMode as ReviewMode }
        : {}),
    ...(reviewSequence ? { reviewSequence } : {}),
    ...(reviewContext ? { reviewContext } : {}),
    ...(reviewSequenceContext ? { reviewSequenceContext } : {}),
  };
}

export function addQaOptions(command: Command) {
  return command
    .option(
      '--qa-profile <id>',
      'Farm-owned QA profile for --flow-type qa (otherwise farm default)',
    )
    .option('--qa-inputs <json>', 'JSON object of skill inputs for --flow-type qa')
    .option('--qa-mode <cold|warm>', 'Cold QA or warm QA with retained drafts')
    .option('--prior-qa-run <runId>', 'Select a prior QA run (implies warm QA)');
}

/** Farm selection stays on the gateway; the CLI validates and forwards explicit QA inputs. */
export function buildQaDispatchParams(
  opts: Pick<
    RunCreateCliOptions,
    'flowType' | 'qaProfile' | 'qaInputs' | 'reviewMachine' | 'qaMode' | 'priorQaRun'
  >,
): Pick<RunCreateParams, 'qaProfileId' | 'qaInputs' | 'qaMode' | 'priorQaRunId'> {
  const qaMode = qaDispatchMode({ ...opts, priorQaRunId: opts.priorQaRun });
  if (opts.flowType !== 'qa') {
    if (opts.qaProfile !== undefined || opts.qaInputs !== undefined)
      throw new Error('--qa-profile and --qa-inputs require explicit --flow-type qa');
    return {};
  }
  if (opts.reviewMachine)
    throw new Error('--review-machine selects a static review workspace; QA uses a runtime slot');
  let inputs: unknown;
  if (opts.qaInputs !== undefined) {
    try {
      inputs = JSON.parse(opts.qaInputs, (_key, value: unknown) => {
        if (typeof value === 'number' && !Number.isFinite(value))
          throw new Error('numbers must be finite');
        return value;
      });
    } catch (error) {
      throw new Error(`--qa-inputs must be a valid JSON object: ${(error as Error).message}`);
    }
  }
  // Reuse the protocol's QA field validation without selecting a farm preset here.
  // This validation envelope carries QA fields, not a reviewer-session request.
  const review: unknown = {
    mode: 'cold',
    workflow: 'qa',
    ...(opts.qaProfile !== undefined ? { qaProfileId: opts.qaProfile } : {}),
    ...(opts.qaInputs !== undefined ? { qaInputs: inputs } : {}),
  };
  assertPRReviewOptions(review);
  return {
    ...(qaMode ? { qaMode } : {}),
    ...(opts.priorQaRun ? { priorQaRunId: opts.priorQaRun } : {}),
    ...(review.qaProfileId !== undefined ? { qaProfileId: review.qaProfileId } : {}),
    ...(review.qaInputs !== undefined ? { qaInputs: review.qaInputs } : {}),
  };
}

export function buildRunCreateParams(opts: RunCreateCliOptions): Record<string, unknown> {
  if (opts.reviewTeam && opts.team && opts.reviewTeam !== opts.team)
    throw new Error('--team and --review-team disagree');
  if (opts.transport !== undefined && opts.transport !== 'native' && opts.transport !== 'tmux')
    throw new Error('--transport must be native or tmux');
  if (opts.ticket && opts.task) {
    throw new Error('Use either --ticket or --task, not both.');
  }
  if (opts.task && opts.taskNote?.trim()) {
    throw new Error(
      '--task-note applies to a generated TASK.md. Omit --task, or write the note into that file.',
    );
  }
  if (!opts.ticket && !opts.task) {
    throw new Error('Provide --ticket <jira-or-github-ref> or --task <TASK.md>.');
  }

  const scripted = buildScriptedConfig(opts);

  const base = {
    slotId: opts.slot || undefined,
    ...buildReviewDispatchParams(opts),
    ...(opts.publishReview === undefined ? {} : { publishReview: opts.publishReview }),
    ...((opts.reviewTeam ?? opts.team) ? { reviewTeamId: opts.reviewTeam ?? opts.team } : {}),
    ...buildQaDispatchParams(opts),
    ...(opts.effort ? { effort: opts.effort } : {}),
    skipPrepare: opts.skipPrepare || undefined,
    prepareProfile: opts.prepareProfile || undefined,
    mode: opts.mode || undefined,
    runner: opts.runner || undefined,
    ...(opts.harnessProfile?.trim() ? { harnessProfile: opts.harnessProfile.trim() } : {}),
    ...(opts.transport ? { transport: opts.transport } : {}),
    model: opts.model || undefined,
    ...(scripted ? { scripted } : {}),
    app: opts.app || undefined,
    ...(opts.domain ? { domain: opts.domain } : {}),
    ...(opts.taskNote?.trim() ? { taskNote: opts.taskNote.trim() } : {}),
    ...(opts.executionTemplate ? { executionTemplateId: opts.executionTemplate } : {}),
    ...(opts.skillsSourceOverride ? { skillsSourceOverride: opts.skillsSourceOverride } : {}),
    ...(opts.skillsRef ? { skillsRef: opts.skillsRef } : {}),
    familyId: opts.familyId || undefined,
    parentRunId: opts.parentRunId || undefined,
    familyRootTicketOrPr: opts.familyRootTicketOrPr || undefined,
    lane: opts.lane || undefined,
    variant: opts.variant || undefined,
    ...buildPressureAdmissionParams(opts),
    ...buildValidationRunParams(opts),
  };

  if (opts.task) {
    const taskFile = path.resolve(opts.task);
    const parsed = parseTaskPath(taskFile);
    const mode = readTaskJson(taskFile, 'inputs/worker-terminal-contract.json')?.mode;
    return {
      ...base,
      ...(!opts.mode && ['interactive', 'autonomous', 'validation'].includes(String(mode))
        ? { mode }
        : {}),
      flowType: opts.flowType || parsed.flowType,
      project: opts.project || parsed.project,
      ticketOrPr: parsed.ticketOrPr,
      taskFile,
    };
  }

  if (!opts.project) throw new Error('--project is required with --ticket.');
  if (!opts.flowType) throw new Error('--flow-type is required with --ticket.');

  return {
    ...base,
    flowType: opts.flowType,
    project: opts.project,
    ticketOrPr: opts.ticket,
  };
}

/** Reject an unknown --role before it reaches the gateway. */
export function parseAgentRole(raw: string | undefined): AgentRole | undefined {
  if (raw == null || raw.trim() === '') return undefined;
  const role = raw.trim();
  if (!(DISPATCHABLE_AGENT_ROLES as readonly string[]).includes(role)) {
    throw Object.assign(new Error(`Invalid --role '${role}'.`), {
      code: 'RUN_SESSION_INVALID_ROLE',
      userAction: `Pass one of: ${DISPATCHABLE_AGENT_ROLES.join(', ')}.`,
    });
  }
  return role as AgentRole;
}

/**
 * Human output for `run session`. The reopen and attach commands each get their
 * own line with nothing else on it, so an operator can select and paste one.
 */
export function formatRunSessionLines(result: RunSessionCommandResult): string[] {
  if (!result.supported) {
    return [
      `No reopen command for role ${result.role ?? 'unknown'}: ${result.reason}`,
      result.detail,
    ];
  }
  return [
    `${result.runner}/${result.model ?? 'unknown'}  role=${result.role}  context=${result.contextId}  slot=${result.slotId}  session=${result.sessionId}  liveness=${result.liveness}`,
    result.reopenCommand,
    ...(result.attachCommand ? [result.attachCommand] : []),
  ];
}

function formatSpan(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`;
}

/** Human output for `run get`: per step, the time it queued, the time it ran and its last progress. */
export function formatRunStepTimingLines(run: Run, nowMs = Date.now()): string[] {
  return run.steps.flatMap((step) => {
    const queuedMs = runStepQueuedMs(step, nowMs);
    const executionMs = runStepExecutionMs(run, step, nowMs);
    const parts = [
      ...(queuedMs ? [`queued ${formatSpan(queuedMs)}`] : []),
      ...(executionMs !== undefined ? [`ran ${formatSpan(executionMs)}`] : []),
      ...(step.lastProgressAt
        ? [`last progress ${formatSpan(Math.max(0, nowMs - Date.parse(step.lastProgressAt)))} ago`]
        : []),
    ];
    return parts.length > 0 ? [`${step.name}: ${parts.join(' · ')}`] : [];
  });
}

export function registerRunCommand(program: Command): void {
  const run = program.command('run').description('Run lifecycle operations');

  run
    .command('adopt <runId>')
    .description('Register a verified external recovery of the saved worker conversation')
    .requiredOption('--tmux <session>', 'Existing tmux session holding the resumed worker')
    .option(
      '--confirm-stopped',
      'Confirm legacy native descendants are stopped after checking them',
    )
    .action(
      async (runId: string, opts: { tmux: string; confirmStopped?: boolean }, cmd: Command) => {
        const { client, output } = resolveContext(cmd);
        const emit = createEmitter(output, cmd);
        try {
          const result = await client.call<{ run: Run }>(Methods.RUN_ADOPT, {
            runId,
            tmux: opts.tmux,
            ...(opts.confirmStopped ? { confirmStopped: true } : {}),
          });
          if (emit.machine) emit.ok(result);
          else output.write(`Adopted worker for ${runId}; status=${result.run.status}\n`);
        } catch (error) {
          emit.fail(error);
        }
      },
    );

  run
    .command('list')
    .description('List runs')
    .option('--limit <n>', 'Max runs', '20')
    .option('--active', 'Only active runs')
    .option('--project <name>', 'Filter by project')
    .action(async (opts: { limit: string; active?: boolean; project?: string }, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const result = await withProgress(
          'Loading runs',
          () =>
            client.call<{ runs: RunListRow[] }>('run.list', {
              limit: Number(opts.limit),
              ...(opts.active ? { active: true } : {}),
              ...(opts.project ? { project: opts.project } : {}),
            }),
          !emit.machine,
        );
        if (emit.machine) {
          emit.ok(result);
        } else {
          for (const line of formatRunListLines(result.runs)) output.write(`${line}\n`);
        }
      } catch (err) {
        emit.fail(err);
      }
    });

  run
    .command('get <runId>')
    .description('Show one run')
    .option('--watch', 'Stream lifecycle changes until the run ends')
    .action(async (runId: string, opts: { watch?: boolean }, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        if (opts.watch) {
          const parentPipe = process.env.FARMSLOT_TASK_WATCH_PIPE === '1' && !process.stdin.isTTY;
          const parentEnded = () => process.kill(process.pid, 'SIGTERM');
          if (parentPipe) {
            process.stdin.once('end', parentEnded);
            process.stdin.resume();
          }
          try {
            await watchRunLifecycle(await client.connect(), runId, (run) => {
              if (emit.machine) output.write(JSON.stringify(okEnvelope('run.get', { run })) + '\n');
              else output.write(`${run.id.slice(0, 8)} ${run.status}\n`);
            });
          } finally {
            if (parentPipe) {
              process.stdin.off('end', parentEnded);
              process.stdin.pause();
            }
          }
          return;
        }
        const result = await withProgress(
          `Loading run ${runId.slice(0, 8)}`,
          () =>
            client.call<{ run: Run; recoveryHints?: string[] }>('run.get', {
              runId,
            }),
          !emit.machine,
        );
        if (emit.machine) emit.ok(result);
        else {
          output.write(`${JSON.stringify(result.run, null, 2)}\n`);
          for (const line of formatRunStepTimingLines(result.run)) output.write(`${line}\n`);
          for (const hint of result.recoveryHints ?? []) output.write(`${hint}\n`);
        }
      } catch (err) {
        emit.fail(err);
      }
    });

  run
    .command('session <runId>')
    .description("Show the command that reopens a run agent's runner session")
    .option('--context <id>', 'Exact agent context id (preferred when a role has several)')
    .option('--role <role>', "Agent context role (default: the run's primary worker role)")
    .action(async (runId: string, opts: { context?: string; role?: string }, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const role = parseAgentRole(opts.role);
        const result = await withProgress(
          `Session for ${runId.slice(0, 8)}`,
          () =>
            client.call<RunSessionCommandResult>('run.sessionCommand', {
              runId,
              ...(opts.context?.trim() ? { contextId: opts.context.trim() } : {}),
              ...(role ? { role } : {}),
            }),
          !emit.machine,
        );
        if (emit.machine) emit.ok(result);
        else for (const line of formatRunSessionLines(result)) output.write(`${line}\n`);
      } catch (err) {
        emit.fail(err);
      }
    });

  run
    .command('review-chain <runId>')
    .description('Show the review generations and reviewer-session continuity for one run')
    .action(async (runId: string, _opts: unknown, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const { run: current } = await withProgress(
          `Loading review chain for ${runId.slice(0, 8)}`,
          () => client.call<{ run: Run }>('run.get', { runId }),
          !emit.machine,
        );
        const result = buildReviewChainResult(current);
        if (emit.machine) {
          emit.ok(result);
        } else if (result.chain.length === 0) {
          output.write('No repeat-review chain.\n');
        } else {
          for (const entry of result.chain) {
            output.write(`${formatReviewChainLine(entry)}\n`);
          }
        }
      } catch (err) {
        emit.fail(err);
      }
    });

  run
    .command('gate <runId>')
    .description('List or resolve pending human-gate decisions for a run')
    .option(
      '--action <id>',
      'Gate action (approve-publish|hold|confirm-visual|reject-visual|mark-untestable|attest-before-attempt|…)',
    )
    .option('--decision <id>', 'Decision id when several are pending')
    .option(
      '--reason <text>',
      'Written reason for evidence attestation, accepting review findings (approve-publish-unresolved), human claim review or a result decision',
    )
    .option('--claim <id>', 'Registered claim for human evidence review')
    .option(
      '--attest-evidence',
      'Also attest the listed evidence-policy gaps when accepting review findings',
    )
    .option('--recipe-run <id>', 'Selected recorded execution for human evidence review')
    .option('--judgment-kind <kind>', 'Visual review kind: person-reviewed or lead-agent-reviewed')
    .option('--runner <runner>', 'Review runner for request-review')
    .option('--model <model>', 'Review model for request-review')
    .option('--effort <level>', 'Review reasoning effort for request-review')
    .option(
      '--review-mode <mode>',
      "Review mode: warm or cold (default: WARM on the runner's latest available review, else COLD)",
    )
    .option('--review-sequence <json>', 'Additional ordered review selections as JSON')
    .option('--review-context <json>', 'Retained review lineage context as JSON')
    .option('--slot <id>', 'Slot to bind for --action pick')
    .action(async (runId: string, opts: RunGateCliOptions, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const { run: current } = await withProgress(
          `Loading gates for ${runId.slice(0, 8)}`,
          () => client.call<{ run: Run }>('run.get', { runId }),
          !emit.machine,
        );
        const pending = (current.decisions ?? []).filter((d) => !d.resolvedAt);
        const listed = pending.map((d) =>
          d.type === 'monitor_interactive_handoff'
            ? { ...d, actions: visibleInteractiveHandoffActions(d) }
            : d,
        );
        if (!opts.action) {
          if (emit.machine) {
            emit.ok({ pending: listed });
          } else if (listed.length === 0) {
            output.write('No pending decisions.\n');
          } else {
            // A held run presents its result decision first; its output review
            // is that decision's evidence, with no actions of its own.
            const held = isHeldForResultDecision(current);
            const ordered = held
              ? [...listed].sort(
                  (a, b) =>
                    Number(b.payload?.kind === 'result-decision') -
                    Number(a.payload?.kind === 'result-decision'),
                )
              : listed;
            for (const d of ordered) {
              output.write(`${d.id}  ${d.title ?? ''}\n`);
              if (d.payload?.kind === 'result-decision') {
                for (const line of formatResultDecision(d.payload)) output.write(`${line}\n`);
                continue;
              }
              if (held && d.payload?.kind === 'output-review') {
                output.write('  Evidence for the result decision\n');
                continue;
              }
              const readiness = isPrerequisiteGatePayload(d.payload)
                ? d.payload.gateReadiness
                : undefined;
              const view = deriveRunLifecycleView({
                status: current.status,
                gateReadiness: readiness,
              });
              if (view.gateLabel) output.write(`  ${view.gateLabel}\n`);
              for (const reason of view.reasons) output.write(`  ${reason.message}\n`);
              if (readiness?.findings?.length) output.write('  Open review findings:\n');
              for (const finding of readiness?.findings ?? [])
                output.write(
                  `    ${finding.file}${finding.line ? `:${finding.line}` : ''}  ${finding.description}\n`,
                );
              if (d.payload?.kind === 'ready')
                for (const review of d.payload.reviews ?? []) {
                  const fallback = reviewFallbackLine(review);
                  if (fallback) output.write(`  ${review.id}: ${fallback}\n`);
                }
              for (const a of d.actions ?? []) output.write(`  - ${a.id}  ${a.label}\n`);
            }
          }
          return;
        }
        const actionId = opts.action;
        if ([CONFIRM_VISUAL_CLAIM_ACTION, REJECT_VISUAL_CLAIM_ACTION].includes(actionId)) {
          if (
            opts.judgmentKind !== undefined &&
            !['person-reviewed', 'lead-agent-reviewed'].includes(opts.judgmentKind)
          )
            throw new Error('--judgment-kind must be person-reviewed or lead-agent-reviewed.');
          if (!opts.claim?.trim() || !opts.recipeRun?.trim())
            throw new Error('Visual review requires --claim and --recipe-run.');
          if (
            !validVisualJudgmentReason(
              opts.judgmentKind ?? 'person-reviewed',
              actionId === CONFIRM_VISUAL_CLAIM_ACTION ? 'confirmed' : 'rejected',
              opts.reason,
            )
          )
            throw new Error('Rejections and delegated visual reviews require --reason.');
          const candidates = opts.decision
            ? current.decisions.filter(({ id }) => id === opts.decision)
            : current.decisions
                .slice()
                .reverse()
                .filter(
                  (value) =>
                    value.payload?.kind === 'ready' || value.payload?.kind === 'output-review',
                );
          const contextDecision = candidates[0];
          const snapshot =
            contextDecision?.payload?.kind === 'ready'
              ? contextDecision.payload.prPackage?.packageHash
              : contextDecision?.payload?.kind === 'output-review'
                ? contextDecision.payload.manifestDigest
                : undefined;
          const evidence = await client.call<RunRecipeRunsForRunResult>(
            Methods.RUN_RECIPE_RUNS_FOR_RUN,
            {
              runId,
              recordedRecipeRunId: opts.recipeRun,
              includeRecordedEvidence: true,
              ...(contextDecision && snapshot
                ? { decisionId: contextDecision.id, evidenceSnapshotHash: snapshot }
                : {}),
            },
          );
          const review = evidence.recordedEvidence?.visualReviewContext;
          if (!review || evidence.recordedEvidence?.errors.length)
            throw new Error('Select valid captured evidence before visual review.');
          emit.ok(
            await client.call(Methods.RUN_REVIEW_VISUAL_CLAIM, {
              runId,
              decisionId: review.decisionId,
              snapshotIdentity: review.snapshotIdentity,
              claimId: opts.claim,
              recipeRunId: opts.recipeRun,
              ...(opts.reason?.trim() ? { reason: opts.reason.trim() } : {}),
              verdict: actionId === CONFIRM_VISUAL_CLAIM_ACTION ? 'confirmed' : 'rejected',
              ...(opts.judgmentKind ? { kind: opts.judgmentKind } : {}),
            }),
          );
          return;
        }
        const decisionId =
          opts.decision ??
          (pending.length === 1
            ? pending[0].id
            : isHeldForResultDecision(current)
              ? pendingResultDecision(current)?.id
              : undefined);
        if (!decisionId) {
          throw Object.assign(new Error(`Run has ${pending.length} pending decisions.`), {
            code: 'GATE_DECISION_AMBIGUOUS',
            userAction:
              'List them with `farmslot run gate <runId>` and pass --decision <id> with --action.',
          });
        }
        const decision = current.decisions?.find((candidate) => candidate.id === decisionId);
        if (!decision) {
          throw new Error(`Decision ${decisionId} was not found on run ${runId}.`);
        }
        if (
          actionId === MARK_CLAIM_UNTESTABLE_ACTION ||
          actionId === ATTEST_BEFORE_ATTEMPT_ACTION
        ) {
          const request = buildRunDecisionActionRequest({
            runId: current.id,
            decision,
            actionId,
            claimId: opts.claim,
            recipeRunId: opts.recipeRun,
            claimOverrideReason: opts.reason,
            reason: opts.reason,
          });
          const result = await client.call(request.method, request.params);
          emit.ok(result);
          return;
        }
        if (opts.claim || opts.recipeRun)
          throw new Error('Claim selection requires --action mark-untestable');
        assertRunGateActionAvailable(decision, actionId);
        const result = await withProgress(
          `Resolving ${decisionId} with ${opts.action}`,
          () =>
            client.call(
              'run.resolveDecision',
              buildRunGateParams(current, decision, actionId, opts),
            ),
          !emit.machine,
        );
        if (emit.machine) emit.ok(result);
        else output.write(`Resolved ${decisionId} with ${opts.action}\n`);
      } catch (err) {
        emit.fail(err);
      }
    });

  run
    .command('cancel <runId>')
    .description('Cancel a run')
    .option('--reason <reason>', 'Cancellation reason')
    .action(async (runId: string, opts: { reason?: string }, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const result = await withProgress(
          `Cancelling ${runId.slice(0, 8)}`,
          () =>
            client.call('run.cancel', {
              runId,
              ...(opts.reason ? { reason: opts.reason } : {}),
            }),
          !emit.machine,
        );
        if (emit.machine) emit.ok(result);
        else {
          output.write(`Cancelled ${runId}\n`);
          // The run is terminal, but an advisory effect can still have failed. Printing
          // only "Cancelled" hid a slot that was never released or a backlog left
          // unsettled, which is the whole reason the effects travel with the result.
          for (const effect of failedRunCancelEffects(
            (result as { effects?: RunCancelEffect[] }).effects,
          )) {
            output.write(`  warning: ${effect.name} failed — ${effect.detail ?? 'no detail'}\n`);
          }
        }
      } catch (err) {
        emit.fail(err);
      }
    });

  run
    .command('archive <runId>')
    .description('Archive a terminal run out of default views')
    .action(async (runId: string, _opts: unknown, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const result = await withProgress(
          `Archiving ${runId.slice(0, 8)}`,
          () => client.call('run.archive', { runId }),
          !emit.machine,
        );
        if (emit.machine) emit.ok(result);
        else output.write(`Archived ${runId}\n`);
      } catch (err) {
        emit.fail(err);
      }
    });

  run
    .command('pause <runId>')
    .description('Pause a running run')
    .action(async (runId: string, _opts: unknown, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const result = await withProgress(
          `Pausing ${runId.slice(0, 8)}`,
          () => client.call<RunPauseResult>('run.pause', { runId }),
          !emit.machine,
        );
        if (emit.machine) emit.ok(result);
        else output.write(`${green('Paused')} ${cyan(runId.slice(0, 8))}\n`);
      } catch (err) {
        emit.fail(err);
      }
    });

  run
    .command('resume <runId>')
    .description('Resume a paused run')
    .option(
      '--confirm-stopped',
      'Confirm legacy native descendants are stopped after checking them',
    )
    .action(async (runId: string, opts: { confirmStopped?: boolean }, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const result = await withProgress(
          `Resuming ${runId.slice(0, 8)}`,
          () =>
            client.call<RunResumeResult>('run.resume', {
              runId,
              ...(opts.confirmStopped ? { confirmStopped: true } : {}),
            }),
          !emit.machine,
        );
        if (emit.machine) emit.ok(result);
        else output.write(`${green('Resumed')} ${cyan(runId.slice(0, 8))}\n`);
      } catch (err) {
        emit.fail(err);
      }
    });

  run
    .command('extend-review-budget <runId>')
    .description('Record a lead-approved scope and grant extra reviews on the same run')
    .requiredOption('--limit <n>', 'New absolute limit, at most five additional reviews')
    .requiredOption('--head <sha>', 'Full current branch head SHA')
    .requiredOption('--scope <text>', 'Lead-approved review scope brief')
    .requiredOption('--request-id <id>', 'Stable idempotency key for this grant')
    .option('--expected-limit <n>', 'Expected current limit', '5')
    .action(
      async (
        runId: string,
        opts: {
          limit: string;
          head: string;
          scope: string;
          requestId: string;
          expectedLimit: string;
        },
        cmd: Command,
      ) => {
        const { client, output } = resolveContext(cmd);
        const emit = createEmitter(output, cmd);
        try {
          const result = await client.call<RunExtendReviewBudgetResult>(
            Methods.RUN_EXTEND_REVIEW_BUDGET,
            {
              runId,
              limit: Number(opts.limit),
              expectedLimit: Number(opts.expectedLimit),
              headSha: opts.head,
              scopeBrief: opts.scope,
              requestId: opts.requestId,
            },
          );
          if (emit.machine) emit.ok(result);
          else
            output.write(
              `${reviewRoundBudgetLabel(result.budget)}\n${result.budget.extensionSummary}\n`,
            );
        } catch (error) {
          emit.fail(error);
        }
      },
    );

  run
    .command('adopt-published-pr <runId>')
    .description(
      'Link a same-repository PR whose change matches the reviewed patch, or an attested head, without republishing',
    )
    .requiredOption('--pr <url>', 'Published GitHub PR URL')
    .option('--head <sha>', 'Attested only: full human-reviewed publication commit SHA')
    .option('--reason <text>', 'Why this PR is adopted (required with an attestation)')
    .option(
      '--attest-reviewed-publication',
      'Override a content mismatch: attest this exact head was reviewed and approved for publication',
    )
    .action(
      async (
        runId: string,
        opts: { pr: string; head?: string; reason?: string; attestReviewedPublication?: true },
        cmd: Command,
      ) => {
        const { client, output } = resolveContext(cmd);
        const emit = createEmitter(output, cmd);
        try {
          if (!opts.attestReviewedPublication && opts.head !== undefined)
            throw new Error('--head is only accepted with --attest-reviewed-publication');
          // The gateway validates the attested fields; an empty value fails there with its message.
          const params: RunAdoptPublishedPrParams = opts.attestReviewedPublication
            ? {
                runId,
                prRef: opts.pr,
                headSha: opts.head ?? '',
                reason: opts.reason ?? '',
                attestReviewedPublication: true,
              }
            : { runId, prRef: opts.pr, ...(opts.reason ? { reason: opts.reason } : {}) };
          const result = await client.call<RunAdoptPublishedPrResult>(
            Methods.RUN_ADOPT_PUBLISHED_PR,
            params,
          );
          if (emit.machine) emit.ok(result);
          else {
            const match = result.receipt.match;
            output.write(
              `Adopted ${result.receipt.prUrl} at ${result.receipt.headSha} (${match?.type ?? 'attested'}${match && match.prBranch !== match.runBranch ? `, PR branch ${match.prBranch}` : ''}), ${result.continuation}\n`,
            );
            for (const refusal of result.refusals)
              output.write(`  ${refusal.code}: ${refusal.message}\n`);
          }
        } catch (error) {
          emit.fail(error);
        }
      },
    );

  registerRunOperatorExitCommands(run);

  run
    .command('for-slot <slotId>')
    .description('Show the run currently bound to a slot (if any)')
    .action(async (slotId: string, _opts: unknown, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const result = await withProgress(
          `Run for ${slotId}`,
          () => client.call<{ run: Run | null }>('run.forSlot', { slotId }),
          !emit.machine,
        );
        if (emit.machine) emit.ok(result);
        else if (!result.run) output.write(`No run bound to ${slotId}.\n`);
        else
          output.write(
            `${result.run.id.slice(0, 8)}  ${deriveRunLifecycleView(result.run).activityLabel ?? result.run.status}  ${result.run.flowType}  ${result.run.ticketOrPr ?? '-'}\n`,
          );
      } catch (err) {
        emit.fail(err);
      }
    });

  run
    .command('grade <runId>')
    .description('Record a human grade on a run')
    .requiredOption('--semantic <grade>', 'recipe_semantic: good | ok | bad')
    .requiredOption('--reasoning <text>', 'Why this grade')
    .option('--by <id>', 'Grader identity', 'cli-operator')
    .action(
      async (
        runId: string,
        opts: { semantic: string; reasoning: string; by: string },
        cmd: Command,
      ) => {
        const { client, output } = resolveContext(cmd);
        const emit = createEmitter(output, cmd);
        try {
          if (!['good', 'ok', 'bad'].includes(opts.semantic)) {
            throw Object.assign(new Error(`Invalid --semantic '${opts.semantic}'.`), {
              code: 'RUN_GRADE_INVALID',
              userAction: 'Pass --semantic good, --semantic ok, or --semantic bad.',
            });
          }
          const grade: HumanGrade = {
            recipe_semantic: opts.semantic as HumanGrade['recipe_semantic'],
            reasoning: opts.reasoning,
            graded_by: opts.by,
            graded_at: new Date().toISOString(),
          };
          const result = await withProgress(
            `Grading ${runId.slice(0, 8)}`,
            () => client.call<RunGradeResult>('run.grade', { runId, grade }),
            !emit.machine,
          );
          if (emit.machine) emit.ok(result);
          else output.write(`${green('Graded')} ${cyan(runId.slice(0, 8))} as ${opts.semantic}\n`);
        } catch (err) {
          emit.fail(err);
        }
      },
    );

  run
    .command('get-grade <runId>')
    .description('Read the human grade on a run, if any')
    .action(async (runId: string, _opts: unknown, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const result = await withProgress(
          `Grade for ${runId.slice(0, 8)}`,
          () => client.call<RunGetGradeResult>('run.getGrade', { runId }),
          !emit.machine,
        );
        if (emit.machine) emit.ok(result);
        else if (!result.grade) output.write('No grade recorded.\n');
        else
          output.write(
            `${result.grade.recipe_semantic}  by ${result.grade.graded_by}  ${result.grade.graded_at}\n${result.grade.reasoning}\n`,
          );
      } catch (err) {
        emit.fail(err);
      }
    });

  addQaOptions(
    run
      .command('create')
      .description('Create a supervised run from a ticket/ref or an existing task file')
      .option('--project <name>', 'Project name; required with --ticket')
      .option('--flow-type <type>', 'Flow type (fix-bug, review-pr, qa, dev, pr-complete)')
      .option('--ticket <ref>', 'Jira key/URL or GitHub issue/PR URL/ref')
      .option('--task <path>', 'Existing TASK.md to dispatch through the run pipeline')
      .option('--task-note <text>', 'Append one ## Note section to the generated TASK.md')
      .option('--slot <id>', 'Specific slot ID')
      .option('--review-machine <machine>', 'Machine for a static review workspace')
      .option('--publish-review', 'Publish this static review to its PR')
      .option('--no-publish-review', 'Keep this static review in Farmslot only')
      .option('--review-team <id>', 'PR team/account for publication; inferred when unique')
      .option('--team <id>', 'Alias for --review-team'),
  )
    .option('--effort <effort>', 'Runner effort override')
    .option('--review-mode <mode>', 'Review mode: warm or cold')
    .option('--review-sequence <json>', 'Ordered runner/model/effort/mode review selections')
    .option('--review-context <json>', 'Repository/PR and reviewId provenance for WARM rows')
    .option('--fresh-review-chain', 'Start a new review-pr chain without prior-review input')
    .option(
      '--review-sequence-context <json>',
      'Lineage provenance aligned with review sequence rows',
    )
    .option('--no-pipeline-review', NO_PIPELINE_REVIEW_OPTION)
    .option('--skip-prepare', 'Skip slot preparation entirely (operator owns slot state)')
    .option(
      '--prepare-profile <name>',
      "Named prepare profile from the project's prepare.profiles (ADR-037)",
    )
    .option(
      '--mode <mode>',
      'Run mode (interactive, autonomous, validation). Omitted mode uses dispatch-wizard defaults (gateway applies on create).',
    )
    .option(
      '--runner <name>',
      'Runner override (claude, codex, cursor, grok, pi, opencode, antigravity, or a runner-aware custom config)',
    )
    .option('--harness-profile <id>', 'Built-in harness profile id (e.g. pi-stock, pi-farmslot-v1)')
    .option('--model <name>', 'Model override')
    .option('--transport <name>', 'Worker transport: tmux (default) or native (Farmslot Chat)')
    .option(
      '--scripted-scenario <name>',
      'Scripted scenario for runner=scripted (success, failure, timeout)',
    )
    .option('--scripted-step-delay-ms <ms>', 'Scripted scenario step delay in ms')
    .option(
      '--scripted-command-ref <name>',
      'Project-owned scripted command ref for runner=scripted',
    )
    .option('--scripted-timeout-ms <ms>', 'Scripted command timeout override in ms')
    .option('--app <path>', 'Project-specific app selector, e.g. apps/sherpa-voice')
    .option(
      '--domain <name>',
      'Domain overlay for fixture compose + {{domain}} template substitution',
    )
    .option(
      '--execution-template <id>',
      'Exact execution-template catalog id (inspect with `farmslot execution-template options`)',
    )
    .option(
      '--skills-source-override <path>',
      'Local read-only Skills checkout/worktree path for per-run eval/comparison isolation',
    )
    .option(
      '--skills-ref <ref>',
      'Local Skills git ref for per-run eval/comparison isolation without mutating METAMASK_SKILLS_DIR',
    )
    .option('--family-id <id>', 'Run family id for comparison/follow-up lineage')
    .option('--parent-run-id <id>', 'Parent run id for explicit lineage')
    .option('--family-root-ticket-or-pr <ref>', 'Family root ticket/PR label')
    .option('--lane <lane>', 'Run lane (production, validation, comparison)')
    .option('--variant <name>', 'Run variant, required for comparison siblings')
    .option(
      '--pressure-machine <machine>',
      'Machine from the pressure decision shown by `farmslot dispatch preview`',
    )
    .option(
      '--pressure-generation <generation>',
      'Pressure generation from that decision; execution rejects if it moved',
    )
    .option(
      '--pressure-override-reason <reason>',
      'Deliberate one-dispatch pressure override reason (with --pressure-machine/--pressure-generation)',
    )
    .action(async (opts: RunCreateCliOptions, cmd: Command) => {
      const ctx = resolveContext(cmd);
      const emit = createEmitter(ctx.output, cmd);
      try {
        if (!opts.ticket && !opts.task && !emit.machine && process.stdin.isTTY) {
          // No input source on an interactive terminal: guided picker instead
          // of the usage error. Machine mode keeps the envelope error below.
          const done = await runWizardDispatch(ctx, opts);
          if (done) return;
        }
        await executeRunCreate(ctx, emit, opts);
      } catch (err) {
        if (
          err instanceof GatewayRpcError &&
          err.code === 'REVIEW_QA_NEEDS_CONFIGURATION' &&
          isRecord(err.details) &&
          Array.isArray(err.details.qaProfiles)
        ) {
          emit.fail(
            new GatewayRpcError(
              err.message,
              err.code,
              'Rerun this command with --qa-profile <id> using one of the listed profiles.',
              err.details,
            ),
          );
          return;
        }
        emit.fail(err);
        return;
      }
    });
}
