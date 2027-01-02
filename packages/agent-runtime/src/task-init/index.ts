// `task init`: the one producer of a task directory.
//
// A harness (or an engineer) calls `taskInit` with what it knows and gets the
// same TASK.md, CHECKLIST.md, mark, and inputs/ a Farmslot dispatch writes. The
// gateway supplies control-plane data; the node calls this producer with its
// own retained installation.

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import {
  type ExecutionTemplateReference,
  type ExecutionTemplateRunMode,
  renderTemplatePlaceholders,
  type RequiredSkillSet,
  type TemplateProvenance,
  type WorkerTerminalContractDocument,
} from '@farmslot/protocol';

import { selectExecutionTemplate } from '../execution-template/select.js';
import {
  executionTemplateReference,
  readExecutionTemplateSnapshot,
} from '../execution-template/snapshot.js';
import type {
  ExecutionTemplateSource,
  SelectedExecutionTemplate,
} from '../execution-template/types.js';

import {
  applyArtifactOnlyChecklistPolicy,
  applyArtifactOnlyTaskPolicy,
  type ArtifactOnlyReplay,
} from './artifact-only.js';
import {
  completeInterruptedRepin,
  repinTaskExecution,
  retainTaskExecution,
  type TaskExecutionInput,
  taskExecutionPin,
  type TaskExecutionProvenance,
  type TaskRepinDocuments,
} from './execution-provenance.js';
import { acceptanceDocumentInput } from './recipe-proof-section.js';
import { requiredSkillsTaskSection } from './required-skills.js';
import {
  expandTaskDocumentVars,
  installedTaskCommands,
  retainedMarkCommand,
} from './runtime-command.js';
import {
  buildBranchUpdateGuardCommand,
  buildBranchUpdateInstructions,
  buildHandoffMetadata,
  buildTaskDocument,
  HANDOFF_INPUT,
  type HandoffExecutionTemplate,
  type HandoffMetadata,
  type HandoffSourceKind,
  insertOperatorNoteStep,
  insertUnderTitle,
  operatorNoteSection,
  type ReferenceCheckout,
  renderReferenceCheckoutInputs,
} from './task-document.js';
import {
  buildMarkShim,
  MARK_SHIM,
  writeTaskDir,
  type WriteTaskDirInput,
  type WrittenTaskDir,
} from './write.js';

export { applyArtifactOnlyTaskPolicy } from './artifact-only.js';
export * from './artifact-only-guard.js';
export * from './branch-update.js';
export * from './discover.js';
export {
  checkTaskExecutionReceipt,
  retainedPathFor,
  retainedSourceFor,
  type TaskExecutionInput,
  type TaskExecutionProvenance,
  taskPinReleasedMessage,
  type TaskRecipeBindingIdentity,
  type TaskRepinDocuments,
  type TaskRetainedInput,
  verifyTaskExecutionProvenance,
  verifyTaskExecutionProvenanceAsync,
} from './execution-provenance.js';
export { isBindingIdentity } from './receipt-validation.js';
export * from './required-skills.js';
export * from './review-rules.js';
export * from './task-document.js';
export * from './uncommitted-output.js';
export * from './write.js';
// The renderer lives in protocol; re-exported so CLI wrappers reach it through the runtime entry.
export { renderTemplatePlaceholders } from '@farmslot/protocol';

const require = createRequire(import.meta.url);

type TerminalContractResolver = (
  projectConfig: unknown,
  flowType: string,
  options?: { mode?: string; now?: string },
) => WorkerTerminalContractDocument;

/** A frozen contract for a scripted command run: the run has no worker and so no checklist. */
function isScriptedCommandContract(contract: WorkerTerminalContractDocument): boolean {
  const { isScriptedCommandContract: isScripted } =
    require('../../scripts/worker-terminal-contract.cjs') as {
      isScriptedCommandContract: (contract: unknown) => boolean;
    };
  return isScripted(contract);
}

/** Built-in terminal contract for a flow, as the gateway resolves it without project overrides. */
export function builtinTerminalContract(
  flow: string,
  options: { mode?: string; now?: string } = {},
): WorkerTerminalContractDocument {
  const { resolveWorkerTerminalContract } =
    require('../../scripts/worker-terminal-contract.cjs') as {
      resolveWorkerTerminalContract: TerminalContractResolver;
    };
  return resolveWorkerTerminalContract(null, flow, options);
}

export interface TaskInitTemplateSelection {
  sources: ExecutionTemplateSource[];
  explicitId?: string;
  selection?: SelectedExecutionTemplate;
}

export interface TaskInitSpec {
  /** Task directory, absolute or relative to cwd; created when missing. */
  taskDir: string;
  /** How the worker should refer to the task dir (`TASK_DIR` placeholder); defaults to `taskDir` as given. */
  taskDirLabel?: string;
  flow: string;
  /**
   * Run mode of this run. Templates carry none; it selects project default
   * rules (`when.runMode`), fills `{{MODE}}`, and picks the terminal contract.
   */
  runMode?: ExecutionTemplateRunMode;
  platform: string;
  domain?: string;
  template: TaskInitTemplateSelection;
  task: {
    title: string;
    description?: string;
    acceptanceCriteria?: ReadonlyArray<string>;
    sourceKind: HandoffSourceKind;
    ticket?: string;
    sourceRef?: string;
    affectedArea?: string;
    screenshotsMarkdown?: string;
    commentsMarkdown?: string;
    linkedTicketsMarkdown?: string;
    linkedDescriptionsMarkdown?: string;
    commentSummaryMarkdown?: string;
  };
  /**
   * Read-only checkouts of other codebases this task is compared against, already
   * resolved on the machine that runs it. Listed in the task document and frozen in
   * `inputs/reference-checkouts.json` for a worker or check that reads them by path.
   */
  referenceCheckouts?: ReadonlyArray<ReferenceCheckout>;
  handoff: {
    surface: string;
    project: string;
    attemptId?: string;
    repo?: string;
    startedAt?: string;
    templateProvenance?: HandoffMetadata['templateProvenance'];
  };
  /** Extra `{{PLACEHOLDER}}` values for the checklist and task block. */
  vars?: Record<string, string>;
  modePreamble?: string;
  /** Addendum template inserted before the checklist pointer; rendered with the same vars as the checklist. */
  addendum?: string | null;
  /** `false` leaves the shared diff-scope review rule out: a blind review follows its checklist only. */
  diffScopeRule?: false;
  markCommand?: string;
  /** Root CLI invocations retain tooling before the task marker is emitted. */
  execution?: TaskExecutionInput;
  terminalContract?: WorkerTerminalContractDocument;
  bugInput?: unknown;
  operatorPlan?: string;
  taskDocumentAdditions?: string;
  /**
   * Operator note from dispatch. Rendered under the task document's title, ahead
   * of the `## Task` block it overrides. On a split-checklist run it is also
   * inserted into the checklist, in front of the completion row, as a step the
   * worker has to mark; an operator plan gets the section only, because that plan
   * is numbered a second time into the task document.
   */
  operatorNote?: string;
  artifactOnlyReplay?: ArtifactOnlyReplay;
  authored?: Pick<WriteTaskDirInput, 'taskMarkdown' | 'checklistMarkdown' | 'handoff'>;
  /** ADR-049 Amendment 3: the frozen required skill set (see `freezeRequiredSkills`). */
  requiredSkills?: RequiredSkillSet;
}

export interface TaskInitResult extends WrittenTaskDir {
  executionTemplate: HandoffExecutionTemplate;
  handoffMetadata: HandoffMetadata;
  executionProvenance?: TaskExecutionProvenance;
}

export async function taskInit(spec: TaskInitSpec): Promise<TaskInitResult> {
  const selected =
    spec.template.selection ??
    selectExecutionTemplate({
      sources: spec.template.sources,
      flow: spec.flow,
      platform: spec.platform,
      ...(spec.runMode ? { runMode: spec.runMode } : {}),
      ...(spec.domain ? { domain: spec.domain } : {}),
      ...(spec.template.explicitId ? { explicitId: spec.template.explicitId } : {}),
    });
  if (
    spec.authored &&
    (spec.authored.handoff.project !== spec.handoff.project ||
      spec.authored.handoff.flow !== spec.flow)
  )
    throw new Error('Authored task handoff belongs to a different project or flow.');
  const templateRoot =
    spec.template.sources.find((source) => source.id === selected.entry.sourceId)?.root ??
    path.dirname(selected.entry.path);
  const taskDirLabel = spec.taskDirLabel ?? spec.taskDir;
  const taskCommands = spec.execution
    ? installedTaskCommands((file) => {
        const relative = path.relative(spec.execution!.distributionRoot, file);
        if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
          throw new Error('The task runtime must belong to the retained CLI distribution.');
        return path.join(taskExecutionPin(spec.taskDir, spec.execution!), 'cli', relative);
      })
    : installedTaskCommands();
  for (const key of Object.keys(taskCommands)) {
    if (spec.execution && spec.vars?.[key] !== undefined)
      throw new Error(
        `Task variable ${key} is derived from retained tooling and cannot be overridden.`,
      );
  }
  const vars: Record<string, string> = expandTaskDocumentVars({
    TICKET: spec.task.ticket ?? '',
    TITLE: spec.task.title,
    FLOW: spec.flow,
    // Same rule as DOMAIN below: an unset value supplies no placeholder, so a
    // template that spells {{MODE}} fails the guard instead of rendering a
    // made-up default.
    ...(spec.runMode ? { MODE: spec.runMode } : {}),
    PLATFORM: spec.platform,
    ...(spec.domain ? { DOMAIN: spec.domain } : {}),
    TEMPLATE: selected.entry.id,
    TASK_DIR: taskDirLabel,
    ...taskCommands,
    ...(spec.task.sourceRef
      ? /^https?:\/\//.test(spec.task.sourceRef)
        ? { TICKET_URL: spec.task.sourceRef }
        : { SOURCE_REF: spec.task.sourceRef }
      : {}),
    ...(spec.vars ?? {}),
  });
  if (vars.PUBLICATION_BASE?.trim()) {
    vars.BRANCH_UPDATE_GUARD_CMD = buildBranchUpdateGuardCommand(vars);
    vars.BRANCH_UPDATE_PUSH_CMD = buildBranchUpdateGuardCommand(vars, 'push');
    vars.BRANCH_UPDATE_INSTRUCTIONS = buildBranchUpdateInstructions(
      vars.PUBLICATION_BASE,
      vars.BRANCH_UPDATE_GUARD_CMD,
      vars.BRANCH_UPDATE_PUSH_CMD,
    );
  }

  const source = `Execution template ${selected.entry.id} (${selected.entry.sourceId})`;
  const snapshot = readExecutionTemplateSnapshot(selected.entry);
  const renderedTemplate = spec.authored
    ? snapshot.markdown
    : renderTemplatePlaceholders(snapshot.markdown, vars, source);
  const terminalContract =
    spec.terminalContract ??
    builtinTerminalContract(spec.flow, { ...(spec.runMode ? { mode: spec.runMode } : {}) });
  // A scripted command run executes no checklist, so it gets none: no worker steps,
  // and no deterministic receipts frozen from a template it never runs.
  const scriptedCommand = !spec.authored && isScriptedCommandContract(terminalContract);
  // An operator plan is a worker checklist too; a scripted command run takes neither.
  const operatorPlan = scriptedCommand ? undefined : spec.operatorPlan;
  let checklistMarkdown = spec.authored
    ? spec.authored.checklistMarkdown
    : scriptedCommand
      ? null
      : (operatorPlan ?? renderedTemplate);
  // An operator plan is the task document itself, so the shared Inputs builder never
  // runs for it. The reference checkouts still have to reach that worker: the paths,
  // the read-only rule and the blocked-not-unchecked rule are appended below.
  let taskMarkdown =
    spec.authored?.taskMarkdown ??
    (operatorPlan !== undefined
      ? `${renderedTemplate.trimEnd()}\n`
      : buildTaskDocument({
          flowType: spec.flow,
          modePreamble: spec.modePreamble ?? '',
          vars,
          description: spec.task.description ?? '',
          ...acceptanceDocumentInput(spec.task.acceptanceCriteria, terminalContract),
          affectedArea: spec.task.affectedArea,
          screenshotsMarkdown: spec.task.screenshotsMarkdown,
          commentsMarkdown: spec.task.commentsMarkdown,
          linkedTicketsMarkdown: spec.task.linkedTicketsMarkdown,
          linkedDescriptionsMarkdown: spec.task.linkedDescriptionsMarkdown,
          commentSummaryMarkdown: spec.task.commentSummaryMarkdown,
          addendum: spec.addendum
            ? renderTemplatePlaceholders(spec.addendum, vars, 'Task document addendum')
            : null,
          diffScopeRule: spec.diffScopeRule,
          hasTicketData: spec.bugInput !== undefined,
          ...(spec.operatorNote ? { operatorNote: spec.operatorNote } : {}),
          referenceCheckouts: spec.referenceCheckouts,
        }));
  if (operatorPlan !== undefined && spec.referenceCheckouts?.length && !spec.authored)
    taskMarkdown = `${taskMarkdown.trimEnd()}\n\n## Inputs\n\n${renderReferenceCheckoutInputs(
      spec.referenceCheckouts,
    ).join('\n')}\n`;
  if (operatorPlan !== undefined && spec.modePreamble)
    taskMarkdown = insertUnderTitle(taskMarkdown, spec.modePreamble);
  // A plan-shaped task document is the rendered template, not buildTaskDocument's
  // output, so the note is placed the same way the mode preamble is: under the title.
  // A lightweight template opens with a frontmatter fence, which insertUnderTitle skips.
  if (operatorPlan !== undefined && !spec.authored)
    taskMarkdown = insertUnderTitle(taskMarkdown, operatorNoteSection(spec.operatorNote));
  // The note is also a step, so completing the run means having carried it out.
  //
  // Only on the split-checklist path. An operator plan is rendered a second time
  // into TASK.md (`INTERACTIVE_CHECKLIST`), numbered independently from the same
  // source list, so inserting a step here would shift CHECKLIST.md's numbers out
  // from under the numbers the worker reads in TASK.md: it would run `mark N` for
  // the publication row and tick the note instead. On that path the note is placed
  // under the title above, and an operator is steering the run.
  if (
    checklistMarkdown !== null &&
    operatorPlan === undefined &&
    spec.operatorNote &&
    !spec.authored
  )
    checklistMarkdown = insertOperatorNoteStep(checklistMarkdown, taskDirLabel, spec.operatorNote);
  if (spec.taskDocumentAdditions)
    taskMarkdown = `${taskMarkdown.trimEnd()}${spec.taskDocumentAdditions.startsWith('\n') ? '' : '\n\n'}${spec.taskDocumentAdditions}`;
  // Frozen once: an authored task keeps the set its handoff already carries.
  const frozenRequiredSkills = spec.authored?.handoff.requiredSkills
    ? undefined
    : spec.requiredSkills;
  const requiredSkillsSection = frozenRequiredSkills
    ? requiredSkillsTaskSection(frozenRequiredSkills)
    : '';
  if (requiredSkillsSection) taskMarkdown = `${taskMarkdown.trimEnd()}\n\n${requiredSkillsSection}`;
  if (spec.artifactOnlyReplay) {
    if (checklistMarkdown !== null)
      checklistMarkdown = applyArtifactOnlyChecklistPolicy(
        checklistMarkdown,
        spec.artifactOnlyReplay,
        taskMarkdown,
      );
    taskMarkdown = applyArtifactOnlyTaskPolicy(taskMarkdown, spec.artifactOnlyReplay);
  }
  const skillsSourceOverride = spec.handoff.templateProvenance?.skillsSourceOverride;
  const executionTemplate: HandoffExecutionTemplate = {
    selectionReason: selected.reason,
    ...executionTemplateReference(selected.entry, checklistMarkdown ?? taskMarkdown),
    ...(skillsSourceOverride ? { skillsSourceOverride } : {}),
  };
  if (
    executionTemplate.firstSubtask === 'derive-acceptance' &&
    (spec.handoff.surface !== 'farmslot' || spec.terminalContract?.acceptanceContractVersion !== 1)
  )
    throw new Error(
      'Derived PR-completion acceptance requires a gateway-owned run and supported acceptance contract.',
    );
  const handoffMetadata =
    spec.authored?.handoff ??
    buildHandoffMetadata({
      attemptId: spec.handoff.attemptId ?? randomUUID(),
      surface: spec.handoff.surface,
      project: spec.handoff.project,
      flow: spec.flow,
      repo: spec.handoff.repo,
      domain: spec.domain,
      title: spec.task.title,
      sourceKind: spec.task.sourceKind,
      ticket: spec.task.ticket,
      sourceRef: spec.task.sourceRef,
      acceptanceCriteria: spec.task.acceptanceCriteria,
      terminalContract,
      startedAt: spec.handoff.startedAt,
      executionTemplate,
      templateProvenance: spec.handoff.templateProvenance,
    });

  if (!handoffMetadata.executionTemplate) handoffMetadata.executionTemplate = executionTemplate;
  if (frozenRequiredSkills) handoffMetadata.requiredSkills = frozenRequiredSkills;

  const executionProvenance = spec.execution
    ? await retainTaskExecution(
        spec.taskDir,
        spec.execution,
        [templateRoot],
        spec.handoff.attemptId ? { runId: spec.handoff.attemptId } : {},
      )
    : undefined;
  const written = await writeTaskDir({
    taskDir: spec.taskDir,
    taskMarkdown,
    checklistMarkdown,
    fixedMarkCommand: executionProvenance !== undefined,
    markCommand: executionProvenance
      ? retainedMarkCommand(executionProvenance.resolvedExecutable)
      : spec.markCommand,
    handoff: handoffMetadata,
    terminalContract,
    bugInput: spec.bugInput,
    ...(spec.referenceCheckouts?.length ? { referenceCheckouts: spec.referenceCheckouts } : {}),
    deterministicCommands: vars,
  });
  return {
    ...written,
    executionTemplate,
    handoffMetadata,
    ...(executionProvenance ? { executionProvenance } : {}),
  };
}

/**
 * ADR-068 Amendment 8: retain the task checkout's changed provider in a new pin and
 * point the generated marker at its CLI. The caller verified `previous` and the
 * selection change. Documents, checklist state, acceptance identity and evidence stay.
 */
export async function repinTask(
  taskDir: string,
  execution: TaskExecutionInput,
  previous: TaskExecutionProvenance,
  checkoutRoot: string,
  documents?: TaskRepinDocuments,
): Promise<TaskExecutionProvenance> {
  const receipt = await repinTaskExecution(taskDir, execution, previous, checkoutRoot, documents);
  followRepinnedMarker(taskDir, previous, receipt);
  return receipt;
}

/** Finish a repin stopped between its renames; null when none is pending. */
export function resumeTaskRepin(
  taskDir: string,
): { previous: TaskExecutionProvenance; receipt: TaskExecutionProvenance } | null {
  const resumed = completeInterruptedRepin(taskDir);
  if (resumed) followRepinnedMarker(taskDir, resumed.previous, resumed.receipt);
  return resumed;
}

// An authored marker stays as written; the generated one follows the new pin.
function followRepinnedMarker(
  taskDir: string,
  previous: TaskExecutionProvenance,
  receipt: TaskExecutionProvenance,
): void {
  const mark = path.join(taskDir, MARK_SHIM);
  const shim = (executable: string) => buildMarkShim(retainedMarkCommand(executable), true);
  if (!existsSync(mark) || readFileSync(mark, 'utf8') !== shim(previous.resolvedExecutable)) return;
  const staged = `${mark}.${path.basename(receipt.pin)}`;
  writeFileSync(staged, shim(receipt.resolvedExecutable), { mode: 0o755 });
  renameSync(staged, mark);
}

export interface TaskProvenance {
  executionTemplate?: HandoffExecutionTemplate | ExecutionTemplateReference;
  templateProvenance?: Omit<TemplateProvenance, 'executionTemplate'>;
}

/**
 * Selected-template provenance for a task dir. Reads `inputs/handoff.json`;
 * falls back to the pre-0.9 `inputs/template-provenance.json` for task dirs
 * written before the merge. Drop the fallback next release.
 */
export function readTaskProvenance(taskDir: string): TaskProvenance | null {
  const handoffPath = path.join(taskDir, HANDOFF_INPUT);
  if (existsSync(handoffPath)) {
    const handoff = JSON.parse(readFileSync(handoffPath, 'utf-8')) as HandoffMetadata;
    if (handoff.executionTemplate || handoff.templateProvenance) {
      return {
        ...(handoff.executionTemplate ? { executionTemplate: handoff.executionTemplate } : {}),
        ...(handoff.templateProvenance ? { templateProvenance: handoff.templateProvenance } : {}),
      };
    }
  }
  const legacyPath = path.join(taskDir, 'inputs', 'template-provenance.json');
  if (!existsSync(legacyPath)) return null;
  const legacy = JSON.parse(readFileSync(legacyPath, 'utf-8')) as TemplateProvenance;
  const { executionTemplate, ...templateProvenance } = legacy;
  return { ...(executionTemplate ? { executionTemplate } : {}), templateProvenance };
}
