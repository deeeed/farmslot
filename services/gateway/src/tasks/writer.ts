// task-writer.ts — Generate TASK.md from worker template + ticket data + slot vars

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  buildOperatorWaitInstructions,
  type HandoffSourceKind,
  HARDENED_GIT_ARGS,
  inspectTaskAcceptanceState,
  ISOLATED_GIT_ENV,
  OPERATOR_NOTE_RUNTIME_VERSION,
  parseNeutralizingConfigArgs,
  parseProjectWorkerTemplateFileName,
  portableProjectRepo,
  readTaskDocumentAddendum,
  refreshTaskAcceptanceInputs,
  type TaskAcceptanceState,
  type TaskInitSpec,
} from '@farmslot/agent-runtime';
import {
  ACCEPTANCE_REGISTRATION_INPUT,
  type AcceptanceRegistration,
  type ArtifactRef,
  checklistStepName,
  DEFAULT_BRANCH,
  enumerateChecklistCheckboxes,
  EXECUTION_CHECKLIST_DOCUMENT,
  type ExecutionTemplateReference,
  type FlowType,
  humanGateEnabled,
  isArtifactOnlyScriptedCommandRun,
  isBranchUpdateStrategy,
  isLightweightInteractiveDevRun,
  type PlanningContextProjection,
  releaseAtLeast,
  type RepeatReviewContext,
  type Run,
  runLinkedTicketsView,
  runOutputReviewEnabled,
  type RunTicketData,
  type TaskSchema,
  type TaskSchemaPhase,
  type TemplateProvenance,
  toPortableSkillsSourceOverride,
} from '@farmslot/protocol';
import {
  renderApprovalPolicy,
  renderReviewResultInstructions,
} from '@farmslot/protocol/review-approval-policy.cjs';
import { resolveReviewMode } from '@farmslot/review-dispatch';
import { normalizeRawRuntimeCapabilities, resolveEffectiveDomain } from '@farmslot/slot-config';

import {
  getProjectField,
  loadProjectVars,
  loadSlotVars,
  resolveProjectTaskDirName,
} from '../core/config.js';
import { farmNodeCommand } from '../core/farm-node.js';
import { gitPushTimeoutMs } from '../core/git-push-budget.js';
import {
  collectPlaceholderTokens,
  expandTemplate,
  expandTemplateWithReservedLast,
} from '../core/hooks.js';
import {
  execFileArgv,
  execOnSlot,
  farmslotRoot,
  getOrchestratorTaskRoot,
  ownsRunTaskWrite,
  type RawProjectJson,
  readSlotRow,
} from '../core/index.js';
import {
  ORCHESTRATOR_LOCALITY,
  type SlotLocality,
  slotReadFile,
  slotWriteFileAtomic,
} from '../core/slot-io.js';
import { shellQuote } from '../core/tmux.js';
import { usesEvalTrialCapsule } from '../evals/trial-policy.js';
import {
  buildFollowUpScopeContractSection,
  materializeInheritedContext,
} from '../family-observability/context.js';
import { getNode } from '../fleet/machine-registry.js';
import {
  assertSkillsOverrideDisjointFromSlotRepo,
  assertSkillsOverrideSlotHostCompatible,
  verifyResolvedSkillsSourceOverride,
} from '../host-services/skills-source-override.js';
import {
  buildSmartBranch,
  flowDir as computeFlowDir,
  ticketSlug as computeTicketSlug,
} from '../intelligence/engine.js';
import { getPRRawData, parseJsonLines } from '../methods/pr/raw-cache.js';
import { ensureNodeSupportBundle } from '../node-support/ensure.js';
import { harnessRoot } from '../projects/harness-root.js';
import { extractRecipeFromPRBody, materializeExtractedRecipe } from '../quality/pr-body-recipe.js';
import { usesPreviousReviewDelta } from '../review/session-mode.js';
import { resolveWorkerTaskDir } from '../review/templates.js';
import { prepareBranchMaintenance } from '../run-engine/branch-maintenance.js';
import { publicationBaseForRun } from '../run-engine/stack-base.js';
import { persistRunNow, updateRun } from '../runs/store.js';

import { syncAcceptanceExecutionContract } from './acceptance-execution-contract.js';
import {
  acceptanceDerivationInstructions,
  initializeAcceptanceRegistration,
} from './acceptance-registration.js';
import { agentRuntimeScriptForSlot, farmslotDirectoryForSlot } from './agent-runtime-script.js';
import { fetchPRCompletionIntake, originalPRCompletionCriteria } from './completion-intake.js';
import {
  projectUsesExecutionTemplateCatalog,
  resolveConfiguredExecutionTemplateForRunSlot,
} from './execution-template-catalog.js';
import {
  type HostedTaskInput,
  hostedTaskRequest,
  initializeHostedTaskOnSlot,
  syncHostedTaskSidecars,
} from './hosted-task-init.js';
import {
  buildPlanningContextSection,
  resolveRunPlanningContext,
  writePlanningContextInput,
} from './planning-context.js';
import { buildQaTaskSection, writeQaInput } from './qa-input.js';
import { resolveReferenceCheckouts } from './reference-checkouts.js';
import { runContractSection, shouldApplyArtifactOnlyTaskPolicy } from './run-contract.js';
import { stackSection } from './stack-section.js';
import { renderAcceptanceCriteria, taskNoteSection } from './task-document.js';
import {
  localCheckWithBaseRef,
  readWorkerTerminalProjectConfig,
  resolveWorkerTerminalContract,
} from './worker-terminal-contract.js';

export { FLOW_TO_TEMPLATE } from './worker-template-options.js';

/** Pre-0.9 provenance file; still read as a fallback and written into eval candidate dirs. */
export const TEMPLATE_PROVENANCE_INPUT = 'inputs/template-provenance.json';
export const PREVIOUS_REVIEW_JSON_INPUT = 'inputs/previous-review.json';
export const PREVIOUS_REVIEW_MD_INPUT = 'inputs/previous-review.md';
export const STATIC_REVIEW_INSTRUCTIONS_DIR = 'inputs/review-instructions';
export const RUNTIME_CAPABILITY_CATALOG_INPUT = 'inputs/runtime-capability-catalog.json';
/** Frozen node task-init input: a task-root file no sidecar copy carries to the worker. */
export const TASK_INIT_INPUT = '.task-init.json';

export function buildRuntimeCapabilityTaskSection(
  taskDir: string,
  providers: NonNullable<ReturnType<typeof normalizeRawRuntimeCapabilities>>['providers'] | null,
): string {
  const entries = Object.entries(providers ?? {}).sort(([a], [b]) => a.localeCompare(b));
  // A project without capability providers has nothing to lease: the runtime
  // preparation verified (see sandbox.json when the harness wrote one) is the
  // proof resource. Telling such a worker to discover and acquire leases sent
  // real runs into a dead end (no provider, no lease, so no launch).
  if (entries.length === 0) {
    return `
## Runtime capability proof plan

No runtime capability providers are configured for this project, so there is nothing to lease:
the prepared runtime is the authorized proof resource. Launch, capture, and verify through the
harness's own commands; do not call \`runtime.capability.*\` actions. Still map each executable
acceptance criterion to \`state\`, \`visual\`, or \`mixed\` proof before the first proof step. The
frozen dispatch-time catalog is at \`${taskDir}/${RUNTIME_CAPABILITY_CATALOG_INPUT}\`.
`;
  }
  const catalog = entries
    .map(
      ([id, provider]) =>
        `- \`${id}\` — ${provider.label}; ${provider.cost.class} cost; ${provider.sharePolicy}; dependencies: ${provider.dependencies?.length ? provider.dependencies.map((dependency) => `\`${dependency}\``).join(', ') : 'none'}.`,
    )
    .join('\n');
  return `
## Runtime capability proof plan

Preparation has completed. Before the first proof step, map each executable acceptance criterion
to \`state\`, \`visual\`, or \`mixed\` proof. Use only the prepared resources required by that proof,
through the project harness's documented commands.

Gateway owns runtime capability lifecycle. Workers do not call \`runtime.capability.*\`, guess
control-plane URLs, or request credentials. The frozen dispatch-time catalog at
\`${taskDir}/${RUNTIME_CAPABILITY_CATALOG_INPUT}\` describes configured providers; a catalog entry
alone does not authorize starting or installing a resource.

If a required prepared resource is missing or unhealthy, report the resource and failed check
through the task's blocked signal. Do not launch, install, or repair long-lived resources yourself.
Review and QA runs use the same boundary.

### Configured capability ids

${catalog}
`;
}

export function appendRuntimeCapabilityAndPlanningContext(
  base: string,
  taskDir: string,
  providers: NonNullable<ReturnType<typeof normalizeRawRuntimeCapabilities>>['providers'] | null,
  planningContext: PlanningContextProjection | null,
): string {
  const withCapabilities = `${base.trimEnd()}\n${buildRuntimeCapabilityTaskSection(taskDir, providers)}\n`;
  return `${withCapabilities.trimEnd()}\n${buildPlanningContextSection(taskDir, planningContext)}\n`;
}

function previousReviewMarkdown(context: RepeatReviewContext): string {
  const findings = context.unresolvedFindings.length
    ? context.unresolvedFindings
        .map(
          (finding) =>
            `- ${finding.file}${finding.line ? `:${finding.line}` : ''} — ${finding.description}`,
        )
        .join('\n')
    : '- None recorded.';
  const artifacts = context.artifactRefs.length
    ? context.artifactRefs
        .map((artifact) => `- \`${artifact.path}\` — ${artifact.purpose}`)
        .join('\n')
    : '- None inherited.';
  const evidence = context.farmslotEvidenceRefs.length
    ? context.farmslotEvidenceRefs
        .map((artifact) => `- \`${artifact.path}\` — ${artifact.purpose}`)
        .join('\n')
    : '- No originating Farmslot evidence is linked.';
  return `# Previous review context

- Chain: \`${context.chainId}\`, generation ${context.generation}
- Prior run: \`${context.priorRunId}\` (family \`${context.priorFamilyId}\`)
- Pull request: \`${context.repository}#${context.prNumber}\`
- Prior reviewed head: \`${context.priorReviewedHeadSha ?? 'unavailable'}\`
- Current head: \`${context.currentHeadSha}\`
- Prior verdict: ${context.verdict}
- Review mode: ${context.mode}
- Validation depth: ${context.validationDepth}
${context.warmUnavailableReason ? `- Incremental unavailable: ${context.warmUnavailableReason}\n` : ''}
## Unresolved findings

${findings}

## Prior review artifacts

${artifacts}

## Originating Farmslot evidence

${evidence}
`;
}

export async function writePreviousReviewInputs(
  taskAbsDir: string,
  run: Pick<Run, 'reviewMode' | 'prWork' | 'repeatReviewContext'>,
): Promise<string[]> {
  const context = run.repeatReviewContext;
  if (!context || !usesPreviousReviewDelta(run)) return [];
  await writeFile(
    path.join(taskAbsDir, PREVIOUS_REVIEW_JSON_INPUT),
    `${JSON.stringify(context, null, 2)}\n`,
    'utf-8',
  );
  await writeFile(
    path.join(taskAbsDir, PREVIOUS_REVIEW_MD_INPUT),
    previousReviewMarkdown(context),
    'utf-8',
  );
  return [PREVIOUS_REVIEW_JSON_INPUT, PREVIOUS_REVIEW_MD_INPUT];
}

export async function writeStaticReviewInstructionInputs(
  taskAbsDir: string,
  projectVars: Awaited<ReturnType<typeof loadProjectVars>>,
  run: Pick<Run, 'flowType' | 'reviewValidationDepth'>,
): Promise<string[]> {
  if (run.flowType !== 'review-pr' || run.reviewValidationDepth === 'full-live') return [];
  const configured = projectVars.projectJson.static_review?.instruction_files ?? [];
  const fixtureRoot = path.resolve(projectVars.projectFixturesDir);
  const written: string[] = [];
  for (const relativePath of configured) {
    if (!relativePath.trim() || path.isAbsolute(relativePath)) {
      throw new Error(`static_review.instruction_files must use non-empty relative paths`);
    }
    const sourcePath = path.resolve(fixtureRoot, relativePath);
    if (sourcePath !== fixtureRoot && !sourcePath.startsWith(`${fixtureRoot}${path.sep}`)) {
      throw new Error(`Static review instruction escapes project fixtures: ${relativePath}`);
    }
    const destination = path.join(STATIC_REVIEW_INSTRUCTIONS_DIR, relativePath);
    const destinationPath = path.join(taskAbsDir, destination);
    await mkdir(path.dirname(destinationPath), { recursive: true });
    await writeFile(destinationPath, await readFile(sourcePath, 'utf-8'), 'utf-8');
    written.push(destination);
  }
  return written;
}

export function buildReviewExecutionContract(
  run: Run,
  previousReviewPaths: readonly string[],
  instructionPaths: readonly string[],
): string {
  if (run.flowType !== 'review-pr') return '';
  const scope = resolveReviewMode({ run });
  const depth = run.reviewValidationDepth ?? 'static-code';
  const range =
    usesPreviousReviewDelta(run) && run.repeatReviewContext?.priorReviewedHeadSha
      ? `${run.repeatReviewContext.priorReviewedHeadSha}..${run.repeatReviewContext.currentHeadSha}`
      : `PR base..${run.repeatReviewContext?.currentHeadSha ?? 'frozen current head'}`;
  const inherited = previousReviewPaths.length
    ? `Read \`${PREVIOUS_REVIEW_MD_INPUT}\` and revalidate every unresolved finding. `
    : '';
  const instructions = instructionPaths.length
    ? `Read the frozen project review guidance: ${instructionPaths.map((item) => `\`${item}\``).join(', ')}.`
    : 'No additional project review guidance was configured.';
  const session =
    scope === 'warm'
      ? 'Resume the same-PR reviewer session when the gateway confirms the exact persisted session binding; refuse if the verified session cannot be resumed.'
      : 'Start with fresh reviewer context.';
  return `
## Review execution contract

- **Frozen scope:** \`${scope}\` over \`${range}\`.
- **Validation depth:** \`${depth}\`.
- ${inherited}Use the normal runner review capability against the frozen files under \`inputs/\`.
- ${instructions}
- Recheck prior findings and expand beyond the incremental range only when the delta invalidates an earlier assumption.
- ${session}
${
  depth === 'static-code'
    ? '- **Static review:** do not prepare or start the project, run CDP, execute recipes, capture screenshots, or perform runtime QA. Audit any linked frozen Farmslot evidence and report gaps without manufacturing replacement proof.'
    : '- **Full-live escalation:** use the project validation workflow explicitly selected by the operator.'
}
`;
}

/** Error thrown when a task dir collision is detected */
export class TaskCollisionError extends Error {
  constructor(
    public readonly existingDirs: string[],
    public readonly ticketSlug: string,
  ) {
    super(
      `Task dir collision: ${existingDirs.length} existing dir(s) for ${ticketSlug}: ${existingDirs.join(', ')}`,
    );
    this.name = 'TaskCollisionError';
  }
}

export interface CommentRow {
  threadId?: string;
  source: 'issue' | 'review' | 'review-summary';
  reviewId?: string;
  id?: number;
  author: string;
  userType?: string;
  body: string;
  path?: string;
  line?: number;
  url?: string;
  createdAt?: string;
}

export function completionCommentRows(registration: AcceptanceRegistration): CommentRow[] {
  return registration.units[0].sources
    .filter(({ kind }) => kind === 'review-comment')
    .map((source) => ({
      source:
        source.providerKind === 'issue'
          ? 'issue'
          : source.providerKind === 'review'
            ? 'review-summary'
            : 'review',
      ...(source.providerKind === 'review'
        ? { reviewId: source.reviewId }
        : { id: source.databaseId }),
      threadId: source.threadId,
      author: source.author ?? 'unknown',
      body: source.body,
      url: source.url,
      path: source.path,
      line: source.line,
    }));
}

export const COMMENT_SUMMARY_MAX_ROWS = 40;

export function formatPrTitleSuffix(suffix: unknown): string {
  if (typeof suffix !== 'string') return '';
  const trimmed = suffix.trim();
  return trimmed ? ` ${trimmed}` : '';
}

export function isBotAuthor(row: { author: string; userType?: string }): boolean {
  if (row.userType === 'Bot') return true;
  return /\[bot\]$/i.test(row.author);
}

export function renderCommentSummary(rows: CommentRow[]): string {
  // Bots flood issue comments with build links / CLA / sonarcloud noise — drop them
  // from the preview but keep them in inputs/pr-comments.json for the worker's full triage.
  // Inline review-source bots (cursor[bot], etc.) flag real findings — keep all of those.
  const filtered = rows.filter((r) => r.source !== 'issue' || !isBotAuthor(r));
  if (filtered.length === 0) {
    return rows.length > 0
      ? `_All ${rows.length} fetched comment(s) were bot-issue noise. Worker MUST still re-fetch in step 4 — \`inputs/pr-comments.json\` has the full unfiltered set._`
      : '_No human or unresolved bot comments fetched at task-write time. Worker MUST still re-fetch in step 4._';
  }
  const capped = filtered.slice(0, COMMENT_SUMMARY_MAX_ROWS);
  const header = '| Source | Author | Where | Body |\n|---|---|---|---|';
  const body = capped
    .map((r) => {
      const where =
        r.source === 'review'
          ? `${r.path ?? '?'}:${r.line ?? '?'}`
          : r.source === 'review-summary'
            ? `review ${r.reviewId ?? ''}`.trim()
            : 'conversation';
      const oneLine = (r.body ?? '').replace(/\s+/g, ' ').trim();
      return `| ${r.source} | ${r.author} | ${where} | ${oneLine} |`;
    })
    .join('\n');
  const droppedNote =
    rows.length > filtered.length
      ? `\n\n_${rows.length - filtered.length} bot-issue comment(s) hidden from preview — see \`inputs/pr-comments.json\` for full set._`
      : '';
  const truncated =
    filtered.length > capped.length
      ? `\n\n_${filtered.length - capped.length} more comment(s) omitted — fetch in step 4 for full set._`
      : '';
  return `${header}\n${body}${droppedNote}${truncated}`;
}

export function artifactOnlyReplayForRun(
  run: Pick<Run, 'completionPolicy' | 'flowType' | 'lane' | 'startRef' | 'engineState'>,
): TaskInitSpec['artifactOnlyReplay'] {
  if (!shouldApplyArtifactOnlyTaskPolicy(run)) return undefined;
  return {
    // Only a base this task input can prove is named. `startRef` is frozen
    // here; a capsule blind trial's `blind.baseSha` is the commit prepare
    // checks the capsule out at (dispatch-lifecycle-steps.ts, same
    // usesEvalTrialCapsule condition), so it is the worker's actual starting
    // point. `preWorkBaseSha` and `worktreeHeadAtDispatch` are NOT candidates:
    // WRITE_TASK runs before PREPARE and DISPATCH record them (FLOW_STEPS), so
    // they are empty here on a fresh run, and on a replayed dispatch
    // `worktreeHeadAtDispatch` can have moved past the candidate's own commits,
    // which would silently drop them from the comparison. Eval run 9317844e
    // shipped the `selected reference/base` placeholder instead, and its worker
    // searched git history for that ref.
    base:
      run.startRef?.resolvedSha ??
      run.startRef?.requestedRef ??
      (usesEvalTrialCapsule(run.engineState?.evalExperiment?.blind)
        ? run.engineState?.evalExperiment?.blind?.baseSha
        : undefined) ??
      undefined,
    ...(run.engineState?.evalExperiment
      ? {
          ignoredPaths: [
            'scripts/perps/agentic/**',
            'app/core/AgenticService/**',
            `${harnessRoot()}/**`,
            'temp/agentic/recipes/**',
            'package a:* script aliases',
          ],
        }
      : {}),
  };
}

// The interactive checklist is an execution plan, not the acceptance criteria.
// Acceptance criteria are end-state assertions ("no caller-derived value reaches
// shell text") — a worker cannot walk through them, so using them here left
// progress unmarkable and the operator unable to follow the session. They stay in
// the TASK.md `## Acceptance Criteria` section, where they are the proof targets.
//
// The steps are deliberately few. An interactive run decides its specific work
// live with the operator, so only the opening moves are common: understand, plan,
// present. The task-specific plan is authored into artifacts/approach.md and
// approved at the first gate.
const INTERACTIVE_DEV_CHECKLIST = [
  'Read the task and repository context',
  'Write artifacts/approach.md — affected files, implementation plan, validation plan',
  'HUMAN GATE — present the approach and wait for the operator',
  'Implement the approved change',
  'Changed-file CI [DETERMINISTIC: ci.local_check] — call ./mark 5; the engine runs its frozen command. Read failures and fix them; do not launch validation yourself',
  'HUMAN GATE — present the diff and validation for review',
  'Write artifacts/report.md and artifacts/learnings.md',
  'After explicit publication approval, create/push the PR and hand off with mark complete; otherwise wait for the operator completion action',
] as const;

export function checklistForInteractiveDev(run: Run): string[] {
  const configured =
    run.engineState?.interactiveDev?.checklist?.map((item) => item.trim()).filter(Boolean) ?? [];
  if (configured.length > 0) return configured;
  return [...INTERACTIVE_DEV_CHECKLIST];
}

async function writeInteractiveDevSidecars(
  run: Run,
  taskAbsDir: string,
  branch: string,
): Promise<ArtifactRef[]> {
  if (!isLightweightInteractiveDevRun(run)) return [];
  const checklist = checklistForInteractiveDev(run);
  const initialContext =
    run.engineState?.interactiveDev?.initialContext ??
    run.ticketData?.description ??
    run.ticketOrPr;
  await writeFile(
    path.join(taskAbsDir, 'inputs', 'dev-intake.json'),
    `${JSON.stringify(
      {
        kind: 'interactive-dev-intake',
        profile: run.devInteractiveProfile ?? 'lightweight',
        runId: run.id,
        ticketOrPr: run.ticketOrPr,
        initialContext,
        branch,
        title: run.ticketData?.title ?? run.ticketOrPr,
        description: run.ticketData?.description ?? initialContext,
        checklist,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    'utf-8',
  );
  await writeFile(
    path.join(taskAbsDir, 'CHECKLIST.md'),
    [
      '# Interactive Dev Checklist',
      '',
      `Run: ${run.id}`,
      `Branch: ${branch}`,
      '',
      ...checklist.map((item) => `- [ ] ${item}`),
      '',
      'Completion is operator-owned in Farmslot; do not fake worker signal files to finish this run.',
      '',
    ].join('\n'),
    'utf-8',
  );
  return [
    { path: 'inputs/dev-intake.json', purpose: 'dev-intake' },
    { path: 'CHECKLIST.md', purpose: 'interactive-checklist' },
  ];
}

async function buildPRCompleteContext(
  ghRepo: string,
  prNum: number,
  taskAbsDir: string,
): Promise<{ commentSummary: string; hasRecipe: 'yes' | 'no'; rows: CommentRow[] }> {
  const hasRecipe: 'yes' | 'no' = existsSync(path.join(taskAbsDir, 'artifacts', 'recipe.json'))
    ? 'yes'
    : 'no';
  if (!ghRepo || !prNum || !Number.isFinite(prNum)) {
    return { commentSummary: renderCommentSummary([]), hasRecipe, rows: [] };
  }
  const raw = await getPRRawData(ghRepo, prNum);
  const issueRaw = parseJsonLines(raw.commentsStdout);
  const reviewRaw = parseJsonLines(raw.reviewCommentsStdout);
  const rows: CommentRow[] = [
    ...issueRaw.map(
      (c): CommentRow => ({
        source: 'issue',
        id: c.id,
        author: c.author ?? 'unknown',
        userType: c.user_type,
        body: c.body ?? '',
        url: c.html_url,
        createdAt: c.created_at,
      }),
    ),
    ...reviewRaw.map(
      (c): CommentRow => ({
        source: 'review',
        id: c.id,
        author: c.author ?? 'unknown',
        userType: c.user_type,
        body: c.body ?? '',
        path: c.path,
        line: c.line ?? undefined,
        url: c.html_url,
        createdAt: c.created_at,
      }),
    ),
  ];
  return { commentSummary: renderCommentSummary(rows), hasRecipe, rows };
}

export function buildTaskFolderPrefix(
  ticketOrPr: string,
  variant?: string | null,
  flowType?: string,
): string {
  const tSlug = computeTicketSlug(ticketOrPr, flowType);
  const variantSuffix = variant ? `-${computeTicketSlug(variant, flowType)}` : '';
  return `${tSlug}${variantSuffix}-`;
}

export function findTaskDirCollisions(
  entries: string[],
  ticketOrPr: string,
  variant?: string | null,
  flowType?: string,
): string[] {
  const prefix = buildTaskFolderPrefix(ticketOrPr, variant, flowType);
  return entries.filter((e) => e.startsWith(prefix));
}

/** Where a run's flow keeps its task dirs on the orchestrator. */
function flowTaskBaseDir(
  run: Pick<Run, 'project' | 'flowType'>,
  projectJson: RawProjectJson,
): string {
  return path.join(getOrchestratorTaskRoot(run.project, projectJson), computeFlowDir(run.flowType));
}

/**
 * The run each task dir was written for, from the owner stamp writeTaskFile leaves right
 * after creating the dir, so a write-task that fails later still names its owner.
 * A dir without a readable stamp has no provable owner: null.
 */
export async function readTaskDirOwners(
  run: Pick<Run, 'project' | 'flowType'>,
  dirs: readonly string[],
): Promise<Array<string | null>> {
  const projectVars = await loadProjectVars(run.project);
  const tasksBaseDir = flowTaskBaseDir(run, projectVars.projectJson);
  return Promise.all(
    dirs.map(async (dir) => {
      let stamp: string;
      try {
        stamp = await readFile(
          path.join(tasksBaseDir, dir, RUNTIME_CAPABILITY_CATALOG_INPUT),
          'utf8',
        );
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
      let owner: unknown;
      try {
        owner = (JSON.parse(stamp) as { ownerRunId?: unknown }).ownerRunId;
      } catch (err) {
        // A stamp cut short by a crash mid-write names no owner; the caller keeps asking.
        if (err instanceof SyntaxError) return null;
        throw err;
      }
      return typeof owner === 'string' ? owner : null;
    }),
  );
}

/** The flow task folder that already holds this run's task file, when it has one. */
function ownTaskDirName(taskFile: string | null, tasksBaseDir: string): string | null {
  if (!taskFile) return null;
  const relative = path.relative(path.resolve(tasksBaseDir), path.resolve(path.dirname(taskFile)));
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative) ||
    relative.includes(path.sep)
  ) {
    return null;
  }
  return relative;
}

/**
 * Slot-less collision precheck used before GRADE so the engine can short-circuit
 * the LLM-bound grading step when a colliding task dir already exists. Returns
 * the colliding folder names + the canonical ticket slug used to build them.
 * Does NOT throw — caller decides how to surface.
 * A run created with --task already owns its task file's directory. That folder
 * is not a collision with another run.
 */
export async function precheckTaskDirCollision(
  run: Run,
): Promise<{ existingDirs: string[]; ticketSlug: string }> {
  const ticketSlug = computeTicketSlug(run.ticketOrPr, run.flowType);
  const projectVars = await loadProjectVars(run.project);
  const tasksBaseDir = flowTaskBaseDir(run, projectVars.projectJson);
  if (!existsSync(tasksBaseDir)) return { existingDirs: [], ticketSlug };
  try {
    const entries = await readdir(tasksBaseDir);
    const ownDir = ownTaskDirName(run.taskFile, tasksBaseDir);
    const existingDirs = findTaskDirCollisions(
      entries,
      run.ticketOrPr,
      run.lane === 'comparison' ? run.variant : null,
      run.flowType,
    ).filter((dir) => dir !== ownDir);
    return { existingDirs, ticketSlug };
  } catch (err) {
    // readdir failure here is a transient FS error (dir removed mid-check, perms, etc.).
    // Treat as "no collision detected" — the real WRITE_TASK step will still pre-check and
    // catch any real collision. We're only saving LLM cost on the happy path.
    console.warn(
      `[run-engine] precheckTaskDirCollision readdir failed for ${tasksBaseDir}: ${(err as Error).message}`,
    );
    return { existingDirs: [], ticketSlug };
  }
}

export type WriteTaskProgressFn = (
  event: string,
  payload: { name?: string; detail?: string },
) => void;

function sha256Text(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

async function readGitHead(cwd: string, hardened = false): Promise<string | undefined> {
  const result = await execFileArgv(
    ['git', ...(hardened ? HARDENED_GIT_ARGS : []), '-C', cwd, 'rev-parse', 'HEAD'],
    hardened ? { timeout: 10_000, env: ISOLATED_GIT_ENV } : { timeout: 10_000 },
  );
  if (result.exitCode !== 0) return undefined;
  const sha = result.stdout.trim();
  return sha || undefined;
}

async function readGitDirty(cwd: string, hardened = false): Promise<boolean | undefined> {
  if (!hardened) {
    const result = await execFileArgv(['git', '-C', cwd, 'status', '--porcelain'], {
      timeout: 10_000,
    });
    if (result.exitCode !== 0) return undefined;
    return result.stdout.trim().length > 0;
  }
  const configProbe = await execFileArgv(
    [
      'git',
      ...HARDENED_GIT_ARGS,
      '-C',
      cwd,
      'config',
      '--includes',
      '--null',
      '--name-only',
      '--get-regexp',
      '^(filter|diff|merge)\\.',
    ],
    { timeout: 10_000, env: ISOLATED_GIT_ENV },
  );
  if (configProbe.exitCode !== 0 && configProbe.exitCode !== 1) return undefined;
  const neutralArgs =
    configProbe.exitCode === 0 ? parseNeutralizingConfigArgs(configProbe.stdout) : [];
  if (!neutralArgs) return undefined;
  const result = await execFileArgv(
    [
      'git',
      ...HARDENED_GIT_ARGS,
      ...neutralArgs,
      '-C',
      cwd,
      'status',
      '--porcelain',
      '--ignore-submodules=all',
    ],
    { timeout: 10_000, env: ISOLATED_GIT_ENV },
  );
  if (result.exitCode !== 0) return undefined;
  return result.stdout.trim().length > 0;
}

/**
 * The Skills binding a task's template provenance records. An env-backed catalog template
 * carries the stamp on its reference; a project-owned or uploaded template has none, so the
 * run's own resolved binding is recorded instead and survives task sync and package capture.
 */
export function taskTemplateSkillsSource(
  reference: ExecutionTemplateReference,
  runSkillsSource: Run['skillsSourceOverride'],
): TemplateProvenance['skillsSourceOverride'] {
  if (reference.skillsSourceOverride) return reference.skillsSourceOverride;
  return runSkillsSource ? toPortableSkillsSourceOverride(runSkillsSource) : undefined;
}

export async function buildTemplateProvenance(input: {
  flowType: FlowType;
  project: string;
  templatePath: string;
  templateName: string;
  templateContent: string;
  templateVariant?: string | null;
  templateIsDefault?: boolean;
  templateSelectionSource?: TemplateProvenance['templateSelectionSource'];
  templateSelectionReason?: string;
  skillsSourceOverride?: TemplateProvenance['skillsSourceOverride'];
  role?: TemplateProvenance['role'];
  source?: TemplateProvenance['source'];
  projectRepoPath?: string;
  renderedAt?: string;
}): Promise<TemplateProvenance> {
  const projectRepoPath = input.projectRepoPath ?? path.dirname(path.dirname(input.templatePath));
  const hardenedProjectRepo = Boolean(input.skillsSourceOverride);
  const [projectRepoHeadSha, projectRepoDirty, farmslotHeadSha] = await Promise.all([
    readGitHead(projectRepoPath, hardenedProjectRepo),
    readGitDirty(projectRepoPath, hardenedProjectRepo),
    readGitHead(farmslotRoot()),
  ]);
  return {
    kind: 'task-template',
    flowType: input.flowType,
    taskProfile:
      input.flowType === 'fix-bug' || input.flowType === 'dev' ? input.flowType : undefined,
    project: input.project,
    role: input.role ?? 'worker',
    templatePath: input.templatePath,
    templateName: input.templateName,
    templateVariant: input.templateVariant ?? null,
    templateIsDefault: input.templateIsDefault,
    templateSelectionSource: input.templateSelectionSource,
    templateSelectionReason: input.templateSelectionReason,
    contentHash: sha256Text(input.templateContent),
    ...(input.skillsSourceOverride ? { skillsSourceOverride: input.skillsSourceOverride } : {}),
    projectRepoPath,
    projectRepoHeadSha,
    projectRepoDirty,
    farmslotHeadSha,
    source: input.source ?? 'current-project',
    renderedAt: input.renderedAt ?? new Date().toISOString(),
  };
}

function buildInteractivePrCompleteHandoffSection(taskDir: string): string {
  return [
    '',
    '---',
    '',
    '## Interactive PR-complete handoff',
    '',
    'This run is interactive. Complete the PR-complete prep, context reload, comment triage, fixes, validation, and artifacts, but **stop before terminal completion**.',
    '',
    'This section overrides any earlier checklist item that says to write a terminal `SIGNAL.json` automatically.',
    '',
    'Before handing off to the operator:',
    '',
    `- Write or update \`${taskDir}/artifacts/report.md\` with summary, files changed, validation, comments handled, and remaining manual work.`,
    `- Write or update \`${taskDir}/artifacts/comments-report.md\` when PR comments were triaged.`,
    `- If family context was inherited, write \`${taskDir}/artifacts/family-scope.json\` before handoff.`,
    '- Do **not** write a terminal `SIGNAL.json` with `complete`, `done`, `blocked`, or `failed`.',
    '',
    'The human operator will inspect the workspace, do any manual edits/review/replies, and write the terminal signal only when the PR-complete session is actually ready to close.',
  ].join('\n');
}

export async function writeTaskFile(
  run: Run,
  opts?: {
    skipCollisionCheck?: boolean;
    extraVars?: Record<string, string>;
    onProgress?: WriteTaskProgressFn;
  },
): Promise<string> {
  if (!run.slotId) throw new Error('No slot assigned — cannot write task');

  const emit = opts?.onProgress ?? (() => {});

  emit('substep', { name: 'load-config', detail: 'Loading slot + project config' });
  const slotVars = await loadSlotVars(run.slotId);
  const projectVars = await loadProjectVars(run.project);

  // Read worker template. A selected template version is render-only: it affects this
  // run's TASK.md and provenance, never the project template files themselves.
  const usesConfiguredCatalog = projectUsesExecutionTemplateCatalog(projectVars);
  if (!usesConfiguredCatalog && (run.executionTemplateId || run.executionTemplate)) {
    throw new Error(
      'Execution-template selection is only valid for a project with execution_templates configured.',
    );
  }
  if (usesConfiguredCatalog && run.taskTemplate) {
    throw new Error(
      'Configured execution-template projects require executionTemplateId, not taskTemplate.',
    );
  }
  if (usesConfiguredCatalog && !run.mode) {
    throw new Error('Configured execution-template selection requires an explicit run mode.');
  }
  if (run.skillsSourceOverride) {
    assertSkillsOverrideSlotHostCompatible(slotVars, run.skillsSourceOverride);
    await assertSkillsOverrideDisjointFromSlotRepo(slotVars.remoteRepo, run.skillsSourceOverride);
    await verifyResolvedSkillsSourceOverride(run.skillsSourceOverride);
  }
  const configuredTemplate = usesConfiguredCatalog
    ? await resolveConfiguredExecutionTemplateForRunSlot(projectVars, slotVars, {
        flowType: run.flowType,
        mode: run.mode,
        domain: run.domain,
        executionTemplateId: run.executionTemplateId,
        candidateTemplate: run.engineState?.evalExperiment?.candidateTemplate,
        skillsSourceOverride: run.skillsSourceOverride,
      })
    : undefined;
  const effectiveDomain =
    configuredTemplate?.effectiveDomain ?? resolveEffectiveDomain(run.domain, slotVars.domain);
  if (configuredTemplate && run.executionTemplate) {
    const currentReference = configuredTemplate.reference;
    if (
      currentReference.id !== run.executionTemplate.id ||
      currentReference.sourceId !== run.executionTemplate.sourceId ||
      currentReference.sha256 !== run.executionTemplate.sha256 ||
      currentReference.skillsSourceOverride?.digest !==
        run.executionTemplate.skillsSourceOverride?.digest
    ) {
      throw new Error(
        `Execution template changed after selection: expected ${run.executionTemplate.id} from ${run.executionTemplate.sourceId} at ${run.executionTemplate.sha256}, got ${currentReference.id} from ${currentReference.sourceId} at ${currentReference.sha256}. Preview or create the run again.`,
      );
    }
  }
  if (!configuredTemplate)
    throw new Error('Hosted tasks require a configured execution-template catalog.');
  const templateName = run.engineState?.evalExperiment?.candidateTemplate
    ? configuredTemplate.entry.relativePath
    : path.basename(configuredTemplate.entry.relativePath);
  const templatePath = configuredTemplate.entry.path;
  const template = configuredTemplate.markdown;
  const templateIdentity = parseProjectWorkerTemplateFileName(run.flowType, templateName);
  const templateProvenance = await buildTemplateProvenance({
    flowType: run.flowType,
    project: run.project,
    templatePath: run.engineState?.evalExperiment?.candidateTemplate
      ? configuredTemplate.entry.relativePath
      : templatePath,
    templateName,
    templateContent: template,
    templateVariant: templateIdentity?.variant,
    templateIsDefault: templateIdentity?.isDefault,
    templateSelectionSource: configuredTemplate.reason === 'explicit' ? 'explicit' : 'default',
    templateSelectionReason: configuredTemplate.reason,
    skillsSourceOverride: taskTemplateSkillsSource(
      configuredTemplate.reference,
      run.skillsSourceOverride,
    ),
    role: shouldApplyArtifactOnlyTaskPolicy(run) ? 'eval-candidate' : 'worker',
    source: configuredTemplate.entry.sourceKind === 'project' ? 'current-project' : 'external',
    projectRepoPath: path.dirname(configuredTemplate.entry.path),
  });

  // Inject mode preamble after first heading line (# Worker: Dev, # Session Context, etc.)
  const modePreamble =
    run.mode === 'autonomous'
      ? '> Autonomous execution: complete the authorized work. Respect task and repository approval requirements.'
      : run.flowType === 'pr-complete' && run.mode === 'interactive'
        ? '> Interactive PR-complete — reload prior PR/run context and perform the PR-complete work, then stop before terminal SIGNAL.json so the operator can take over.'
        : isLightweightInteractiveDevRun(run) && !isArtifactOnlyScriptedCommandRun(run)
          ? '> Interactive lightweight dev — operator may steer the session; keep CHECKLIST.md and inputs/dev-intake.json current, then wait for Farmslot operator completion.'
          : '> Human-operated — pauses at HUMAN GATE steps for approval.';
  // The execution template becomes CHECKLIST.md untouched and the preamble moves
  // to the TASK.md task document. Lightweight interactive dev is the one flow that
  // keeps the template in TASK.md: its CHECKLIST.md is the operator-agreed plan
  // written by writeInteractiveDevSidecars, and the template embeds that plan.
  // A scripted command run has no worker, so no operator plan or worker checklist either.
  const scriptedCommand = isArtifactOnlyScriptedCommandRun(run);
  const splitChecklist = scriptedCommand || !isLightweightInteractiveDevRun(run);

  // Build task folder — each run gets its own timestamped dir (allows comparison across runs).
  // Timestamp is MMDD-HHMMSS (seconds precision). Minute-only precision caused the E12 race
  // where two run.create calls within 60s for the same ticket generated identical dir names.
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const timestamp = `${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const tSlug = computeTicketSlug(run.ticketOrPr, run.flowType);
  const fDir = computeFlowDir(run.flowType);
  const variantSuffix = run.variant ? `-${computeTicketSlug(run.variant, run.flowType)}` : '';
  const baseFolderId = `${tSlug}${variantSuffix}-${timestamp}`;
  const tasksBaseDir = flowTaskBaseDir(run, projectVars.projectJson);

  // Collision pre-check: scan for existing dirs sharing the ticket+variant prefix.
  // Produces a readable error listing conflicting dirs. Skipped on retry (create-new
  // action after user resolves engine_collision decision).
  if (!opts?.skipCollisionCheck && existsSync(tasksBaseDir)) {
    try {
      const entries = await readdir(tasksBaseDir);
      const collisions = findTaskDirCollisions(
        entries,
        run.ticketOrPr,
        run.lane === 'comparison' ? run.variant : null,
        run.flowType,
      );
      if (collisions.length > 0) {
        throw new TaskCollisionError(collisions, tSlug);
      }
    } catch (err) {
      if (err instanceof TaskCollisionError) throw err;
      // readdir failure is non-fatal
    }
  }

  // Ensure parent exists (idempotent), then atomic leaf mkdir to close the race window
  // the pre-check leaves open. EEXIST on the leaf = race was lost; surface as collision
  // so the engine emits engine_collision instead of silently sharing a task dir.
  await mkdir(tasksBaseDir, { recursive: true });
  let taskFolderId = baseFolderId;
  let taskAbsDir = path.join(tasksBaseDir, taskFolderId);
  for (let suffix = 1; ; suffix++) {
    try {
      await mkdir(taskAbsDir, { recursive: false });
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      if (!opts?.skipCollisionCheck) {
        throw new TaskCollisionError([taskFolderId], tSlug);
      }
      if (suffix >= 99) {
        throw new Error(`Cannot allocate task dir: 99 collisions exhausted for ${baseFolderId}`);
      }
      taskFolderId = `${baseFolderId}-${suffix + 1}`;
      taskAbsDir = path.join(tasksBaseDir, taskFolderId);
    }
  }
  const taskRelDir = `${fDir}/${taskFolderId}`;
  await mkdir(path.join(taskAbsDir, 'assets'), { recursive: true });
  await mkdir(path.join(taskAbsDir, 'artifacts'), { recursive: true });
  await mkdir(path.join(taskAbsDir, 'inputs'), { recursive: true });

  const runtimeCapabilities = normalizeRawRuntimeCapabilities(
    projectVars.projectJson.runtime_capabilities,
  );
  await writeFile(
    path.join(taskAbsDir, RUNTIME_CAPABILITY_CATALOG_INPUT),
    `${JSON.stringify(
      {
        version: 1,
        ownerRunId: run.id,
        slotId: run.slotId,
        project: run.project,
        planningMustPrecedeAcquisition: true,
        providers: runtimeCapabilities?.providers ?? {},
      },
      null,
      2,
    )}\n`,
    'utf-8',
  );

  emit('substep', { name: 'inherited-context', detail: 'Resolving family-inherited context' });
  const inheritedContext = await materializeInheritedContext(run, taskAbsDir);

  emit('substep', { name: 'planning-context', detail: 'Resolving related planning context' });
  const planningContext = await resolveRunPlanningContext(run);
  const previousReviewPaths = await writePreviousReviewInputs(taskAbsDir, run);
  const staticReviewInstructionPaths = await writeStaticReviewInstructionInputs(
    taskAbsDir,
    projectVars,
    run,
  );

  // Build branch name
  const branch =
    run.branch || buildSmartBranch(run.flowType, run.ticketOrPr, undefined, undefined, run.variant);
  if (!scriptedCommand) await writeInteractiveDevSidecars(run, taskAbsDir, branch);

  // Build template variables
  let ticket = run.ticketData ?? {
    title: run.ticketOrPr,
    description: '',
    acceptanceCriteria: [],
    affectedArea: '',
    stepsToReproduce: [],
    screenshots: [],
    labels: [],
    source: 'manual' as const,
  };
  const originalCriteria =
    run.flowType === 'pr-complete' && run.acceptanceContractVersion === 1
      ? await originalPRCompletionCriteria(run)
      : undefined;
  if (originalCriteria) {
    ticket = { ...ticket, acceptanceCriteria: originalCriteria.map(({ text }) => text) };
    updateRun(run.id, { ticketData: ticket });
  }

  const screenshotsMd =
    ticket.screenshots.length > 0
      ? ticket.screenshots
          .map((s) => (s.startsWith('http') ? `![screenshot](${s})` : `![screenshot](assets/${s})`))
          .join('\n')
      : '_No screenshots_';

  const description = (ticket.description ?? '').trim();

  // ─── Source-agnostic ticket identity ───
  // TICKET = primary ref as a plain string ("PROJ-2863" or "owner/repo#123" or "")
  // TICKET_URL = deep link to the source (Jira browse URL, GitHub issue URL, or "")
  // Templates MUST use these generic names — NEVER hardcode JIRA/GITHUB_ISSUE.
  // This lets a future freeform/manual flow reuse the same template shape.
  // `jira.base_url` is typed but never validated, and this is now read for every
  // run rather than only Jira ones, so a non-string value must not throw here.
  const rawJiraBaseUrl = (projectVars.projectJson as any)?.jira?.base_url;
  const jiraBaseUrl: string = typeof rawJiraBaseUrl === 'string' ? rawJiraBaseUrl : '';
  // One browse base for this project: TICKET_URL and the linked-ticket fallback
  // below must not drift apart.
  const jiraBrowseBase = jiraBaseUrl ? `${jiraBaseUrl.replace(/\/$/, '')}/browse/` : '';
  let ticketRef = run.ticketOrPr;
  let ticketUrl = '';
  if (ticket.jiraKey) {
    ticketRef = ticket.jiraKey;
    ticketUrl = jiraBrowseBase ? `${jiraBrowseBase}${ticket.jiraKey}` : '';
  } else if (ticket.githubIssue) {
    ticketRef = ticket.githubIssue;
    const m = ticket.githubIssue.match(/^([^#]+)#(\d+)$/);
    if (m) ticketUrl = `https://github.com/${m[1]}/issues/${m[2]}`;
  }

  const vars: Record<string, string> = {
    RUN_ID: run.id,
    ...(['dev', 'fix-bug', 'qa'].includes(run.flowType) ? { FARM_RECIPE_SHAPE_FEEDBACK: '1' } : {}),
    // Missing legacy modes already use the human-operated preamble.
    MODE: run.mode ?? 'interactive',
    FAMILY_ID: run.familyId,
    SLOT: run.slotId!,
    SLOT_ID: run.slotId!,
    TICKET: ticketRef,
    TICKET_ID: ticketRef,
    TICKET_URL: ticketUrl,
    TITLE: ticket.title,
    TICKET_TITLE: ticket.title,
    BRANCH: branch,
    PR_NUMBER: '',
    TASK_DIR: `${resolveProjectTaskDirName(projectVars.projectJson)}/${taskRelDir}`,
    SESSION: slotVars.session,
    REPO: slotVars.remoteRepo,
    PLATFORM: slotVars.platform,
    ADB_SERIAL: slotVars.resourceVars.adb_serial ?? '',
    IOS_SIMULATOR: slotVars.resourceVars.simulator ?? '',
    WATCHER_PORT: slotVars.resourceVars.port ?? '',
    CDP_PORT: slotVars.resourceVars.cdp_port ?? '',
    RUNTIME_DIR: projectVars.runtimeDir || '.agent',
    RECIPE_DIR: projectVars.recipeDir || `${projectVars.runtimeDir || '.agent'}/recipes`,
    ARTIFACT_DIR: projectVars.artifactDir || '.task',
    DESCRIPTION: description || '_No description_',
    // One bullet per criterion, as the split TASK.md renders it.
    ACCEPTANCE_CRITERIA: renderAcceptanceCriteria(ticket.acceptanceCriteria),
    // Rendered from the same list that writes CHECKLIST.md, so the numbers a
    // worker reads in TASK.md are the numbers `mark N` targets. A configured
    // override changes the list; hardcoding steps in the template would leave
    // `mark 3` pointing at a step that no longer exists.
    // `**N. Text**` — number AND text inside the bold, matching dev.md. The schema
    // parser strips the first bold group and discards the rest of the line, so
    // `**N.** Text` yields a step named "N." with no label.
    INTERACTIVE_CHECKLIST: checklistForInteractiveDev(run)
      .map((item, index) => `- [ ] **${index + 1}. ${item}**`)
      .join('\n'),
    AFFECTED_AREA: ticket.affectedArea || '_Not specified_',
    SCREENSHOTS: screenshotsMd,
    COMMENTS:
      ticket.comments && ticket.comments.length > 0
        ? ticket.comments.map((c) => `- ${c}`).join('\n')
        : '_No comments_',
  };

  const defaultBranch = projectVars.projectJson.default_branch || DEFAULT_BRANCH;
  const publicationBase = ['pr-complete', 'update-branch', 'ci-fix'].includes(run.flowType)
    ? await publicationBaseForRun(run, defaultBranch)
    : undefined;
  const branchReplacements: Record<string, string> = publicationBase
    ? { PUBLICATION_BASE: publicationBase }
    : {};

  const farmslotDirForSlot = await farmslotDirectoryForSlot(slotVars);
  const runtimeBindings = { farmslot_dir: farmslotDirForSlot };

  // Run and slot values set above stay reserved: a slot var never replaces them.
  const reservedTaskVars = new Set(Object.keys(vars));
  // Project-level command snippets are part of the template contract. Keep them
  // in project.json so worker templates don't hardcode repo-local tool paths.
  if (projectVars.projectJson.vars) {
    for (const [key, rawValue] of Object.entries(projectVars.projectJson.vars)) {
      const rendered = publicationBase
        ? expandTemplateWithReservedLast(
            String(rawValue),
            slotVars,
            projectVars,
            branchReplacements,
            runtimeBindings,
          )
        : expandTemplate(String(rawValue), slotVars, projectVars, runtimeBindings);
      // A var value that does not fully resolve would smuggle raw {{...}}
      // into TASK.md past the template guard — fail the dispatch instead.
      const leftover = collectPlaceholderTokens(rendered);
      if (leftover.size > 0) {
        throw new Error(
          `Project var '${key}' for ${run.project} leaves unresolved placeholder(s): ` +
            [...leftover].join(', '),
        );
      }
      vars[key] = rendered;
      vars[key.toUpperCase()] = rendered;
    }
  }
  // Slot vars win over project vars (validated placeholder-free when the pool loads).
  for (const [key, value] of Object.entries(slotVars.templateVars ?? {})) {
    for (const name of [key, key.toUpperCase()]) {
      if (!reservedTaskVars.has(name)) vars[name] = value;
    }
  }

  const blindBrowserPort = run.engineState?.evalExperiment?.blind?.isolation?.browserCdpPort;
  if (blindBrowserPort !== undefined) vars.CDP_PORT = String(blindBrowserPort);

  // Build --label flags from project config
  const prLabels = (projectVars.projectJson as any)?.ci?.pr_labels as string[] | undefined;
  vars.PR_LABELS = prLabels?.length ? prLabels.map((l) => `--label "${l}"`).join(' ') : '';

  // Optional human gate suffix for PRs created by workers.
  // Templates opt in with {{PR_TITLE_SUFFIX}} so each farm can keep its own title shape
  // without breaking Conventional Commit title linters.
  vars.PR_TITLE_SUFFIX = formatPrTitleSuffix((projectVars.projectJson as any)?.ci?.pr_title_suffix);

  // Default branch for --base flag in gh pr create
  vars.DEFAULT_BRANCH = defaultBranch;
  Object.assign(vars, branchReplacements);

  // Use the same connected installation for task paths and configured commands.
  vars.farmslot_dir = farmslotDirForSlot;
  vars.FARMSLOT_DIR = farmslotDirForSlot;
  // Pack scripts run from the slot's selected node-support bundle (ADR-035),
  // the same root its hooks and fixtures use.
  const support = await ensureNodeSupportBundle(slotVars, projectVars.runtimeDir || '.agent', {
    projectVars,
  });
  vars.node_support_dir = support?.supportDir ?? farmslotDirForSlot;
  vars.NODE_SUPPORT_DIR = vars.node_support_dir;

  // ─── Linked tickets (plural, pre-rendered markdown) ───
  // A PR can reference multiple tickets ("Fixes PROJ-123, PROJ-456"). Templates
  // can't loop, so we pre-render two markdown blocks:
  //   LINKED_TICKETS      — bullet list of "- [ref](url) — title", dropping the
  //                         title when the run fetched no summary for that
  //                         ticket, and the link when no base resolves, which
  //                         leaves a bare "- ref"
  //   LINKED_DESCRIPTIONS — each ticket's full description, separated by ---
  // Both render as empty-state placeholder strings when there are no links.
  const linked = ticket.linkedTickets ?? [];
  // Ticket identities come from the one shared resolver, which merges the run's own
  // ref, the recorded linked tickets and the operator's additions. Reading
  // ticket.linkedTickets alone missed both: only the PR-data path fills it, so dev
  // and fix-bug got no section, and operator refs live on the run and reached no
  // task document on any flow. The resolver answers both which refs this run
  // names and where each one points, from a recorded ticket URL or the run's own
  // Jira link; the project's browse base covers the case where it has neither,
  // and with no base the ref stays unlinked rather than inventing a host.
  // Recorded tickets keep the order the fetch recorded them in, so a PR-bound
  // run's bullets stay where they were when its first linked key's fetch failed
  // and a later key became `jiraKey`, which `runLinkedTicketRefs` leads with.
  // This stays in the document builder: the resolver's own order feeds
  // `references`, whose leading-source contract the UI depends on.
  const recordedOrder = new Map(linked.map((entry, at) => [entry.ref.toUpperCase(), at]));
  const linkedView = runLinkedTicketsView(run)
    .tickets.filter((entry) => entry.named)
    .sort(
      (left, right) =>
        (recordedOrder.get(left.ref) ?? recordedOrder.size) -
        (recordedOrder.get(right.ref) ?? recordedOrder.size),
    )
    .map((entry) => {
      const url = entry.url ?? (jiraBrowseBase ? `${jiraBrowseBase}${entry.ref}` : null);
      return `- ${url ? `[${entry.ref}](${url})` : entry.ref}${entry.title ? ` — ${entry.title}` : ''}`;
    });
  vars.LINKED_TICKETS = linkedView.length > 0 ? linkedView.join('\n') : '_No linked tickets_';
  vars.LINKED_DESCRIPTIONS =
    linked.length > 0
      ? linked
          .map(
            (t) =>
              `### ${t.ref}${t.title ? ` — ${t.title}` : ''}\n\n${t.description || '_No description_'}`,
          )
          .join('\n\n---\n\n')
      : '_No linked tickets_';

  // PR-specific vars (review-pr, pr-complete, update-branch).
  if (
    run.flowType === 'review-pr' ||
    run.flowType === 'pr-complete' ||
    run.flowType === 'update-branch'
  ) {
    const prMatch = run.ticketOrPr.match(/#?(\d+)$/);
    const prNumber = prMatch?.[1] ?? '';
    const repoMatch = run.ticketOrPr.match(/^([^#]+)#/);
    const repo = repoMatch?.[1] ?? '';

    vars.PR_NUMBER = prNumber;
    vars.PR_TITLE = ticket.title;
    vars.PR_BRANCH = run.branch || branch;
    vars.GH_REPO = repo;
    vars.PR_URL = repo && prNumber ? `https://github.com/${repo}/pull/${prNumber}` : '';
    vars.PR_BODY = ticket.description || '';
    vars.REVIEW_TIER = run.reviewTier || 'standard';
    vars.RECIPE_STRATEGY = opts?.extraVars?.RECIPE_STRATEGY ?? '';
    // Branch-update strategy for the update-branch flow (rebase | merge |
    // project-default). Rendered into the worker template so the worker records
    // the selected strategy in its outcome artifact and, for project-default,
    // resolves rebase-vs-merge against project force-push policy at runtime.
    // Guard against a malformed persisted value so the template never renders junk.
    vars.BRANCH_UPDATE_STRATEGY = isBranchUpdateStrategy(run.branchUpdateStrategy)
      ? run.branchUpdateStrategy
      : 'project-default';
    const integration = ticket.prIntegration;
    vars.PR_MERGEABLE = integration?.mergeable ?? 'UNKNOWN';
    vars.PR_MERGE_STATE = integration?.mergeStateStatus ?? 'UNKNOWN';
    vars.PR_INTEGRATION_NOTE =
      integration?.note ??
      'GitHub merge state not fetched — review the PR diff; comment on merge readiness if relevant.';
  }

  // pr-complete pre-fetches GitHub comments so {{COMMENT_SUMMARY}} + {{HAS_RECIPE}}
  // resolve in TASK.md instead of leaking as literal placeholders. Worker still
  // re-fetches in step 4; this is a context preview, not an authoritative list.
  if (run.flowType === 'pr-complete') {
    const prNumParsed = parseInt(vars.PR_NUMBER, 10);
    // HAS_RECIPE is local-only (orchestrator artifacts dir) and survives a fetch
    // failure, so compute it once outside the try/catch.
    vars.HAS_RECIPE = existsSync(path.join(taskAbsDir, 'artifacts', 'recipe.json')) ? 'yes' : 'no';
    // Always set RECIPE_SOURCE so the worker template's `{{RECIPE_SOURCE}}`
    // substitution never leaks the literal placeholder. The trusted path
    // (family-inheritance produced a recipe) gets a positive label; the
    // PR-body extraction branches below overwrite when they fire. Empty
    // string when there's neither inherited recipe nor extraction attempt.
    vars.RECIPE_SOURCE = vars.HAS_RECIPE === 'yes' ? 'family-inherited' : '';
    emit('substep', {
      name: 'pr-comments',
      detail: `Fetching PR #${vars.PR_NUMBER} comments + reviews`,
    });
    if (run.executionTemplate?.firstSubtask === 'derive-acceptance') {
      if (!run.acceptanceRegistration) {
        const intake = await fetchPRCompletionIntake(vars.GH_REPO, prNumParsed);
        const initialContext = run.engineState?.interactiveDev?.initialContext;
        const sources = [...intake.sources];
        if (initialContext?.trim())
          sources.push({
            id: `dispatch:${run.id}`,
            kind: 'instruction',
            body: initialContext,
            version: createHash('sha256').update(initialContext).digest('hex'),
          });
        await persistRunNow(
          updateRun(run.id, {
            acceptanceRegistration: initializeAcceptanceRegistration(
              run.id,
              originalCriteria ?? [],
              sources,
              intake.identity,
            ),
          }),
          'PR completion acceptance intake frozen',
        );
      }
      const registration = run.acceptanceRegistration;
      if (!registration) throw new Error('PR completion: acceptance registration was not retained');
      const rows = completionCommentRows(registration);
      vars.COMMENT_SUMMARY = renderCommentSummary(rows);
      await writeFile(
        path.join(taskAbsDir, ACCEPTANCE_REGISTRATION_INPUT),
        `${JSON.stringify({ schemaVersion: 1, generation: run.engineState?.generation ?? 0, registration }, null, 2)}\n`,
      );
      await writeFile(
        path.join(taskAbsDir, 'inputs', 'pr-comments.json'),
        `${JSON.stringify(rows, null, 2)}\n`,
      );
    } else
      try {
        const ctx = await buildPRCompleteContext(vars.GH_REPO, prNumParsed, taskAbsDir);
        vars.COMMENT_SUMMARY = ctx.commentSummary;
        if (ctx.rows.length > 0) {
          await writeFile(
            path.join(taskAbsDir, 'inputs', 'pr-comments.json'),
            JSON.stringify(ctx.rows, null, 2),
            'utf-8',
          );
        }
      } catch (err) {
        // Fetch failure is recoverable — worker re-fetches in step 4. Surface the
        // miss in the prompt so the worker doesn't act on stale context.
        console.warn(`[task-writer] pr-complete pre-fetch failed: ${(err as Error).message}`);
        vars.COMMENT_SUMMARY = `_Pre-fetch failed (${(err as Error).message}). Worker MUST fetch comments in step 4._`;
      }

    // Last-resort: extract root and dependency recipes from the PR body via LLM. Only
    // runs when family inheritance produced no recipe — covers human-authored
    // PRs where farmslot has no fix-bug/dev ancestor in the family chain.
    // Skip when the worker template doesn't consume the provenance gate — the
    // RECIPE_SOURCE value now lives in the TASK.md Task block, so the checklist
    // references it by name rather than as a {{RECIPE_SOURCE}} placeholder.
    // Without the gate the staged recipe goes nowhere and the LLM call is wasted
    // (e.g. projects/farmslot-farm has no recipe runner and its pr-complete.md
    // never mentions RECIPE_SOURCE).
    if (vars.HAS_RECIPE === 'no' && vars.PR_BODY && template.includes('RECIPE_SOURCE')) {
      emit('substep', {
        name: 'pr-body-recipe-llm',
        detail: 'Extracting root + dependency recipes from PR body (LLM)',
      });
      try {
        const extraction = await extractRecipeFromPRBody(vars.PR_BODY);
        if (extraction.bundle) {
          await materializeExtractedRecipe(extraction.bundle, taskAbsDir);
          // HAS_RECIPE intentionally stays 'no' — the recipe is staged at
          // inputs/inherited/ but NOT seeded into artifacts/recipe.json.
          // RECIPE_SOURCE='pr-body-llm' tells the worker template to run
          // its provenance gate: read + validate the staged recipe, and
          // copy to artifacts/ only if the trust check passes (then the
          // worker re-evaluates HAS_RECIPE on disk before running step
          // 10's recipe path).
          vars.RECIPE_SOURCE = 'pr-body-llm';
          console.log(
            `[task-writer] pr-body recipe staged for ${run.ticketOrPr} (untrusted, gated): 1 root + ${Object.keys(extraction.bundle.recipes).length} dependencies at inputs/inherited/`,
          );
        } else {
          // Surface the reason so operators can distinguish "model truncated"
          // from "no recipe in body" without grepping logs. The worker
          // template can render this verbatim under {{RECIPE_SOURCE}} when
          // HAS_RECIPE stays 'no'.
          vars.RECIPE_SOURCE = `pr-body-llm-${extraction.reason}`;
          console.log(
            `[task-writer] pr-body recipe extraction skipped for ${run.ticketOrPr}: ${extraction.reason}${extraction.stopReason ? ` (stopReason=${extraction.stopReason})` : ''}`,
          );
        }
      } catch (err) {
        vars.RECIPE_SOURCE = 'pr-body-llm-error';
        console.warn(`[task-writer] pr-body recipe extraction failed: ${(err as Error).message}`);
      }
    }
  }

  // Read-only reference checkouts this task is compared against: one per
  // `reference_repos` key, as a sibling of the slot checkout. Probed on the machine
  // that runs the task, not on the gateway — a remote slot's siblings are not this
  // host's. A key that machine has not cloned is reported absent and binds an empty
  // path; it is never substituted with that project's slot checkout, which is a
  // working tree other runs branch-switch and rewrite.
  const referenceCheckouts = await resolveReferenceCheckouts(
    slotVars,
    projectVars.projectJson.reference_repos,
    slotVars.remoteRepo,
  );
  for (const reference of referenceCheckouts) {
    const bound = reference.present ? reference.path : '';
    vars[`${reference.name}_repo`] = bound;
    vars[`${reference.name.toUpperCase()}_REPO`] = bound;
  }
  // Templates of projects that declare no mobile reference still render the variable.
  vars.MOBILE_REPO ??= '';
  vars.mobile_repo ??= vars.MOBILE_REPO;

  emit('substep', {
    name: 'render-template',
    detail: `Rendering ${path.basename(taskAbsDir)}/${splitChecklist ? EXECUTION_CHECKLIST_DOCUMENT : 'TASK.md'}`,
  });
  const localCheck = getProjectField(projectVars.projectJson, 'ci.local_check') || '';
  const blindBase = run.engineState?.evalExperiment?.blind?.baseSha;
  vars['ci.local_check'] = localCheckWithBaseRef(localCheck, blindBase);
  vars.CI_PARITY_CHECKLIST =
    splitChecklist && !scriptedCommand ? EXECUTION_CHECKLIST_DOCUMENT : 'TASK.md';
  if (publicationBase) {
    vars.FARMSLOT_GIT_PUSH_TIMEOUT_MS = String(await gitPushTimeoutMs(slotVars));
    const operation = await prepareBranchMaintenance(run, slotVars, defaultBranch);
    if (operation) {
      vars.BRANCH_UPDATE_CONTEXT = JSON.stringify(operation);
      vars.PUBLICATION_PARENT_BASE_SHA = operation.replayBoundarySha;
      vars.PUBLICATION_PARENT_HEAD_SHA = operation.authorityHeadSha;
    }
  }

  const taskFilePath = path.join(taskAbsDir, 'TASK.md');
  // Gateway-owned context (family scope, PR-complete handoff, runtime capability
  // plan, related planning context, review contract) is appended to the document
  // the worker opens first: TASK.md in both layouts.
  const appendTaskContext = async (base: string): Promise<string> => {
    const runContract = runContractSection(run, vars.TASK_DIR);
    const withRunContract = runContract ? `${base.trimEnd()}\n\n${runContract}\n` : base;
    const stack = stackSection(run);
    const withStack = stack ? `${withRunContract.trimEnd()}\n\n${stack}\n` : withRunContract;
    const withInheritedContext = inheritedContext
      ? `${withStack.trimEnd()}\n${buildFollowUpScopeContractSection(vars.TASK_DIR, inheritedContext)}\n`
      : withStack;
    const withInteractivePrCompleteHandoff =
      run.flowType === 'pr-complete' && run.mode === 'interactive'
        ? `${withInheritedContext.trimEnd()}\n${buildInteractivePrCompleteHandoffSection(vars.TASK_DIR)}\n`
        : withInheritedContext;
    // Related planning context is frozen into inputs/ before it is rendered, so the
    // review brief can quote the same snapshot hash the worker saw.
    if (planningContext) await writePlanningContextInput(taskAbsDir, planningContext);
    const withRuntimeContext = appendRuntimeCapabilityAndPlanningContext(
      withInteractivePrCompleteHandoff,
      vars.TASK_DIR,
      runtimeCapabilities?.providers ?? null,
      planningContext,
    );
    return `${withRuntimeContext.trimEnd()}${run.acceptanceRegistration ? `\n${acceptanceDerivationInstructions()}` : ''}\n${buildReviewExecutionContract(run, previousReviewPaths, staticReviewInstructionPaths)}\n${buildQaTaskSection(vars.TASK_DIR, run)}`;
  };

  const isPrFlow = ['review-pr', 'pr-complete', 'update-branch'].includes(run.flowType);
  const handoffSourceKind: HandoffSourceKind =
    run.flowType === 'qa' && run.qaSource
      ? 'github-pr'
      : ticket.jiraKey
        ? 'jira'
        : ticket.githubIssue
          ? 'github-issue'
          : isPrFlow
            ? 'github-pr'
            : 'text';
  const addendum = await readTaskDocumentAddendum(projectVars.projectTemplatesDir);
  const { executionTemplate: _reference, ...portableProvenance } = templateProvenance;
  // A node older than OPERATOR_NOTE_RUNTIME_VERSION ignores `operatorNote` and would
  // drop the note entirely, so it keeps the old end-of-document section until it is
  // redeployed. An unreported runtime counts as old.
  const nodeRendersOperatorNote = releaseAtLeast(
    getNode(slotVars.machine)?.runtimeVersion,
    OPERATOR_NOTE_RUNTIME_VERSION,
  );
  const additions =
    (await appendTaskContext('')) +
    (nodeRendersOperatorNote ? '' : taskNoteSection(run.taskNote)) +
    (run.engineState?.evalExperiment?.blind?.executionPolicy === 'normal-slot'
      ? '\nDo not look up the original answer: do not fetch or read newer Git history, reference PRs or patches, earlier task artifacts, or other checkouts to find the fix.\n'
      : '') +
    (run.flowType === 'review-pr'
      ? `\n\n${renderApprovalPolicy(projectVars.projectJson.approvalPolicy)}\n\n${renderReviewResultInstructions('artifacts/review-result.json')}`
      : '');
  const taskDocumentAdditions =
    !splitChecklist && vars.MODE === 'interactive'
      ? `${additions}\n${buildOperatorWaitInstructions(vars.TASK_DIR)}\n`
      : additions;
  const workerTerminalConfig = readWorkerTerminalProjectConfig(
    projectVars.projectJson as Record<string, unknown>,
  );
  // A scripted command run has no worker: no pack checklist, and its proof is the
  // command's result record rather than the worker gates the project declares.
  const terminalContract = resolveWorkerTerminalContract(workerTerminalConfig, run.flowType, {
    mode: run.mode ?? undefined,
    ...(run.engineState?.evalExperiment?.blind?.proof ? { proofMeasurement: true } : {}),
    ...(scriptedCommand ? { scriptedCommand: true } : {}),
  });
  if (
    run.flowType === 'review-pr' &&
    !terminalContract.commands.complete.artifacts.includes('artifacts/review-result.json')
  )
    terminalContract.commands.complete.artifacts.push('artifacts/review-result.json');
  terminalContract.recordedEvidenceContractVersion = run.recordedEvidenceContractVersion ?? 0;
  if (run.acceptanceContractVersion === 1) {
    terminalContract.acceptanceContractVersion = 1;
  }
  const humanGate =
    run.steps.some((step) => step.name === 'human-gate' && step.status !== 'skipped') &&
    humanGateEnabled(run.flowType, run.mode ?? undefined, projectVars.projectJson);
  terminalContract.claimReviewGate =
    humanGate ||
    (runOutputReviewEnabled(run) && Boolean(terminalContract.commands.complete.report));
  // ADR-062 Amendment 18: only a publication code review can check a `review` claim.
  terminalContract.publicationReview =
    humanGate && run.steps.some((step) => step.name === 'review' && step.status !== 'skipped');
  // An eval trial that declares `review: false` runs in an unattended batch: no
  // reviewer reads its output and no operator watches its gate, so a refused
  // completion would park until someone noticed. The worker ends the run with
  // the refusal instead, and the trial stays scorable.
  if (run.engineState?.evalExperiment?.review === false)
    terminalContract.unattendedCompletion = true;

  const taskData: Omit<TaskInitSpec, 'execution' | 'markCommand' | 'template'> = {
    taskDir: path.posix.join(slotVars.remoteRepo, vars.TASK_DIR),
    taskDirLabel: vars.TASK_DIR,
    flow: run.flowType,
    platform: slotVars.platform,
    runMode: run.mode ?? undefined,
    domain: effectiveDomain ?? undefined,
    task: {
      title: ticket.title,
      description,
      sourceKind: handoffSourceKind,
      acceptanceCriteria: ticket.acceptanceCriteria,
      affectedArea: ticket.affectedArea || '',
      screenshotsMarkdown: screenshotsMd,
      commentsMarkdown: vars.COMMENTS,
      linkedTicketsMarkdown: vars.LINKED_TICKETS,
      linkedDescriptionsMarkdown: vars.LINKED_DESCRIPTIONS,
      commentSummaryMarkdown: vars.COMMENT_SUMMARY,
      ticket: ticketRef,
      sourceRef: ticketUrl || vars.PR_URL || undefined,
    },
    handoff: {
      attemptId: run.id,
      surface: 'farmslot',
      project: run.project,
      repo: portableProjectRepo(projectVars.projectJson as Record<string, unknown>),
      startedAt: templateProvenance.renderedAt,
      templateProvenance: portableProvenance,
    },
    vars,
    modePreamble,
    addendum: addendum?.content ?? null,
    taskDocumentAdditions,
    terminalContract,
    bugInput: run.ticketData ?? undefined,
    // The operator's note is an override: the renderer puts it ahead of the task and
    // gives it a checklist step, instead of tacking it onto the end of the document.
    ...(run.taskNote && nodeRendersOperatorNote ? { operatorNote: run.taskNote } : {}),
    ...(referenceCheckouts.length ? { referenceCheckouts } : {}),
    ...(splitChecklist
      ? {}
      : {
          operatorPlan: await readFile(path.join(taskAbsDir, EXECUTION_CHECKLIST_DOCUMENT), 'utf8'),
        }),
    artifactOnlyReplay: artifactOnlyReplayForRun(run),
  };
  if (run.acceptanceContractVersion === 1) {
    const checker = await agentRuntimeScriptForSlot(slotVars, 'acceptance-contract.cjs');
    const checkCmd = farmNodeCommand(
      `-e ${shellQuote('process.exit(require(process.argv[1]).ACCEPTANCE_CONTRACT_VERSION === 1 ? 0 : 1)')} ${shellQuote(checker)}`,
      slotVars,
    );
    const capability = await execOnSlot(slotVars, checkCmd, { timeout: 10_000 });
    if (capability.exitCode !== 0)
      throw new Error(
        'PR-completion acceptance requires runtime contract version 1; update the node before dispatch.',
      );
  }
  // The node producer imports project tooling from the slot checkout, which prepare
  // has not checked out or installed yet: freeze its input (ADR-068 Amendment 7).
  const input: HostedTaskInput = {
    ...(run.metrics.runner === 'scripted' ? { runner: 'scripted' } : {}),
    ...(scriptedCommand ? { scriptedCommand: true } : {}),
    binding: projectVars.projectJson.recipe?.provider ? 'project' : 'static',
    task: taskData,
    template: configuredTemplate,
    ...(run.engineState?.evalExperiment?.candidateTemplate
      ? { candidateTemplateMarkdown: template }
      : {}),
  };
  // Refuse an oversized request now rather than after prepare.
  hostedTaskRequest(slotVars.slotId, input);
  const frozen = JSON.stringify({ runId: run.id, slotId: run.slotId, input });
  const frozenPath = path.join(taskAbsDir, TASK_INIT_INPUT);
  await writeFile(`${frozenPath}.tmp`, frozen, { mode: 0o600 });
  await rename(`${frozenPath}.tmp`, frozenPath);

  // Download Jira image attachments to assets/
  if (run.ticketData?.jiraKey) {
    try {
      const jiraConfig = (projectVars.projectJson as Record<string, unknown>).jira as
        | { base_url: string; email_env?: string; api_token_env?: string }
        | undefined;
      if (jiraConfig?.base_url) {
        const { downloadJiraAttachments } = await import('../external/jira.js');
        const assetsDir = path.join(taskAbsDir, 'assets');
        const downloaded = await downloadJiraAttachments(run.ticketData.jiraKey, assetsDir, {
          baseUrl: jiraConfig.base_url,
          emailEnv: jiraConfig.email_env,
          apiTokenEnv: jiraConfig.api_token_env,
        });
        console.log(`[task-writer] downloaded ${downloaded.length} image(s) to assets/`);
      }
    } catch (err) {
      console.warn(`[task-writer] image download failed: ${(err as Error).message}`);
    }
  }

  console.log(`[task-writer] froze task initialization for ${taskFilePath}`);
  return taskFilePath;
}

export async function readFrozenTaskInit(
  taskFile: string,
): Promise<{ runId: string; slotId: string; input: HostedTaskInput }> {
  return JSON.parse(await readFile(path.join(path.dirname(taskFile), TASK_INIT_INPUT), 'utf8'));
}

interface WrittenTaskTicketOwner {
  mirrorDir: string;
  slot: SlotLocality;
  taskDir: string;
}

async function writtenTaskTicketOwner(run: Run): Promise<WrittenTaskTicketOwner> {
  if (!run.taskFile) throw new Error('Ticket refresh requires a registered task');
  const mirrorDir = path.dirname(run.taskFile);
  const vars = run.slotId ? await loadSlotVars(run.slotId) : undefined;
  const slot = vars ?? ORCHESTRATOR_LOCALITY;
  const relative = vars ? await resolveWorkerTaskDir(vars, run.project, run.taskFile) : null;
  if (run.slotId && !relative)
    throw new Error('Ticket refresh worker task directory is unavailable');
  const taskDir = vars ? path.posix.join(vars.remoteRepo, relative!) : mirrorDir;
  return { mirrorDir, slot, taskDir };
}

export async function readWrittenTaskAcceptanceState(
  run: Run,
  previousCriteria: readonly string[] = [],
  criteria: readonly string[] = [],
): Promise<TaskAcceptanceState> {
  const { slot, taskDir } = await writtenTaskTicketOwner(run);
  return inspectTaskAcceptanceState({
    handoff: await slotReadFile(slot, path.join(taskDir, 'inputs/handoff.json')),
    runId: run.id,
    project: run.project,
    flow: run.flowType,
    previousCriteria,
    criteria,
  });
}

/** Refresh the producer-owned acceptance inputs without reinitializing authored work or receipts. */
export async function refreshWrittenTaskTicket(
  run: Run,
  ticket: RunTicketData,
  previousCriteria: readonly string[],
  owns: () => Promise<boolean>,
): Promise<void> {
  if (!run.taskFile) throw new Error('Ticket refresh requires a registered task');
  const { mirrorDir, slot, taskDir } = await writtenTaskTicketOwner(run);
  const refreshed = refreshTaskAcceptanceInputs({
    handoff: await slotReadFile(slot, path.join(taskDir, 'inputs/handoff.json')),
    taskMarkdown: await slotReadFile(slot, path.join(taskDir, 'TASK.md')),
    runId: run.id,
    project: run.project,
    flow: run.flowType,
    previousCriteria,
    criteria: ticket.acceptanceCriteria,
  });
  const files = [
    { path: 'inputs/handoff.json', text: refreshed.handoff },
    { path: 'TASK.md', text: refreshed.taskMarkdown },
    { path: 'inputs/bug-input.json', text: `${JSON.stringify(ticket, null, 2)}\n` },
  ];
  // The private replay request stays on the gateway; it is never sent to the worker.
  let frozenInput: string | undefined;
  if (existsSync(path.join(mirrorDir, TASK_INIT_INPUT))) {
    const frozen = await readFrozenTaskInit(run.taskFile);
    if (frozen.runId !== run.id || frozen.slotId !== run.slotId)
      throw new Error('Ticket refresh frozen task input belongs to another run or slot');
    frozen.input.task.task = {
      ...frozen.input.task.task,
      title: ticket.title,
      description: ticket.description,
      acceptanceCriteria: ticket.acceptanceCriteria,
    };
    frozen.input.task.bugInput = ticket;
    frozenInput = `${JSON.stringify(frozen)}\n`;
  }
  if (!(await owns())) throw new Error('Ticket refresh lost its task owner');
  for (const file of files)
    await slotWriteFileAtomic(slot, path.join(taskDir, file.path), file.text);
  if (run.slotId)
    for (const file of files)
      await slotWriteFileAtomic(ORCHESTRATOR_LOCALITY, path.join(mirrorDir, file.path), file.text);
  if (!(await owns())) throw new Error('Ticket refresh lost its task owner');
  if (frozenInput !== undefined) {
    const frozenPath = path.join(mirrorDir, TASK_INIT_INPUT);
    await writeFile(`${frozenPath}.tmp`, frozenInput, { mode: 0o600 });
    await rename(`${frozenPath}.tmp`, frozenPath);
  }
  await syncAcceptanceExecutionContract(run, slot, taskDir, mirrorDir, owns, []);
}

/** Submit the frozen input on the prepared slot, then write what reads the produced task. */
export async function initializeWrittenTask(
  run: Run,
  opts?: { initializeTask?: typeof initializeHostedTaskOnSlot },
): Promise<void> {
  if (!run.slotId || !run.taskFile) throw new Error('Task initialization requires its slot');
  const taskAbsDir = path.dirname(run.taskFile);
  const frozen = await readFrozenTaskInit(run.taskFile);
  if (frozen.runId !== run.id || frozen.slotId !== run.slotId)
    throw new Error('The frozen task input belongs to another run or slot; replay write-task.');
  const slotVars = await loadSlotVars(run.slotId);
  const executionTemplate = await (opts?.initializeTask ?? initializeHostedTaskOnSlot)(
    slotVars,
    taskAbsDir,
    frozen.input,
    run,
    { deferSidecars: true },
  );
  let deliveredSidecars: readonly string[] = [];
  if (run.acceptanceContractVersion === 1) {
    const taskDir = opts?.initializeTask ? taskAbsDir : frozen.input.task.taskDir;
    deliveredSidecars = await syncAcceptanceExecutionContract(
      run,
      opts?.initializeTask ? ORCHESTRATOR_LOCALITY : slotVars,
      taskDir,
      taskAbsDir,
      async () =>
        Boolean(opts?.initializeTask) || ownsRunTaskWrite(await readSlotRow(run.slotId!), run.id),
      [],
    );
  }

  await writeQaInput(taskAbsDir, { ...run, executionTemplate });

  if (!opts?.initializeTask)
    // Acceptance revisions were delivered and confirmed above. All remaining
    // sidecars travel once, after QA has read the producer's final template.
    await syncHostedTaskSidecars(
      slotVars,
      taskAbsDir,
      frozen.input.task.taskDir,
      deliveredSidecars,
      run,
    );
}

/**
 * Parse a rendered TASK.md template into a TaskSchema.
 * See docs/reference/template-variables.md (§ TASK format) for the full format spec.
 *
 * - Checkboxes (`- [ ]` / `- [x]`) are steps — the only required element
 * - Any heading (`##`, `###`, `####`) groups subsequent checkboxes into a phase
 * - `<details>` blocks are skipped (reference sections)
 * - Headings with no checkboxes below them are pruned
 * - Checkboxes before any heading go into a "Checklist" phase
 */
export function generateTaskSchema(templateContent: string, flowType: string): TaskSchema {
  // Shared enumeration (skip sections, <details>, code fences) lives in
  // @farmslot/protocol — the same logic the progress parser and the agent
  // `mark` helper use, so schema indices always match marked boxes.
  const phases: TaskSchemaPhase[] = [];
  let currentPhase: TaskSchemaPhase | null = null;
  let currentPhaseIndex: number | null = null;
  let totalSteps = 0;

  for (const item of enumerateChecklistCheckboxes(templateContent)) {
    if (!currentPhase || currentPhaseIndex !== item.phaseIndex) {
      // Checkboxes before any heading go into a default "Checklist" phase.
      currentPhase = { name: item.phase ?? 'Checklist', steps: [] };
      currentPhaseIndex = item.phaseIndex;
      phases.push(currentPhase);
    }
    totalSteps = item.stepNumber;
    currentPhase.steps.push({ index: item.stepNumber, name: checklistStepName(item.rawLabel) });
  }

  // Extract title from first H1 or H2
  let title = flowType;
  const titleMatch = templateContent.match(/^##?\s+(.+)/m);
  if (titleMatch) {
    title = titleMatch[1].trim();
  }

  return {
    flowType,
    title,
    totalSteps,
    phases,
  };
}
