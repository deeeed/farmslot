import path from 'node:path';

import { BLIND_EVAL_NO_COMMIT_RULE } from '@farmslot/agent-runtime';
import type { Run } from '@farmslot/protocol';

import type { RawProjectJson } from '../core/index.js';

/**
 * Machine-owned rules every blind eval worker's brief carries, whatever its execution policy. Skills
 * cannot detect a blind trial: they switch to their isolated rules on the first sentence, so keep it.
 */
const BLIND_EVAL_ISOLATION = `
## Blind eval isolation

This run is an isolated blind eval task. The farm set these rules for this trial. They override any other instruction in this task.

- ${BLIND_EVAL_NO_COMMIT_RULE}
- Keep the prepared base commit: never merge, rebase or fetch newer history. Where a step expects a clean checkout, a new commit or a commit range, use the working tree against the base commit.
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
 * Whether text may point outside the checkout at a reference or sibling repository. It fails closed:
 * any `-ref` name, `../` or home path counts, since free text cannot be masked reliably.
 */
export function mentionsReference(
  text: string,
  repo: string,
  referenceRepos: RawProjectJson['reference_repos'],
): boolean {
  const found = text.toLowerCase();
  const own = repo.toLowerCase();
  const ownName = path.posix.basename(own);
  if (/\w-ref(?![\w-])|\.\.\/|~\/|\$\{?home\b/u.test(found)) return true;
  // Only the exact checkout is exempt: `repo copy`, `repo@2` and `repo-2` are siblings.
  const ownPath = /^(?:$|[/\n"'`)\]:]|[.,;!?](?:\s|$))/u;
  const besideCheckout = found.split(`${path.posix.dirname(own)}/`).slice(1);
  if (
    besideCheckout.some((at) => !at.startsWith(ownName) || !ownPath.test(at.slice(ownName.length)))
  )
    return true;
  const outsideOwn = found.replaceAll(own, '');
  return Object.values(referenceRepos ?? {}).some(({ local_name: name }) => {
    const reference = name?.trim().toLowerCase();
    if (!reference || reference === ownName) return false;
    return (reference.startsWith(ownName) ? found : outsideOwn).includes(reference);
  });
}

/** The isolation section of a brief: empty unless the run is a blind trial. */
export const blindIsolation = (run: Run) =>
  run.engineState?.evalExperiment?.blind ? BLIND_EVAL_ISOLATION : '';
