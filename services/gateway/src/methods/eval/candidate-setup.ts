import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { candidateExecutionTemplate, executionTemplateReference } from '@farmslot/agent-runtime';
import {
  type EvalExperimentCreateParams,
  type EvalPackageAxes,
  type EvalPackageAxisRef,
  type EvalProofInput,
  evalTaskProfileFlow,
  type EvalTrialStartParams,
  type ExecutionTemplateReference,
  type ExecutionTemplateRunMode,
  resolveRunCreateMode,
  type RunSkillsSourceOverride,
  type TaskTemplateSelection,
  type TemplateProvenance,
  toPortableSkillsSourceOverride,
  type WorkerTransport,
} from '@farmslot/protocol';

import { loadProjectVars } from '../../core/config.js';
import { fileExists } from '../../evals/package-store.js';
import { skillsOverrideEnv } from '../../host-services/skills-source-override.js';
import { harnessRoot } from '../../projects/harness-root.js';
import { assertFetchableHarnessRef } from '../../run-engine/eval-harness-lifecycle.js';
import {
  assertRunnerTransport,
  isKnownRunner,
  normalizeRunner,
  runnerHasNativeTransport,
} from '../../runners/registry.js';
import { candidateTemplateName } from '../../tasks/eval-candidate-template.js';
import {
  configuredExecutionTemplateOptions,
  projectUsesExecutionTemplateCatalog,
  readConfiguredExecutionTemplateSnapshot,
  resolveConfiguredExecutionTemplate,
  withSkillsSourceOverrideProvenance,
} from '../../tasks/execution-template-catalog.js';
import {
  listWorkerTemplateOptions,
  parseWorkerTemplateFileName,
  resolveWorkerTemplateSelection,
} from '../../tasks/worker-template-options.js';
import { buildTemplateProvenance, FLOW_TO_TEMPLATE } from '../../tasks/writer.js';

import { resolveReviewTemplate } from './review-template.js';

function axisRefFromString(name: string | undefined): EvalPackageAxisRef | undefined {
  const trimmed = name?.trim();
  return trimmed ? { name: trimmed } : undefined;
}

export function axesWithExecutionDefaults(
  axes: EvalPackageAxes,
  params: Pick<EvalTrialStartParams, 'runner' | 'model'>,
): EvalPackageAxes {
  return {
    ...axes,
    runner: axes.runner ?? axisRefFromString(params.runner),
    model: axes.model ?? axisRefFromString(params.model),
  };
}

/**
 * Records the transport the trial runs with. Tmux leaves the axis unset, so an explicit tmux trial
 * stays the same candidate as trials recorded before native became the default.
 */
export function axesForTrialTransport(
  axes: EvalPackageAxes,
  transport: WorkerTransport,
): EvalPackageAxes {
  const { transport: _callerTransport, ...rest } = axes;
  return transport === 'native' ? { ...rest, transport } : rest;
}

/**
 * The transport a trial runs with: the caller's, else native when the runner it executes supports
 * it. The operator's session-transport default never changes what a trial measures. A trial that
 * names no runner stays in tmux, because its slot picks the runner only at dispatch.
 */
export function trialRunTransport(
  transport: EvalTrialStartParams['transport'],
  runner: string | undefined,
): WorkerTransport {
  const known = isKnownRunner(runner) ? normalizeRunner(runner) : undefined;
  const resolved = transport ?? (known && runnerHasNativeTransport(known) ? 'native' : 'tmux');
  if (known) assertRunnerTransport(known, resolved);
  return resolved;
}

function fullSha(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && /^[0-9a-f]{40}$/i.test(trimmed) ? trimmed : undefined;
}

export function harnessLifecycleForAxes(project: string, axes: EvalPackageAxes) {
  const harness = axes.harness;
  if (!harness) return undefined;
  assertFetchableHarnessRef(harness);
  const adapter = harnessAdapterForProject(project, harness);
  const explicitPath = harness.path?.trim();
  const hasRequestedRef = Boolean(harness.ref?.trim() || harness.hash?.trim());
  let source = explicitPath || harness.name?.trim();
  if (!source && hasRequestedRef) source = 'recipe-harness';
  const version = harness.version?.trim();
  return {
    source,
    requestedRef:
      harness.ref ??
      harness.hash ??
      (version && version !== 'mobile' && version !== 'extension' ? version : undefined),
    resolvedSha: fullSha(harness.hash) ?? fullSha(harness.ref),
    adapter,
    manifestPath: adapter ? `${harnessRoot()}/${adapter}/manifest.json` : undefined,
    installStatus: 'pending' as const,
    verifyStatus: 'pending' as const,
    cleanupStatus: 'pending' as const,
  };
}

function harnessAdapterForProject(
  project: string,
  harness: EvalPackageAxisRef,
): string | undefined {
  if (harness.version === 'mobile' || harness.version === 'extension') return harness.version;
  if (project.includes('mobile')) return 'mobile';
  if (project.includes('extension')) return 'extension';
  return harness.name;
}

function resolveTemplateFileName(
  taskProfile: EvalExperimentCreateParams['taskProfile'],
  axis?: EvalPackageAxisRef,
): string {
  const axisPath = axis?.path?.trim();
  if (axisPath) return path.basename(axisPath);
  const axisName = axis?.name?.trim();
  if (axisName?.endsWith('.md')) return path.basename(axisName);
  return FLOW_TO_TEMPLATE[taskProfile] ?? `${taskProfile}.md`;
}

interface CandidateTemplateResolution {
  axes: EvalPackageAxes;
  provenance?: TemplateProvenance;
  templateContent?: string;
  taskTemplate?: TaskTemplateSelection;
  executionTemplate?: ExecutionTemplateReference;
  mode?: ExecutionTemplateRunMode;
  missingData: string[];
}

/**
 * Resolve the candidate template. With a Skills override, catalog templates resolve from
 * the override checkout and carry the same provenance run creation stamps, so queued and
 * slot-bound admission compare equal snapshots.
 */
export async function resolveCandidateTemplateProvenance(
  project: string,
  taskProfile: EvalExperimentCreateParams['taskProfile'],
  axes: EvalPackageAxes,
  proof?: EvalProofInput,
  candidateTemplatePath?: string,
  domain?: string,
  skillsSourceOverride?: RunSkillsSourceOverride,
): Promise<CandidateTemplateResolution> {
  const resolved = await resolveCandidateTemplate(
    project,
    taskProfile,
    axes,
    proof,
    candidateTemplatePath,
    domain,
    skillsSourceOverride
      ? { ...process.env, ...skillsOverrideEnv(skillsSourceOverride) }
      : undefined,
  );
  if (!skillsSourceOverride) return resolved;
  const projectVars = await loadProjectVars(project);
  const executionTemplate = resolved.executionTemplate
    ? withSkillsSourceOverrideProvenance(
        projectVars,
        resolved.executionTemplate,
        skillsSourceOverride,
      )
    : undefined;
  return {
    ...resolved,
    executionTemplate,
    provenance: resolved.provenance
      ? {
          ...resolved.provenance,
          skillsSourceOverride: toPortableSkillsSourceOverride(skillsSourceOverride),
          ...(resolved.provenance.executionTemplate ? { executionTemplate } : {}),
        }
      : undefined,
  };
}

/** A template the trial freezes for itself: an arm's own file, or a review case's checklist. */
async function resolveTrialOwnedTemplate(
  project: string,
  taskProfile: EvalExperimentCreateParams['taskProfile'],
  axes: EvalPackageAxes,
  candidateTemplatePath: string | undefined,
  options: { domain?: string; env?: NodeJS.ProcessEnv },
): Promise<CandidateTemplateResolution> {
  if (taskProfile === 'proof')
    throw new Error('Proof template cannot override the admitted QA snapshot.');
  const selected =
    taskProfile === 'review' || !candidateTemplatePath
      ? await resolveReviewTemplate(project, axes, candidateTemplatePath, options)
      : candidateExecutionTemplate({
          path: candidateTemplatePath,
          relativePath: `${taskProfile}/${path.basename(candidateTemplatePath)}`,
          markdown: await readFile(candidateTemplatePath, 'utf8'),
          flow: taskProfile,
        });
  const expectedHash = axes.template?.hash?.trim();
  if (taskProfile !== 'review' && expectedHash && expectedHash !== selected.entry.sha256)
    throw new Error(
      `Candidate template hash mismatch: expected ${expectedHash}, resolved ${selected.entry.sha256}.`,
    );
  const flow = evalTaskProfileFlow(taskProfile);
  // The axes keep the operator's file name; the run and its worker get a neutral one.
  const { reference } = candidateExecutionTemplate({
    path: selected.entry.path,
    relativePath: candidateTemplateName(flow, selected.entry.relativePath),
    markdown: selected.markdown,
    flow,
  });
  const { projectRepoPath: _operatorDirectory, ...provenance } = await buildTemplateProvenance({
    flowType: flow,
    project,
    templatePath: selected.entry.path,
    templateName: reference.relativePath,
    templateContent: selected.markdown,
    role: 'eval-candidate',
    source: 'external',
  });
  return {
    axes: {
      ...axes,
      template: {
        name: selected.entry.id,
        path: selected.entry.relativePath,
        hash: selected.entry.sha256,
      },
    },
    provenance: {
      ...provenance,
      templatePath: reference.relativePath,
      executionTemplate: reference,
    },
    executionTemplate: reference,
    templateContent: selected.markdown,
    mode: 'autonomous',
    missingData: [],
  };
}

async function resolveCandidateTemplate(
  project: string,
  taskProfile: EvalExperimentCreateParams['taskProfile'],
  axes: EvalPackageAxes,
  proof: EvalProofInput | undefined,
  candidateTemplatePath: string | undefined,
  domain: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
): Promise<CandidateTemplateResolution> {
  if (candidateTemplatePath || taskProfile === 'review')
    return resolveTrialOwnedTemplate(project, taskProfile, axes, candidateTemplatePath, {
      domain,
      env,
    });
  if (taskProfile === 'proof') {
    if (!proof) throw new Error('Proof trial is missing its admitted input.');
    const frozen = proof.executionTemplate;
    const expected: EvalPackageAxisRef = {
      name: frozen.id,
      path: frozen.relativePath,
      hash: frozen.sha256,
      ref: frozen.sourceRevision,
      version: frozen.version,
    };
    if (
      axes.template &&
      Object.entries(axes.template).some(
        ([key, value]) =>
          value !== undefined && value !== expected[key as keyof EvalPackageAxisRef],
      )
    )
      throw new Error('Proof template axis cannot override the admitted QA snapshot.');
    const vars = await loadProjectVars(project);
    const snapshot = await readConfiguredExecutionTemplateSnapshot(vars, { ...frozen, flow: 'qa' });
    const provenance = await buildTemplateProvenance({
      flowType: 'qa',
      project,
      templatePath: snapshot.entry.path,
      templateName: snapshot.entry.relativePath,
      templateContent: snapshot.markdown,
      templateVariant: null,
      templateIsDefault: true,
      role: 'eval-candidate',
      source: snapshot.entry.sourceKind === 'project' ? 'current-project' : 'external',
      projectRepoPath: path.dirname(vars.projectConfig),
    });
    return {
      axes: { ...axes, template: expected },
      provenance: { ...provenance, taskProfile, executionTemplate: frozen },
      templateContent: snapshot.markdown,
      executionTemplate: frozen,
      mode: 'autonomous',
      missingData: [],
    };
  }
  const missingData: string[] = [];
  const projectVars = await loadProjectVars(project);
  const catalog = projectUsesExecutionTemplateCatalog(projectVars);
  const requestedDomain = domain?.trim() || undefined;
  if (axes.template?.hash?.trim() && !catalog) {
    return { axes, missingData };
  }
  let fileName = resolveTemplateFileName(taskProfile, axes.template);
  const parsedProjectOwnedTemplate = parseWorkerTemplateFileName(taskProfile, fileName);
  let templatePath = path.join(projectVars.projectTemplatesDir, 'worker', fileName);
  let templateContent: string;
  let templateVariant: string | null = null;
  let templateIsDefault = false;
  let templateSource: TemplateProvenance['source'] = 'current-project';
  let executionTemplate: ExecutionTemplateReference | undefined;
  let taskTemplate: TaskTemplateSelection | undefined;
  if (catalog) {
    const requestedPath =
      axes.template?.path?.trim() ||
      (axes.template?.name?.trim().endsWith('.md') ? axes.template.name.trim() : undefined);
    let explicitId: string | undefined;
    if (requestedPath) {
      const { options } = await configuredExecutionTemplateOptions(projectVars, {
        flow: taskProfile,
        ...(requestedDomain ? { domain: requestedDomain } : {}),
        ...(env ? { env } : {}),
      });
      const exact = options.filter((entry) => entry.relativePath === requestedPath);
      const matches = exact.length
        ? exact
        : options.filter(
            (entry) => path.basename(entry.relativePath) === path.basename(requestedPath),
          );
      if (matches.length > 1)
        throw new Error(
          `Candidate template path is ambiguous: ${requestedPath}. Candidates: ${matches
            .map((entry) => `${entry.relativePath} (${entry.sourceId})`)
            .sort()
            .join(', ')}`,
        );
      const entry = matches[0];
      if (!entry)
        throw new Error(
          `Candidate template is unavailable in the project catalog: ${requestedPath}`,
        );
      explicitId = entry.id;
    }
    const snapshot = await resolveConfiguredExecutionTemplate(projectVars, {
      flow: taskProfile,
      runMode: 'autonomous',
      explicitId,
      ...(requestedDomain ? { domain: requestedDomain } : {}),
      ...(env ? { env } : {}),
    });
    const expectedHash = axes.template?.hash?.trim();
    if (expectedHash && expectedHash !== snapshot.entry.sha256) {
      throw new Error(
        `Candidate template hash mismatch for ${snapshot.entry.relativePath}: expected ${expectedHash}, resolved ${snapshot.entry.sha256}. Refresh the candidate strategy to use the current template.`,
      );
    }
    fileName = snapshot.entry.relativePath;
    templatePath = snapshot.entry.path;
    templateContent = snapshot.markdown;
    executionTemplate = executionTemplateReference(snapshot.entry);
    templateSource = snapshot.entry.sourceKind === 'project' ? 'current-project' : 'external';
    const identity = parseWorkerTemplateFileName(taskProfile, fileName);
    templateVariant = identity?.variant ?? null;
    templateIsDefault = !requestedPath || identity?.isDefault === true;
  } else if (parsedProjectOwnedTemplate) {
    if (!(await fileExists(templatePath))) {
      missingData.push('template-provenance-missing');
      return { axes, missingData };
    }
    const selectedTemplate = await resolveWorkerTemplateSelection(projectVars, taskProfile, {
      fileName,
    });
    templatePath = selectedTemplate.templatePath;
    templateContent = selectedTemplate.content;
    taskTemplate = { fileName: selectedTemplate.fileName, variant: selectedTemplate.variant };
    templateVariant = selectedTemplate.variant ?? null;
    templateIsDefault = selectedTemplate.isDefault;
  } else {
    if (!(await fileExists(templatePath))) {
      missingData.push('template-provenance-missing');
      return { axes, missingData };
    }
    templateContent = await readFile(templatePath, 'utf-8');
  }
  const provenance = await buildTemplateProvenance({
    flowType: evalTaskProfileFlow(taskProfile),
    project,
    templatePath,
    templateName: fileName,
    templateContent,
    templateVariant,
    templateIsDefault,
    role: 'eval-candidate',
    source: templateSource,
  });
  return {
    provenance,
    executionTemplate,
    mode: executionTemplate
      ? resolveRunCreateMode({
          flowType: evalTaskProfileFlow(taskProfile),
          taskTemplateFileName: fileName,
          templateOptions: await listWorkerTemplateOptions(
            projectVars,
            evalTaskProfileFlow(taskProfile),
          ),
        })
      : undefined,
    templateContent,
    taskTemplate,
    missingData,
    axes: axes.template?.hash?.trim()
      ? { ...axes, template: { ...axes.template, hash: provenance.contentHash } }
      : {
          ...axes,
          template: {
            ...axes.template,
            path:
              axes.template?.path ??
              (executionTemplate ? fileName : `templates/worker/${fileName}`),
            name: axes.template?.name ?? fileName.replace(/\.md$/, ''),
            hash: provenance.contentHash,
            ref: provenance.projectRepoHeadSha ?? axes.template?.ref,
          },
        },
  };
}
