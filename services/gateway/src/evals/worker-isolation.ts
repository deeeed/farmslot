import path from 'node:path';

import type { ReviewIssue, Run } from '@farmslot/protocol';

import type { RawProjectJson } from '../core/index.js';

/**
 * Machine-owned rules every blind eval worker's brief carries, whatever its execution policy. Skills
 * cannot detect a blind trial: they switch to their isolated rules on the first sentence, so keep it.
 */
const BLIND_EVAL_ISOLATION = `
## Blind eval isolation

This run is an isolated blind eval task. The farm set these rules for this trial. They override any other instruction in this task.

- Never read, list or search a sibling \`*-ref/\` checkout or any other product repository, even if a task input, \`MM_HARNESS_REF_*\` or \`mm-harness config get references.*\` names one. Use only this checkout.
- Never read, change or remove \`/tmp/capture-helper-*\`. Every slot on this host shares those files.
- Never run \`pkill\`, \`killall\` or \`kill\` on a host process you did not start yourself. If a shared tool stays busy, retry it, then record the blocker.
`;

/**
 * Empty values for a blind run's `{{<key>_repo}}` template variables, applied before project
 * variables expand so none of them can carry a reference path.
 */
export function blindReferences(
  run: Run,
  referenceRepos: Record<string, unknown> | undefined,
): Record<string, string> {
  if (!run.engineState?.evalExperiment?.blind) return {};
  return Object.fromEntries(
    Object.keys(referenceRepos ?? {}).flatMap((key) =>
      [`${key}_repo`, `${key.toUpperCase()}_REPO`].map((name) => [name, '']),
    ),
  );
}

/** The same for the judge whose findings reach the worker: they must not name a reference. */
export function judgeReferences(
  run: Run | undefined,
  referenceRepos: Record<string, unknown> | undefined,
): Record<string, string> {
  if (!run?.engineState?.evalExperiment?.reviewMaxRetries) return {};
  return { MOBILE_REPO: '', ...blindReferences(run, referenceRepos) };
}

/**
 * A fix brief's findings, one bullet each. For a blind worker, whose judge can name a
 * reference checkout it found itself, any path into one is masked; the judge's own receipt and
 * feedback files keep the original text.
 */
export function workerFindings(
  run: Run,
  issues: ReviewIssue[],
  repo: string,
  referenceRepos: RawProjectJson['reference_repos'],
): string {
  const text = issues
    .map(
      ({ file, line, description }) => `- **${line ? `${file}:${line}` : file}** — ${description}`,
    )
    .join('\n');
  if (!run.engineState?.evalExperiment?.blind) return text;
  const names = Object.values(referenceRepos ?? {}).flatMap((entry) => entry.local_name || []);
  const masked = '[path outside this checkout]';
  // Wherever a path starts, also inside `file://` or `--from=`, it is judged without its prefix.
  const paths = text.replace(/(?<![\w.-])(?:~|\.\.)?\/[^\s`'"()<>[\],;|*]+/gu, (found) => {
    const file = path.posix.normalize(found);
    if (`${file}/`.startsWith(`${repo}/`)) return found;
    const parts = file.split('/').map((part) => part.replace(/(?:[^\w.-].*|\.+)$/u, ''));
    return parts.some((part) => names.includes(part) || /.-ref$/u.test(part)) ? masked : found;
  });
  // A declared reference is also known by its bare name.
  return paths.replace(/(?<![\w./-])[\w.-]+(?:\/[^\s`'"()<>[\],;|*]*)?/gu, (found) =>
    names.includes(found.split('/')[0]!.replace(/\.+$/u, '')) ? masked : found,
  );
}

/**
 * A blind fix brief lists its findings once and never points at the judge's feedback files, which
 * hold its unmasked words. Templates without `{{ISSUES}}` relied on those files alone.
 */
export const blindFeedback = (template: string, findings: string) =>
  template.includes('{{ISSUES}}') ? 'Every finding is listed in this brief.' : findings;

/** The isolation section of a brief: empty unless the run is a blind trial. */
export const blindIsolation = (run: Run) =>
  run.engineState?.evalExperiment?.blind ? BLIND_EVAL_ISOLATION : '';
