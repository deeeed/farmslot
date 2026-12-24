import path from 'node:path';

import type { ReviewIssue, Run } from '@farmslot/protocol';

import type { RawProjectJson } from '../core/index.js';

/** Machine-owned rules every blind eval worker's brief carries, whatever its execution policy. */
const BLIND_EVAL_ISOLATION = `
## Blind eval isolation

Set by the farm for this trial. It overrides any other instruction in this task.

- Never read, list or search a sibling \`*-ref/\` checkout, or any other checkout beside this one.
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
  const names = new Set(
    Object.values(referenceRepos ?? {}).flatMap((entry) => entry.local_name || []),
  );
  return text.replace(/[^\s`'"()<>[\],;|*]+/gu, (token) => {
    const file = path.posix.normalize(token);
    if (`${file}/`.startsWith(`${repo}/`)) return token;
    const segments = file.split('/').map((segment) => segment.replace(/[^\w-]+\d*$/u, ''));
    const outside = /^(?:\/|~|\.\.\/)/u.test(file);
    const reference = segments.some(
      (segment) => names.has(segment) || (outside && /.-ref$/u.test(segment)),
    );
    return reference ? '[path outside this checkout]' : token;
  });
}

/** The isolation section of a brief: empty unless the run is a blind trial. */
export const blindIsolation = (run: Run) =>
  run.engineState?.evalExperiment?.blind ? BLIND_EVAL_ISOLATION : '';
