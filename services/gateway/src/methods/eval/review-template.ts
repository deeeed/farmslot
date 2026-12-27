// The checklist a review trial's worker follows: an arm's own file, a `review-pr` template of the
// project, or the built-in one. All of them run as a trial-owned snapshot in the `dev` flow.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { candidateExecutionTemplate, sha256Text } from '@farmslot/agent-runtime';
import {
  EVAL_REVIEW_COMMENTS,
  EVAL_REVIEW_REPORT,
  type EvalPackageAxes,
  evalTaskProfileFlow,
} from '@farmslot/protocol';

import { loadProjectVars } from '../../core/config.js';
import {
  configuredExecutionTemplateOptions,
  resolveConfiguredExecutionTemplate,
} from '../../tasks/execution-template-catalog.js';

const DEFAULT_REVIEW_TEMPLATE = `---
id: eval-review-default
title: Blind code review
---

# Blind code review

Review the supplied change as its only reviewer. Report defects that matter, each with evidence from the code.

## Checklist

- [ ] 1. Read the task and the whole diff of the supplied change
- [ ] 2. Read the changed code in place, with its callers and its tests
- [ ] 3. Check correctness, error handling, concurrency, security and missing tests, and drop every finding the code does not support
- [ ] 4. Write \`${EVAL_REVIEW_REPORT}\` and \`${EVAL_REVIEW_COMMENTS}\`
- [ ] 5. Finish with \`./mark complete --mark-last\`
`;

interface ReviewTemplateSource {
  markdown: string;
  fileName: string;
}

/** The project's own checklist an arm names by file, so two arms can compare two of them. */
async function namedReviewTemplate(
  project: string,
  requested: string,
  options: { domain?: string; env?: NodeJS.ProcessEnv },
): Promise<ReviewTemplateSource> {
  const vars = await loadProjectVars(project);
  const catalog = await configuredExecutionTemplateOptions(vars, {
    flow: 'review-pr',
    ...options,
  });
  const exact = catalog.options.filter((entry) => entry.relativePath === requested);
  const matches = exact.length
    ? exact
    : catalog.options.filter(
        (entry) => path.basename(entry.relativePath) === path.basename(requested),
      );
  if (matches.length !== 1)
    throw new Error(
      matches.length
        ? `Review template ${requested} is ambiguous in project ${project}: ${matches
            .map((entry) => `${entry.relativePath} (${entry.sourceId})`)
            .sort()
            .join(', ')}`
        : `Review template ${requested} is not a review-pr template of project ${project}. Name one, or pass candidateTemplatePath.`,
    );
  const { entry, markdown } = await resolveConfiguredExecutionTemplate(vars, {
    flow: 'review-pr',
    runMode: 'autonomous',
    explicitId: matches[0].id,
    ...options,
  });
  return { markdown, fileName: path.basename(entry.relativePath) };
}

/** The snapshot runs in the trial's flow, whatever flow its author wrote it for. */
function inTrialFlow(markdown: string, flow: string): string {
  const frontmatter = /^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/.exec(markdown)?.[0];
  return frontmatter
    ? frontmatter.replace(/^flow:.*$/m, `flow: ${flow}`) + markdown.slice(frontmatter.length)
    : markdown;
}

/** The checklist of a review arm, frozen for its trial. */
export async function resolveReviewTemplate(
  project: string,
  axes: EvalPackageAxes,
  candidateTemplatePath: string | undefined,
  options: { domain?: string; env?: NodeJS.ProcessEnv },
) {
  const { template, prompt } = axes;
  // A prompt is only a label here: two arms that differ by it alone would run the same review.
  if (prompt && (prompt.path || prompt.hash || (prompt.name && prompt.name !== 'review')))
    throw new Error(
      'A review trial takes its instructions from its checklist. Compare prompts as checklists: name a review-pr template, or pass candidateTemplatePath.',
    );
  const requested = template?.path?.trim() || template?.name?.trim();
  if (!candidateTemplatePath && requested && !requested.endsWith('.md'))
    throw new Error(`Review template ${requested} is not a worker template file ending in .md.`);
  const source: ReviewTemplateSource = candidateTemplatePath
    ? {
        markdown: await readFile(candidateTemplatePath, 'utf8'),
        fileName: path.basename(candidateTemplatePath),
      }
    : requested
      ? await namedReviewTemplate(project, requested, options)
      : { markdown: DEFAULT_REVIEW_TEMPLATE, fileName: 'review-default.md' };
  const flow = evalTaskProfileFlow('review');
  const selected = candidateExecutionTemplate({
    path: candidateTemplatePath ?? path.join(path.sep, 'eval-review', source.fileName),
    relativePath: `${flow}/${source.fileName}`,
    markdown: inTrialFlow(source.markdown, flow),
    flow,
  });
  const expected = template?.hash?.trim();
  if (expected && ![selected.entry.sha256, sha256Text(source.markdown)].includes(expected))
    throw new Error(
      `Review template hash mismatch: expected ${expected}, resolved ${selected.entry.sha256}.`,
    );
  return selected;
}
