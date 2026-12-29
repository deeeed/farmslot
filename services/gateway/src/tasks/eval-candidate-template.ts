import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  candidateExecutionTemplate,
  inferPlatformsFromBasename,
  type SelectedExecutionTemplate,
} from '@farmslot/agent-runtime';
import type { Run, RunEngineState, TemplateProvenance } from '@farmslot/protocol';

import type { ResolvedConfiguredExecutionTemplate } from './execution-template-catalog.js';
import type { HostedTaskInput } from './hosted-task-init.js';

/** What a blind trial's worker sees instead of the gateway path of its frozen template. */
const CANDIDATE_TEMPLATE_INPUT = 'inputs/candidate-template.md';

export type EvalCandidateTemplate = NonNullable<
  NonNullable<RunEngineState['evalExperiment']>['candidateTemplate']
>;

export async function readEvalCandidateTemplate(
  snapshot: EvalCandidateTemplate,
  context?: { flow: string; platform?: string; domain?: string },
): Promise<ResolvedConfiguredExecutionTemplate> {
  const selected = candidateExecutionTemplate({
    path: snapshot.path,
    markdown: await readFile(snapshot.path, 'utf8'),
    flow: snapshot.reference.flow,
    relativePath: snapshot.reference.relativePath,
    ...context,
  });
  if (selected.reference.sha256 !== snapshot.reference.sha256)
    throw new Error('Frozen candidate template hash mismatch.');
  return selected;
}

/**
 * The worker-visible name of a trial-owned template. The operator's file name can hold the source
 * PR number; only its platform suffix stays, because template selection reads it.
 */
export function candidateTemplateName(flow: string, fileName: string): string {
  const platform = inferPlatformsFromBasename(path.basename(fileName))?.[0];
  return `${flow}/candidate-template${platform ? `.${platform}` : ''}.md`;
}

type TrialRun = Pick<Run, 'engineState'>;

/** The template a task request carries: a trial sends its frozen bytes, a blind one no path. */
export function hostedTemplateInput(
  run: TrialRun,
  selected: SelectedExecutionTemplate & { markdown: string },
): Pick<HostedTaskInput, 'template' | 'candidateTemplateMarkdown'> {
  const trial = run.engineState?.evalExperiment;
  if (!trial?.candidateTemplate) return { template: selected };
  return {
    template: trial.blind
      ? { ...selected, entry: { ...selected.entry, path: CANDIDATE_TEMPLATE_INPUT } }
      : selected,
    candidateTemplateMarkdown: selected.markdown,
  };
}

/** Task provenance without the reference it repeats, or a blind trial's gateway directory. */
export function workerTemplateProvenance(
  run: TrialRun,
  { executionTemplate: _reference, ...provenance }: TemplateProvenance,
): Omit<TemplateProvenance, 'executionTemplate'> {
  const trial = run.engineState?.evalExperiment;
  if (!trial?.blind || !trial.candidateTemplate) return provenance;
  const { projectRepoPath: _gatewayDirectory, ...blind } = provenance;
  return blind;
}
