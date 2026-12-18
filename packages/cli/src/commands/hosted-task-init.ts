import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  candidateExecutionTemplate,
  executionTemplateCatalogFlow,
  type ExecutionTemplateSource,
  freezeRequiredSkills,
  type HandoffMetadata,
  projectWorkerTemplateSource,
  REFERENCE_CHECKOUTS_INPUT,
  REQUIRED_SKILLS_REPAIR,
  RequiredSkillsError,
  resolveConfiguredExecutionTemplateSources,
  type ResolveConfiguredExecutionTemplateSourcesOptions,
  type SelectedExecutionTemplate,
  selectExecutionTemplate,
  type TaskExecutionProvenance,
  taskInit,
  type TaskInitResult,
  type TaskInitSpec,
} from '@farmslot/agent-runtime';
import {
  DEVICE_INVENTORY_PLATFORMS,
  isExecutionTemplateReference,
  isRecord,
  isTemplateProvenance,
  parseRequiredSkillsConfig,
  type RequiredSkillSet,
  type WorkerTerminalContractDocument,
} from '@farmslot/protocol';
import {
  executionSourceContext,
  loadProjectVars,
  loadSlotVars,
  type ProjectVars,
  resolveProjectTaskDirName,
  resolveSourceBinding,
  type SlotVars,
} from '@farmslot/slot-config';

import { isLocalPool } from '../slot-context.js';

import { projectRecipeHostOptions } from './recipe-project.js';
import { cliInstallation } from './task.js';

type TaskData = Omit<TaskInitSpec, 'execution' | 'markCommand' | 'template'>;

export interface HostedTaskInitRequest {
  runner?: string;
  /** Gateway-owned: an artifact-only scripted command run, judged by its command result. */
  scriptedCommand?: true;
  version: 1;
  slotId: string;
  binding: 'project' | 'static';
  task: TaskData;
  template: {
    sourceId: string;
    id: string;
    sha256: string;
    selectionReason: SelectedExecutionTemplate['reason'];
    candidate?: { relativePath: string; markdown: string };
  };
  taskDocumentAdditions?: string;
  templateProvenance?: HandoffMetadata['templateProvenance'];
}

function refusal(
  message: string,
  code = 'TASK_INIT_INPUT_INVALID',
  userAction = 'Use the matching hosted run and worker task directory. Re-author a new task for a different allocation; never delete or upgrade a retained receipt.',
): Error {
  return Object.assign(new Error(message), {
    code,
    exitCode: 2,
    userAction,
  });
}
const selectionReasons = [
  'explicit',
  'configured-default',
  'single-domain-candidate',
  'single-general-candidate',
];
const string = (value: unknown): value is string => typeof value === 'string';
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(string);
const optional = (value: unknown, check: (entry: unknown) => boolean) =>
  value === undefined || check(value);
const stringFields = (value: Record<string, unknown>, keys: readonly string[]) =>
  keys.every((key) => optional(value[key], string));

function terminalContract(value: unknown): value is WorkerTerminalContractDocument {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    !string(value.flowType) ||
    typeof value.requireSignal !== 'boolean' ||
    !string(value.resolvedAt) ||
    !['builtin', 'project'].includes(String(value.source)) ||
    !isRecord(value.commands) ||
    !Array.isArray(value.whenPresent)
  )
    return false;
  const commands = value.commands;
  return (
    ['complete', 'no-change', 'blocked'].every((key) => {
      const command = commands[key];
      return isRecord(command) && optional(command.report, string) && strings(command.artifacts);
    }) &&
    value.whenPresent.every(
      (entry) => isRecord(entry) && string(entry.path) && strings(entry.alsoRequire),
    ) &&
    optional(
      value.acceptance,
      (entry) =>
        isRecord(entry) &&
        ['require', 'allowWeak'].every((key) =>
          optional(entry[key], (v) => typeof v === 'boolean'),
        ),
    ) &&
    stringFields(value, ['mode']) &&
    ['claimReviewGate', 'publicationReview'].every((key) =>
      optional(value[key], (entry) => typeof entry === 'boolean'),
    ) &&
    optional(value.acceptanceContractVersion, (entry) => entry === 1) &&
    optional(value.recordedEvidenceContractVersion, (entry) => Number.isInteger(entry)) &&
    optional(
      value.deterministicChecks,
      (entries) =>
        Array.isArray(entries) &&
        entries.every(
          (entry) =>
            isRecord(entry) &&
            string(entry.checklist) &&
            Number.isInteger(entry.stepNumber) &&
            string(entry.reference) &&
            string(entry.command),
        ),
    )
  );
}

function provenance(value: unknown): boolean {
  return (
    isRecord(value) &&
    string(value.templatePath) &&
    optional(value.projectRepoPath, string) &&
    isTemplateProvenance({
      ...value,
      templatePath: 'selected-template.md',
      projectRepoPath: undefined,
    })
  );
}

function handoff(value: unknown): value is HandoffMetadata {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    value.taskDocument === 'TASK.md' &&
    ['attemptId', 'surface', 'project', 'domain', 'flow', 'startedAt', 'report', 'learnings'].every(
      (key) => string(value[key]),
    ) &&
    isRecord(value.task) &&
    string(value.task.title) &&
    ['text', 'file', 'github-pr', 'github-issue', 'jira'].includes(String(value.task.sourceKind)) &&
    stringFields(value.task, ['ticket', 'sourceRef']) &&
    optional(value.task.acceptanceCriteria, strings) &&
    optional(value.repo, string) &&
    optional(value.templateProvenance, provenance) &&
    optional(
      value.executionTemplate,
      (entry) =>
        isExecutionTemplateReference(entry) &&
        isRecord(entry) &&
        selectionReasons.includes(String(entry.selectionReason)),
    )
  );
}

/** The private transport accepts task data, never installation or provider authority. */
function isHostedRequest(value: unknown): value is HostedTaskInitRequest {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !string(value.slotId) ||
    (value.runner !== undefined && !string(value.runner)) ||
    (value.scriptedCommand !== undefined &&
      (value.scriptedCommand !== true || value.runner !== 'scripted')) ||
    (value.binding !== 'project' && value.binding !== 'static') ||
    !isRecord(value.task) ||
    !isRecord(value.template)
  )
    return false;
  const task = value.task;
  const template = value.template;
  if (
    Object.keys(value).some(
      (key) =>
        ![
          'version',
          'slotId',
          'runner',
          'scriptedCommand',
          'binding',
          'task',
          'template',
          'taskDocumentAdditions',
          'templateProvenance',
        ].includes(key),
    ) ||
    ['execution', 'markCommand', 'template'].some((key) => key in task) ||
    !['taskDir', 'flow', 'platform'].every((key) => string(task[key])) ||
    !isRecord(task.task) ||
    !string(task.task.title) ||
    !['text', 'file', 'github-pr', 'github-issue', 'jira'].includes(String(task.task.sourceKind)) ||
    !stringFields(task.task, [
      'description',
      'ticket',
      'sourceRef',
      'affectedArea',
      'screenshotsMarkdown',
      'commentsMarkdown',
      'linkedTicketsMarkdown',
      'linkedDescriptionsMarkdown',
      'commentSummaryMarkdown',
    ]) ||
    !optional(task.task.acceptanceCriteria, strings) ||
    !isRecord(task.handoff) ||
    !string(task.handoff.surface) ||
    !string(task.handoff.project) ||
    !stringFields(task.handoff, ['attemptId', 'repo', 'startedAt']) ||
    !stringFields(task, [
      'taskDirLabel',
      'domain',
      'modePreamble',
      'operatorNote',
      'operatorPlan',
      'taskDocumentAdditions',
    ]) ||
    !optional(task.addendum, (entry) => entry === null || string(entry)) ||
    !optional(task.runMode, (entry) =>
      ['interactive', 'autonomous', 'validation'].includes(String(entry)),
    ) ||
    !optional(task.vars, (entry) => isRecord(entry) && Object.values(entry).every(string)) ||
    !optional(task.terminalContract, terminalContract) ||
    !optional(
      task.artifactOnlyReplay,
      // A replay whose run recorded no base declares none: the guardrails say
      // so rather than naming a ref the worker cannot resolve. A present base
      // must still be a string.
      (entry) =>
        isRecord(entry) && optional(entry.base, string) && optional(entry.ignoredPaths, strings),
    ) ||
    !optional(
      task.authored,
      (entry) =>
        isRecord(entry) &&
        string(entry.taskMarkdown) &&
        (entry.checklistMarkdown === null || string(entry.checklistMarkdown)) &&
        handoff(entry.handoff),
    ) ||
    !['sourceId', 'id', 'sha256', 'selectionReason'].every((key) => string(template[key])) ||
    !optional(
      template.candidate,
      (entry) => isRecord(entry) && string(entry.relativePath) && string(entry.markdown),
    ) ||
    !optional(value.taskDocumentAdditions, string)
  )
    return false;
  return (
    optional(value.templateProvenance, provenance) &&
    optional(task.handoff.templateProvenance, provenance) &&
    selectionReasons.includes(String(value.template.selectionReason))
  );
}

export function parseHostedTaskInitRequest(value: unknown): HostedTaskInitRequest {
  if (isHostedRequest(value)) return value;
  throw refusal('Hosted task data has an invalid or forbidden field.');
}

function ownedTaskDirectory(checkout: string, taskDirName: string, requested: string): string {
  const target = path.resolve(requested);
  const root = path.join(fs.realpathSync(checkout), taskDirName);
  if (!target.startsWith(`${root}${path.sep}`))
    throw refusal('The task directory is outside its selected checkout.');
  let existing = target;
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  const actual = fs.realpathSync(existing);
  if (
    actual !== root &&
    !actual.startsWith(`${root}${path.sep}`) &&
    actual !== fs.realpathSync(checkout)
  )
    throw refusal('The task directory resolves outside its selected checkout.');
  return target;
}

export function hostedTerminalPolicy(
  task: TaskData,
  configured: WorkerTerminalContractDocument,
): WorkerTerminalContractDocument {
  if (task.authored) return task.terminalContract ?? configured;
  // Gateway run projections do not change the node's configured terminal gates.
  const identity = ({
    resolvedAt: _time,
    claimReviewGate: _gate,
    publicationReview: _review,
    recordedEvidenceContractVersion: _version,
    acceptanceContractVersion: _acceptanceVersion,
    // Whether anyone attends the run is a property of the run, not of this
    // node's gates: the gateway stamps it from the trial's `review: false`, so
    // it can never be in the configured contract and comparing it as policy
    // refuses every unattended run at prepare.
    unattendedCompletion: _unattended,
    ...policy
  }: WorkerTerminalContractDocument): unknown => JSON.parse(JSON.stringify(policy));
  if (
    task.terminalContract &&
    !isDeepStrictEqual(identity(task.terminalContract), identity(configured))
  )
    throw refusal(
      'Task terminal policy differs from the node configuration.',
      'TASK_INIT_POLICY_CHANGED',
    );
  return {
    ...configured,
    claimReviewGate: task.terminalContract?.claimReviewGate,
    publicationReview: task.terminalContract?.publicationReview,
    recordedEvidenceContractVersion: task.terminalContract?.recordedEvidenceContractVersion,
    acceptanceContractVersion: task.terminalContract?.acceptanceContractVersion,
    // Carried, not dropped: without the stamp the worker prints completion
    // advice no operator will read instead of ending the run with the refusal.
    ...(task.terminalContract?.unattendedCompletion === undefined
      ? {}
      : { unattendedCompletion: task.terminalContract.unattendedCompletion }),
  };
}

/** Node-local catalog inputs for the template a hosted request names. */
export interface HostedTaskTemplateCatalog {
  project: Pick<
    ProjectVars,
    'projectName' | 'projectConfig' | 'projectTemplatesDir' | 'projectJson'
  >;
  slot: Pick<SlotVars, 'platform' | 'machineEnv'>;
  resolveSourceBinding?: ResolveConfiguredExecutionTemplateSourcesOptions['resolveSourceBinding'];
}

export interface HostedTaskTemplateSelection {
  sources: ExecutionTemplateSource[];
  selected: SelectedExecutionTemplate;
}

/**
 * Select the requested template from this node's configured catalog. Source
 * roots come from the slot machine environment and the node process, so a
 * root only the gateway has leaves its source unavailable here.
 */
export function selectHostedTaskTemplate(
  { project, slot, resolveSourceBinding }: HostedTaskTemplateCatalog,
  request: Pick<HostedTaskInitRequest, 'task' | 'template'>,
): HostedTaskTemplateSelection {
  if (request.template.candidate) {
    if (
      !request.task.artifactOnlyReplay ||
      !['dev', 'fix-bug'].includes(request.task.flow) ||
      request.template.sourceId !== 'eval-candidate'
    )
      throw refusal('Local candidate templates require an artifact-only implementation trial.');
    const selected = candidateExecutionTemplate({
      path: path.join(request.task.taskDir, 'inputs/candidate-template.md'),
      relativePath: request.template.candidate.relativePath,
      markdown: request.template.candidate.markdown,
      flow: request.task.flow,
      platform: slot.platform,
      domain: request.task.domain,
    });
    if (
      selected.entry.id !== request.template.id ||
      selected.entry.sha256 !== request.template.sha256
    )
      throw refusal(
        'Frozen candidate template identity differs from the trial.',
        'TASK_TEMPLATE_CHANGED',
      );
    return { sources: [], selected };
  }
  const configured = resolveConfiguredExecutionTemplateSources(
    project.projectJson.execution_templates,
    {
      projectPackRoot: path.dirname(project.projectConfig),
      ...(process.env.FARMSLOT_TASK_SUPPORT_DIR
        ? {
            catalogRoot: path.join(
              process.env.FARMSLOT_TASK_SUPPORT_DIR,
              'projects',
              project.projectName,
            ),
          }
        : {}),
      env: { ...slot.machineEnv, ...process.env },
      ...(resolveSourceBinding ? { resolveSourceBinding } : {}),
    },
  );
  const unavailable = configured.unavailable.find(
    (source) => source.id === request.template.sourceId,
  );
  if (unavailable) {
    const variable = project.projectJson.execution_templates?.sources?.find(
      (source) => source.id === unavailable.id,
    )?.root.env;
    throw refusal(
      `Execution-template source "${unavailable.id}" is unavailable on this node (${unavailable.reason})${
        variable ? `; set ${variable} in the slot machine environment` : ''
      }.`,
      'TASK_TEMPLATE_SOURCE_UNAVAILABLE',
    );
  }
  const sources = [
    projectWorkerTemplateSource(project.projectName, project.projectTemplatesDir),
    ...configured.sources,
  ];
  const selected = selectExecutionTemplate({
    sources,
    flow: executionTemplateCatalogFlow(
      sources,
      project.projectJson.qa?.profiles,
      request.task.flow,
      request.template.id,
    ),
    platform: slot.platform,
    runMode: request.task.runMode,
    domain: request.task.domain,
    explicitId: request.template.id,
    defaults: project.projectJson.execution_templates?.defaults,
  });
  if (
    selected.entry.sourceId !== request.template.sourceId ||
    selected.entry.sha256 !== request.template.sha256
  )
    throw refusal(
      'Selected task template differs from the configured node catalog.',
      'TASK_TEMPLATE_CHANGED',
      'Before the first worker launch, use run.replayStep at write-task to select the current template and initialize it normally. An initialized worker keeps its frozen task and receipt.',
    );
  return { sources, selected };
}

/**
 * Recipe-host options for a hosted task, scoped like the gateway's slot recipe
 * calls. A native slot's device platform selects its provider family, as device
 * targeting does. Other pool platforms (`chrome-extension`, `cli`, `web`) name a
 * slot kind, not an adapter, so the shared slot context applies the pack's.
 */
export function hostedTaskRecipeHostOptions(
  slot: Pick<SlotVars, 'remoteRepo' | 'projectName' | 'slotId' | 'platform' | 'resourceVars'>,
  domain?: string,
): ReturnType<typeof projectRecipeHostOptions> {
  return projectRecipeHostOptions('task', slot.remoteRepo, {
    project: slot.projectName,
    slot: slot.slotId,
    ...(DEVICE_INVENTORY_PLATFORMS.some((platform) => platform === slot.platform)
      ? { platform: slot.platform }
      : {}),
    app: slot.resourceVars.app,
    ...(domain ? { domain } : {}),
  });
}

/**
 * ADR-049 Amendment 3: freeze the pack's required skill set against the slot
 * checkout. A missing file refuses task init, so preparation stops before dispatch.
 */
export function hostedRequiredSkills(
  projectJson: { required_skills?: unknown },
  repoRoot: string,
  task: { flow: string; platform: string; domain?: string },
): RequiredSkillSet | undefined {
  if (projectJson.required_skills === undefined) return undefined;
  try {
    return freezeRequiredSkills(repoRoot, parseRequiredSkillsConfig(projectJson.required_skills), {
      flow: task.flow,
      platform: task.platform,
      ...(task.domain ? { domain: task.domain } : {}),
    });
  } catch (error) {
    if (!(error instanceof RequiredSkillsError)) throw error;
    throw Object.assign(refusal(error.message, error.code), { userAction: REQUIRED_SKILLS_REPAIR });
  }
}

function nodeTerminalPolicy(projectJson: unknown, request: HostedTaskInitRequest) {
  const resolve: (
    config: unknown,
    flow: string,
    options: { mode?: string; proofMeasurement?: true; scriptedCommand?: true },
  ) => WorkerTerminalContractDocument = createRequire(import.meta.url)(
    '@farmslot/agent-runtime/scripts/worker-terminal-contract.cjs',
  ).resolveWorkerTerminalContract;
  const { flow, runMode: mode, terminalContract } = request.task;
  const proof = !request.scriptedCommand && flow === 'qa' && terminalContract?.proofMeasurement;
  return hostedTerminalPolicy(
    request.task,
    resolve(isRecord(projectJson) ? projectJson.worker_terminal : undefined, flow, {
      mode,
      ...(request.scriptedCommand ? { scriptedCommand: true } : {}),
      ...(proof === true ? { proofMeasurement: true } : {}),
    }),
  );
}

export async function runHostedTaskInit(inputFile: string): Promise<TaskInitResult> {
  const file = path.resolve(inputFile);
  if (!/^\.task-init-[0-9a-f-]{36}\.json$/.test(path.basename(file)))
    throw refusal('Only owned temporary task-init transport files are accepted.');
  const stat = fs.lstatSync(file);
  let candidateSourceDir: string | undefined;
  try {
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024)
      throw refusal('Hosted task request must be a regular file of at most 8 MiB.');
    const request = parseHostedTaskInitRequest(JSON.parse(fs.readFileSync(file, 'utf8')));
    const slot = await loadSlotVars(request.slotId);
    if (!isLocalPool(slot))
      throw refusal('Task initialization must run on the selected execution node.');
    const project = await loadProjectVars(slot.projectName);
    if (
      request.task.handoff.project !== slot.projectName ||
      request.task.platform !== slot.platform
    )
      throw refusal('Task project or platform differs from its selected slot.');
    const taskDir = ownedTaskDirectory(
      slot.remoteRepo,
      resolveProjectTaskDirName(project.projectJson),
      request.task.taskDir,
    );
    const shared = await import('@farmslot/recipe-cli/harness');
    if (fs.existsSync(path.join(taskDir, 'artifacts/harness-provenance.json'))) {
      let receipt: TaskExecutionProvenance;
      try {
        receipt = shared.verifySelectedTask(taskDir);
      } catch (error) {
        if (isRecord(error) && error.code === 'ENOENT')
          throw refusal(
            'The retained task belongs to another installation or task directory.',
            'TASK_PROVENANCE_RELOCATED',
          );
        throw error;
      }
      const metadata: unknown = JSON.parse(
        fs.readFileSync(path.join(taskDir, 'inputs/handoff.json'), 'utf8'),
      );
      if (
        !handoff(metadata) ||
        metadata.attemptId !== request.task.handoff.attemptId ||
        metadata.project !== slot.projectName ||
        metadata.flow !== request.task.flow ||
        !metadata.executionTemplate
      )
        throw refusal(
          'Existing task identity differs from this run.',
          'TASK_INIT_IDENTITY_CHANGED',
        );
      return {
        taskDir,
        taskDocument: path.join(taskDir, 'TASK.md'),
        checklist: fs.existsSync(path.join(taskDir, 'CHECKLIST.md'))
          ? path.join(taskDir, 'CHECKLIST.md')
          : null,
        mark: path.join(taskDir, 'mark'),
        handoff: path.join(taskDir, 'inputs/handoff.json'),
        terminalContract: path.join(taskDir, 'inputs/worker-terminal-contract.json'),
        bugInput: fs.existsSync(path.join(taskDir, 'inputs/bug-input.json'))
          ? path.join(taskDir, 'inputs/bug-input.json')
          : null,
        referenceCheckouts: fs.existsSync(path.join(taskDir, REFERENCE_CHECKOUTS_INPUT))
          ? path.join(taskDir, REFERENCE_CHECKOUTS_INPUT)
          : null,
        executionTemplate: metadata.executionTemplate,
        handoffMetadata: metadata,
        executionProvenance: receipt,
      };
    }
    if (
      fs.existsSync(path.join(taskDir, 'inputs/recipe-binding.json')) ||
      (!request.task.authored && fs.existsSync(path.join(taskDir, 'mark')))
    )
      throw refusal(
        'Task initialization is incomplete; preserve its files and recover the original initialization.',
        'TASK_INIT_PARTIAL',
      );
    const admittedSources = await executionSourceContext();
    const { sources, selected } = selectHostedTaskTemplate(
      {
        project,
        slot,
        ...(admittedSources
          ? {
              resolveSourceBinding: (selection) =>
                resolveSourceBinding(selection, admittedSources.materialization),
            }
          : {}),
      },
      request,
    );
    if (request.template.candidate) {
      // Tooling pins exclude task outputs; stage the source outside that tree.
      candidateSourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farmslot-candidate-template-'));
      selected.entry.path = path.join(candidateSourceDir, 'candidate-template.md');
      fs.writeFileSync(selected.entry.path, request.template.candidate.markdown);
    }
    const terminal = nodeTerminalPolicy(project.projectJson, request);
    const requiredSkills = hostedRequiredSkills(project.projectJson, slot.remoteRepo, request.task);
    const installation = cliInstallation();
    const produce = async (execution: import('@farmslot/agent-runtime').TaskExecutionInput) =>
      taskInit({
        ...request.task,
        ...(requiredSkills ? { requiredSkills } : {}),
        terminalContract: terminal,
        taskDir,
        taskDirLabel: path.relative(slot.remoteRepo, taskDir),
        template: { sources, selection: { ...selected, reason: request.template.selectionReason } },
        vars: {
          ...request.task.vars,
          TASK_DIR: path.relative(slot.remoteRepo, taskDir),
          REPO: slot.remoteRepo,
          SLOT: slot.slotId,
          SLOT_ID: slot.slotId,
          PLATFORM: slot.platform,
        },
        taskDocumentAdditions: request.taskDocumentAdditions,
        handoff: { ...request.task.handoff, templateProvenance: request.templateProvenance },
        execution,
      });
    if (request.binding === 'static') {
      if (project.projectJson.recipe?.provider || project.projectJson.vars?.mark_cmd)
        throw refusal('Static tasks cannot discard a declared provider or marker policy.');
      const scripted =
        request.runner === 'scripted' && process.env.FARMSLOT_ENABLE_SCRIPTED_SCENARIOS === '1';
      return await produce({
        ...installation,
        ...(scripted ? { reuseInstalledInputs: true } : {}),
        bindingIdentity: null,
        inputs: [scripted ? project.projectConfig : path.dirname(project.projectConfig)],
        excludedRoots: [
          ...(installation.excludedRoots ?? []),
          path.join(path.dirname(project.projectConfig), 'tasks'),
        ],
        selectedConfiguration: '{"identity":null}',
      });
    }
    const host = await hostedTaskRecipeHostOptions(slot, request.task.domain);
    return await shared.withProjectRecipeHost(host, async (selectedHost) => {
      if (
        !selectedHost.provider.commandOptions?.task ||
        !Array.isArray(selectedHost.provider.commandOptions.task.stepGates)
      )
        throw refusal('The selected provider does not declare task gates.');
      const execution = await shared.projectTaskExecution(selectedHost, installation);
      return produce(execution);
    });
  } finally {
    if (candidateSourceDir) fs.rmSync(candidateSourceDir, { recursive: true, force: true });
    if (stat.isFile() || stat.isSymbolicLink()) fs.rmSync(file, { force: true });
  }
}
