import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { GIT_DIFF_COMMAND } from '@farmslot/agent-runtime/scripts/git-diff.cjs';
import { buildDiffScopePacket } from '@farmslot/agent-runtime/scripts/review-diff-scope.cjs';
import {
  ACCEPTANCE_STATUS_ARTIFACT,
  DEFAULT_BRANCH,
  DEFAULT_TASK_DIR,
  type EvidenceManifest,
  PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES,
  type ReviewDiffSnapshot,
  type ReviewIssue,
  type ReviewMode,
  type ReviewValidationDepth,
  type Run,
  ticketCriteriaAsRegistered,
} from '@farmslot/protocol';
import { literalReplacement } from '@farmslot/protocol/scripts/literal-replacement.mjs';
import { expandSourceBindings, referenceRepoPath } from '@farmslot/slot-config';

import {
  getOrchestratorTaskRoot,
  getProjectField,
  loadProjectVars,
  loadSlotVars,
  resolveProjectRuntimeDir,
  resolveProjectTaskDirName,
  resolveTaskRelDir,
} from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { withFarmGitConfig } from '../core/farm-git.js';
import {
  assertNoUnknownPlaceholders,
  expandTemplate,
  knownTemplatePlaceholders,
} from '../core/hooks.js';
import { GatewayMethodError } from '../core/method-error.js';
import { shellQuote } from '../core/tmux.js';
import { projectWorkerTemplatePath } from '../core/worker-templates.js';
import {
  blindIsolation,
  blindReferences,
  judgeReferences,
  workerFindings,
} from '../evals/worker-isolation.js';
import { remoteBranchRefspec } from '../methods/slot/slot-tracking.js';
import { PUBLISH_PACKAGE_MAX_DEPTH } from '../run-completion/publish-package-scope.js';
import { buildReviewPlanningBrief } from '../run-engine/review-artifacts.js';
import { publicationBaseForRun } from '../run-engine/stack-base.js';
import { getRun } from '../runs/store.js';
import { ledgerFromArtifactText } from '../tasks/acceptance-status.js';
import { renderRoleTemplate, supportDirTemplateVars } from '../tasks/agent-runtime-script.js';
import { REVIEW_FIX_CHECKLIST_TARGET } from '../tasks/checklist-target.js';
import { resolveConfiguredExecutionTemplateForSlot } from '../tasks/execution-template-catalog.js';

import { loadReviewApprovalPolicy } from './approval-policy.js';
import {
  buildDescriptionCheckSection,
  type DescriptionCheckFinding,
  descriptionCheckFindings,
} from './description-check.js';
import { reviewBudgetScopeBrief } from './review-round-budget.js';
import { parseReviewMode } from './session-mode.js';
import {
  renderReviewTemplatePaths,
  reviewFeedbackFileList,
  reviewFeedbackPathsForFix,
  type ReviewTemplatePaths,
} from './template-paths.js';

interface ReviewConfig {
  enabled: boolean;
  runner?: string;
  model?: string;
  effort?: string;
  max_retries?: number;
  review_timeout_min?: number;
  review_inactivity_timeout_min?: number;
  mode?: ReviewMode;
}

async function readReviewArtifact(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  file: string,
): Promise<string | null> {
  const quoted = shellQuote(file);
  const result = await execOnSlot(
    vars,
    `if [ -f ${quoted} ]; then cat ${quoted}; else exit 66; fi`,
    { cwd: '/', timeout: 30_000 },
  );
  if (result.exitCode === 66) return null;
  if (result.exitCode !== 0) throw new Error(`Review artifact read failed: ${result.stderr}`);
  return result.stdout;
}

/** Diffs past this size are cut for the pre-check scan; the reviewer still reads them whole. */
const PRE_CHECK_DIFF_BYTES = 5_000_000;

/**
 * Reads the final description, commit subjects, diff and evidence manifest on
 * the slot and scans them. Never fails the review: a read that does not work
 * becomes a "not run" line the reviewer sees.
 */
async function runDescriptionPreCheck(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  taskDir: string,
  baseBranch: string,
  evidenceManifest: EvidenceManifest | null,
): Promise<DescriptionCheckFinding[] | { unavailable: string }> {
  const base = `origin/${baseBranch}`;
  const inRepo = (command: string) =>
    execOnSlot(vars, withFarmGitConfig(`cd ${shellQuote(vars.remoteRepo)} && ${command}`), {
      timeout: 60_000,
    });
  try {
    // A failed fetch still leaves the remote-tracking ref the checkout has.
    await inRepo(`git fetch origin ${shellQuote(remoteBranchRefspec(baseBranch))}`);
    // Through a file, not a pipe: `head` would hide a failing diff.
    const diff = await inRepo(
      `t=$(mktemp) && { ${GIT_DIFF_COMMAND} ${shellQuote(`${base}...HEAD`)} > "$t"; s=$?; head -c ${PRE_CHECK_DIFF_BYTES} "$t"; rm -f "$t"; exit $s; }`,
    );
    const log = await inRepo(`git log --format=%s ${shellQuote(`${base}..HEAD`)}`);
    if (diff.exitCode !== 0 || log.exitCode !== 0)
      return { unavailable: `could not read the diff against ${base}` };
    const description = await inRepo(`cat ${shellQuote(`${taskDir}/artifacts/pr-description.md`)}`);
    return descriptionCheckFindings({
      description: description.exitCode === 0 ? description.stdout : null,
      commitSubjects: log.stdout.split('\n').filter((line) => line.trim()),
      diff: diff.stdout,
      evidenceManifest,
    });
  } catch (err) {
    return { unavailable: (err as Error).message.split('\n')[0]!.slice(0, 200) };
  }
}

/** The section every review document ends with, whatever template it came from. */
async function descriptionCheckSection(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  taskDir: string,
  run: NonNullable<ReturnType<typeof getRun>>,
  projectJson: Awaited<ReturnType<typeof loadProjectVars>>['projectJson'] | undefined,
  comparison?: ReviewDiffSnapshot,
): Promise<string> {
  const baseBranch = await publicationBaseForRun(
    run,
    projectJson ? getProjectField(projectJson, 'default_branch') : undefined,
  );
  const { resolvePublicationManifest, publicationBaselineContext, publicationMergeBase } =
    await import('../run-completion/publication-artifacts.js');
  let publication;
  let selectionError: string | undefined;
  try {
    publication = await resolvePublicationManifest(
      taskDir,
      {
        readText: (file) => readReviewArtifact(vars, file),
      },
      undefined,
      run.recordedEvidenceContractVersion ?? 0,
      publicationBaselineContext(run, undefined, comparison),
    );
  } catch (error) {
    // An unavailable pre-check still produces the review document with an explicit diagnostic.
    selectionError = error instanceof Error ? error.message : String(error);
  }
  const check = buildDescriptionCheckSection({
    repo: vars.remoteRepo,
    taskDir,
    baseBranch,
    manifestPath: publication
      ? path.join(taskDir, publication.sourcePath)
      : selectionError
        ? null
        : undefined,
    preCheck: selectionError
      ? { unavailable: selectionError }
      : await runDescriptionPreCheck(vars, taskDir, baseBranch, publication?.manifest ?? null),
  });
  const baseline = publicationBaselineContext(run, undefined, comparison);
  const mergeBase = publicationMergeBase(baseline.comparison);
  return `${check}

## Before-evidence provenance

These gateway-owned source-identity rules take precedence over project-pack git_ref and branch checks, including retained checklists. Project requirements for behavior and acceptance evidence still apply.

Recorded baseline: ${baseline.baseSha ?? 'unavailable'}. Every base this run recorded before the work: ${baseline.beforeBaseShas?.length ? baseline.beforeBaseShas.join(', ') : 'unavailable'}. Full publication merge base: ${baseline.comparison?.baseSha ?? 'unavailable'}, selected head: ${baseline.comparison?.headSha ?? 'unavailable'}. ${mergeBase ? `Before evidence may also match the full publication merge base ${mergeBase}, only when the selected attempt's clean git_ref is the publication head ${baseline.comparison?.headSha}.` : 'No publication merge base is available as a before baseline.'}

Before-only captures require clean provenance on the run branch or detached, with git_ref equal to one of the recorded bases, to that publication merge base under its condition, or to a verified ticket BUG_MARKER commit whose parent is one of those bases, which the templates have the worker commit before recording the baseline. A warm delta is not a baseline, and a review delta base that moved to an earlier reviewed head does not replace the base the run was dispatched from. After and standalone captures require the clean selected head; captured inventory and manifest checks still apply.
`;
}

/**
 * ADR-062 Amendment 18: the `review` criteria of the task's acceptance ledger, as the
 * gate's ledger reader accepts them. A run without registered criteria has none to
 * read, and no ledger adds no section. A failed read fails the launch: the gate would
 * otherwise count a pass for criteria nobody was shown.
 */
async function reviewCriteriaSection(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  taskDir: string,
  run: Run,
): Promise<string> {
  if (
    !ticketCriteriaAsRegistered(
      run.ticketData?.acceptanceCriteria ?? [],
      run.acceptanceRegistration,
    ).length
  )
    return '';
  const ledger = ledgerFromArtifactText(
    await readReviewArtifact(
      vars,
      path.posix.join(vars.remoteRepo, taskDir, ACCEPTANCE_STATUS_ARTIFACT),
    ),
  );
  const criteria = ledger?.criteria.filter((row) => row.proofMode === 'review') ?? [];
  if (!criteria.length) return '';
  return [
    '## Criteria checked in this review',
    '',
    'These acceptance criteria are checked by this code review, not by the recipe. They apply to the whole change at the current head, including on a continuation review. Report each unmet criterion as a finding; only a new commit clears a finding.',
    '',
    ...criteria.map((row) => `- ${row.id}: ${row.text}`),
  ].join('\n');
}

/**
 * ADR-034 Amendment 6: the recipe actions the task's own action manifest provided, read
 * from the run summaries under the task's artifacts, so a reviewer sees when a task
 * action replaced an official or library declaration.
 */
async function taskActionsSection(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  taskDir: string,
): Promise<string> {
  const heading = '## Task-provided recipe actions';
  const artifacts = path.posix.join(vars.remoteRepo, taskDir, 'artifacts');
  const actions = new Map<string, { official: boolean; shadows: Set<string> }>();
  try {
    await readTaskActions(vars, artifacts, actions);
  } catch (error) {
    // A disconnected slot still gets a review packet, with the check shown as not run.
    return `${heading}\n\nNot checked: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!actions.size) return '';
  return [
    heading,
    '',
    "These recipe actions come from the task's own action manifest, not from the runtime or a library. A task action that shadows an official or library action is a finding unless the report justifies it.",
    '',
    ...[...actions]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, { official, shadows }]) => {
        const notes = [
          ...(official ? ['redeclares an official action'] : []),
          ...(shadows.size ? [`shadows ${[...shadows].join(', ')}`] : []),
        ];
        return `- \`${name}\`${notes.length ? `: ${notes.join('; ')}` : ''}`;
      }),
  ].join('\n');
}

async function readTaskActions(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  artifacts: string,
  actions: Map<string, { official: boolean; shadows: Set<string> }>,
): Promise<void> {
  const listed = await execOnSlot(
    vars,
    `if [ -d ${shellQuote(artifacts)} ]; then find ${shellQuote(artifacts)} -maxdepth ${PUBLISH_PACKAGE_MAX_DEPTH + 1} -name summary.json -type f -print0; fi`,
    { cwd: '/', timeout: 30_000 },
  );
  if (listed.exitCode !== 0) throw new Error(`Review artifact read failed: ${listed.stderr}`);
  for (const file of listed.stdout.split('\0').filter(Boolean)) {
    const text = await readReviewArtifact(vars, file);
    let summary: unknown;
    try {
      summary = JSON.parse(text ?? 'null');
    } catch {
      throw new Error(`Unreadable run summary ${file}`);
    }
    const entries = (summary as { taskActions?: unknown } | null)?.taskActions;
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (typeof entry?.action !== 'string') continue;
      const seen = actions.get(entry.action) ?? { official: false, shadows: new Set<string>() };
      seen.official ||= entry.official === true;
      for (const name of Array.isArray(entry.shadows) ? entry.shadows : [])
        if (typeof name === 'string') seen.shadows.add(name);
      actions.set(entry.action, seen);
    }
  }
}

async function diffScopeSection(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  run: Run,
  defaultBranch: string | undefined,
): Promise<string> {
  const base = await publicationBaseForRun(run, defaultBranch);
  let files: string[] = [];
  let unavailable: string | undefined;
  try {
    const paths = await execOnSlot(
      vars,
      `git diff --no-ext-diff --no-renames --name-only -z ${shellQuote(`origin/${base}...HEAD`)} --`,
      { cwd: vars.remoteRepo, timeout: 30_000 },
    );
    if (paths.exitCode !== 0) throw new Error('Cannot read the publication-base diff');
    files = paths.stdout.split('\0').filter(Boolean);
  } catch (error) {
    // A disconnected slot still gets a review packet, with no clean-scope claim.
    unavailable = error instanceof Error ? error.message : String(error);
  }
  return buildDiffScopePacket(files, unavailable, await loadReviewApprovalPolicy(run.project));
}

export async function expandReviewTemplate(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  taskDir: string,
  runId: string,
  validationDepth: ReviewValidationDepth,
  lanePaths: ReviewTemplatePaths = {
    checklist: 'REVIEW.md',
    signal: 'REVIEW-SIGNAL.json',
    feedback: 'artifacts/review-feedback.md',
  },
  comparison?: ReviewDiffSnapshot,
): Promise<string> {
  // Read template from project
  const run = getRun(runId);
  const project = run?.project;
  if (!project) throw new Error(`Cannot expand review template without a project for run ${runId}`);

  const configured = await loadProjectVars(project);
  let template: string;
  let bindingSection = '';
  const references = configured.projectJson.review?.execution_templates;
  if (references !== undefined) {
    if (
      !references ||
      ['static-code', 'full-live'].some(
        (depth) =>
          typeof references[depth as ReviewValidationDepth] !== 'string' ||
          !references[depth as ReviewValidationDepth].trim(),
      )
    )
      throw new Error(
        'Review execution_templates must select both static-code and full-live templates',
      );
    const selected = await resolveConfiguredExecutionTemplateForSlot(configured, {
      flow: 'review',
      platform: vars.platform,
      runMode: 'autonomous',
      explicitId: references[validationDepth],
      ...(run.domain ? { explicitDomain: run.domain } : {}),
      ...(vars.domain ? { slotDomain: vars.domain } : {}),
    });
    if (!selected.reference.labels.includes(`review-depth:${validationDepth}`))
      throw new Error(`Review template must declare review-depth:${validationDepth}`);
    let provenanceArtifact: string | undefined;
    if (run.taskFile) {
      const content = `${JSON.stringify({ executionTemplate: selected.reference }, null, 2)}\n`;
      provenanceArtifact = `artifacts/review-template-${createHash('sha256').update(content).digest('hex')}.json`;
      const destination = path.join(path.dirname(run.taskFile), provenanceArtifact);
      await mkdir(path.dirname(destination), { recursive: true });
      try {
        await writeFile(destination, content, { flag: 'wx' });
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== 'EEXIST' ||
          (await readFile(destination, 'utf8')) !== content
        )
          throw error;
      }
    }
    const bindings = {
      runId,
      taskDir,
      repositoryPath: vars.remoteRepo,
      validationDepth,
      executionTemplate: selected.reference,
      ...(provenanceArtifact ? { retainedProvenanceArtifact: provenanceArtifact } : {}),
      checklistFile: lanePaths.checklist,
      signalFile: lanePaths.signal,
      feedbackFile: lanePaths.feedback,
    };
    template = selected.markdown;
    bindingSection = `
## Review execution bindings

\`\`\`json
${JSON.stringify(bindings, null, 2)}
\`\`\`

Use the task's mark wrapper for this reviewer checklist. Preserve the parent worker's CHECKLIST.md. The gateway retains the indexed provenance artifact and owns session termination.
`;
  } else {
    try {
      const depthTemplatePath = await projectWorkerTemplatePath(
        project,
        `review.${validationDepth}.md`,
      );
      const fallbackTemplatePath = await projectWorkerTemplatePath(project, 'review.md');
      try {
        template = await readFile(depthTemplatePath, 'utf-8');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
          throw new Error(`Failed to read ${depthTemplatePath}: ${(err as Error).message}`);
        }
        template = await readFile(fallbackTemplatePath, 'utf-8');
      }
    } catch (err) {
      // No reviewer can start, so the request is refused rather than recorded as a review.
      throw new GatewayMethodError(
        PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.launchRejected,
        `Review template not found for project ${project} (${validationDepth}): ${(err as Error).message}`,
        {
          userAction:
            (err as NodeJS.ErrnoException).code === 'ENOENT'
              ? `Add templates/worker/review.md to project ${project}, then request the review again.`
              : `Fix the review template of project ${project}, then request the review again.`,
        },
      );
    }
  }

  template = expandSourceBindings(template, configured.sourceContext);

  // Resolve runtimeDir and mobile reference repo path from project vars
  template = renderReviewTemplatePaths(template, lanePaths);
  const runtimeDir = await resolveProjectRuntimeDir(project);
  let pv: Awaited<ReturnType<typeof loadProjectVars>> | null = null;
  let mobileRepo = '';
  try {
    pv = await loadProjectVars(project);
    const refName = pv?.projectJson.reference_repos?.mobile?.local_name;
    // The declared reference only. A '<name>-1' sibling is that project's slot
    // checkout: a working tree other runs branch-switch, never a reference.
    const checkout = refName ? referenceRepoPath(vars.remoteRepo, refName) : '';
    if (checkout && existsSync(checkout)) mobileRepo = checkout;
  } catch (err) {
    // Recoverable: runtimeDir defaults to '.agent', mobileRepo stays empty.
    console.warn(`[review] project vars fallback for ${project}: ${(err as Error).message}`);
  }

  // Expand {{VAR}} placeholders
  const supportVars = await supportDirTemplateVars(vars, pv, template);
  Object.assign(supportVars, judgeReferences(run, pv?.projectJson.reference_repos));
  const replacements: Record<string, string> = {
    TASK_DIR: taskDir,
    REPO: vars.remoteRepo,
    PLATFORM: vars.platform || 'ios',
    WATCHER_PORT: vars.resourceVars.port ?? '',
    CDP_PORT: vars.resourceVars.cdp_port ?? '',
    RUNTIME_DIR: runtimeDir,
    TICKET: run?.ticketOrPr ?? '',
    SESSION: vars.session,
    MOBILE_REPO: mobileRepo,
    VALIDATION_DEPTH: validationDepth,
    // Same value worker TASK.md templates get.
    DEFAULT_BRANCH: (pv && getProjectField(pv.projectJson, 'default_branch')) || DEFAULT_BRANCH,
    ...supportVars,
  };

  const known = knownTemplatePlaceholders(vars, pv ?? undefined, supportVars);
  const source = `Review template for ${project} (${validationDepth})`;
  assertNoUnknownPlaceholders(template, [...Object.keys(replacements), ...known], source);
  // Explicit values first so the existence-checked MOBILE_REPO wins over the
  // hooks pass's unchecked reference-repo path; all values here are paths/
  // ports/ids, so re-expanding them in the second pass is a non-issue.
  let expanded = template;
  for (const [key, val] of Object.entries(replacements)) {
    expanded = expanded.replaceAll(`{{${key}}}`, literalReplacement(val));
  }
  // Second pass: slot resources, project.json vars, reference repos — same
  // coverage as CI-fix task rendering, so templates can use {{recipe_*}} etc.
  expanded = expandTemplate(expanded, vars, pv ?? undefined, supportVars);
  // Reviewers get the worker's frozen related-context snapshot, not a fresh
  // derivation: a prerequisite that moved since dispatch must be detectable.
  const planningBrief = await buildReviewPlanningBrief(run?.taskFile ?? null, taskDir);
  const [check, scope, criteria, taskActions] = await Promise.all([
    descriptionCheckSection(vars, taskDir, run, pv?.projectJson, comparison),
    diffScopeSection(vars, run, pv ? getProjectField(pv.projectJson, 'default_branch') : undefined),
    reviewCriteriaSection(vars, taskDir, run),
    taskActionsSection(vars, taskDir),
  ]);
  const extra = [criteria, taskActions]
    .filter(Boolean)
    .map((section) => `\n${section}\n`)
    .join('');
  return `${expanded.trimEnd()}${bindingSection}\n${planningBrief.trimEnd()}\n\n${scope}\n\n${check}\n${extra}${reviewBudgetScopeBrief(getRun(run.id) ?? run)}`;
}

export async function expandReviewFixTemplate(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  taskDir: string,
  run: Run,
  issues: ReviewIssue[],
): Promise<string> {
  // Read and expand the review-fix template
  let template: string;
  try {
    const templatePath = await projectWorkerTemplatePath(run.project, 'review-fix.md');
    template = await readFile(templatePath, 'utf-8');
  } catch (err) {
    throw new Error(
      `Review fix template not found for project ${run.project}: ${(err as Error).message}`,
    );
  }

  const runtimeDir = await resolveProjectRuntimeDir(run.project);
  const pv = await loadProjectVars(run.project);

  const isolation = blindIsolation(run);
  const replacements: Record<string, string> = {
    CI_PARITY_CHECKLIST: REVIEW_FIX_CHECKLIST_TARGET.checklist,
    TASK_DIR: taskDir,
    REPO: vars.remoteRepo,
    TICKET: run?.ticketOrPr ?? '',
    ISSUES: workerFindings(run, issues, vars.remoteRepo, pv.projectJson.reference_repos),
    // The files hold the judge's unmasked words; a blind brief already lists every finding.
    REVIEW_FEEDBACK_FILES: isolation
      ? '- The findings listed in this brief.'
      : reviewFeedbackFileList(taskDir, reviewFeedbackPathsForFix(run, taskDir)),
    RUNTIME_DIR: runtimeDir,
    DEFAULT_BRANCH: getProjectField(pv.projectJson, 'default_branch') || DEFAULT_BRANCH,
  };

  template = expandSourceBindings(template, pv.sourceContext);
  // Hooks pass covers {{farmslot_dir}}, {{SLOT_ID}}, {{recipe_*}} beyond the
  // explicit set; explicit values land last so reviewer-authored ISSUES text
  // is never re-expanded and a colliding var cannot consume the placeholder.
  const hasFeedbackList = template.includes('{{REVIEW_FEEDBACK_FILES}}');
  template = template.replaceAll(
    '{{TASK_DIR}}/artifacts/review-feedback.md',
    isolation ? 'the findings in this brief' : 'the reviewer lane feedback files',
  );
  const feedbackSection = hasFeedbackList
    ? ''
    : `## Reviewer lane feedback\n\nRead every lane's feedback before applying the findings.\n\n${replacements.REVIEW_FEEDBACK_FILES}\n\n`;
  const source = `Review fix template for ${run.project}`;
  const bindings = blindReferences(run, pv.projectJson.reference_repos);
  const brief = await renderRoleTemplate(template, vars, pv, replacements, source, bindings);
  return `${feedbackSection}${brief}${isolation}`;
}

export async function getReviewConfig(project: string): Promise<ReviewConfig> {
  const pv = await loadProjectVars(project);
  const raw = pv.projectJson.review;
  if (!raw) return { enabled: false };
  return {
    enabled: raw.enabled === true,
    runner: raw.runner,
    model: raw.model,
    effort: raw.effort,
    max_retries: raw.max_retries,
    review_timeout_min: raw.review_timeout_min,
    review_inactivity_timeout_min: raw.review_inactivity_timeout_min,
    mode: parseReviewMode(raw.mode),
  };
}

export async function resolveWorkerTaskDir(
  _vars: Awaited<ReturnType<typeof loadSlotVars>>,
  project: string,
  taskFile: string | null,
): Promise<string | null> {
  if (!taskFile) return null;
  const pv = await loadProjectVars(project).catch(() => null);
  const taskDirName = pv ? resolveProjectTaskDirName(pv.projectJson) : DEFAULT_TASK_DIR;

  const orchRoot = pv ? getOrchestratorTaskRoot(project, pv.projectJson) : null;
  const taskRelDir = orchRoot ? resolveTaskRelDir(taskFile, orchRoot) : null;
  if (!taskRelDir) return null;
  return `${taskDirName}/${taskRelDir}`;
}
