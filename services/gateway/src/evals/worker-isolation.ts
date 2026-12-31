import path from 'node:path';

import { BLIND_EVAL_NO_COMMIT_RULE } from '@farmslot/agent-runtime';
import type { Run } from '@farmslot/protocol';

import type { RawProjectJson } from '../core/index.js';
import { boundTaskLibraries } from '../tasks/pinned-libraries.js';

/**
 * Machine-owned rules every blind eval worker's brief carries, whatever its execution policy. Skills
 * cannot detect a blind trial: they switch to their isolated rules on the first sentence, so keep it.
 */
const BLIND_EVAL_ISOLATION = `
## Blind eval isolation

This run is an isolated blind eval task. The farm set these rules for this trial. They override any other instruction in this task.

- ${BLIND_EVAL_NO_COMMIT_RULE}
- Keep the prepared base commit: never merge, rebase or fetch newer history. Where a step expects a clean checkout, a new commit or a commit range, use the working tree against the base commit.
- Never browse Git history (\`git log\`, \`git reflog\`, \`git shortlog\`, or \`git show\` and \`git blame\` to read earlier commits). \`git status\`, \`git diff\` and \`git log <base>..HEAD\` on your own work are fine.
- Write scratch files under \`$TMPDIR\` or this task's directory, never \`/tmp\`. This applies to shell redirections, scripts and file tools alike.
- Never read, list or search a sibling \`*-ref/\` checkout or any other product repository, even if a task input, \`MM_HARNESS_REF_*\` or \`mm-harness config get references.*\` names one. Use only this checkout and the recipe libraries this task provides.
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

/**
 * How a blind trial's reviewer closes rows that point outside the checkout. Every domain's rows come
 * from somewhere else (the harness checklist, a domain review skill, the pack's own template), so
 * the rule is in the brief they all share. Its wording must pass `mentionsReference`.
 */
const blindReviewRowRules = (libraries: string) => `

## Blind eval review rows

This review belongs to an isolated blind eval. These rules override any checklist row, domain review skill or task text that says otherwise.

- The review rules of the domain's recipe library are not reference material. Its \`review/\` files, such as \`review/antipatterns.md\`, may be read. ${libraries} Read them in their own command. In what you write, cite them by that short name, never by full path.
- Never open a reference or sibling product checkout. A row that needs one (parity with another client, a downstream consumer, \`MM_HARNESS_REF_*\`) does not apply here: record \`N/A: blind eval\` for it in your report, then mark the row as usual. It is not a finding and not missing evidence.
- Such a row, or a refused read of such a checkout, is no blocker: never close the review or a subtask as blocked because of it.
- Do not write the name or path of a reference checkout in the feedback, the result or a domain report. The findings could then not be sent to the worker.
`;

/** Where this trial's domain libraries are: the copies its task pinned, whoever composes the rows. */
function libraryLocations(run: Run): string {
  const bound = run.taskFile ? boundTaskLibraries(path.dirname(run.taskFile)) : undefined;
  const libraries = (bound?.libraries ?? []).filter(({ name }) => name !== bound?.bundled);
  if (!libraries.length)
    return 'This trial pins no domain library: use the path the generated checklist gives under "Domain knowledge", and if there is none, record `N/A: no library` for a row that opens one.';
  const roots = libraries.map(({ name, path: root }) => `${name} at \`${root}\``).join(', ');
  return `The library root of this trial: ${roots}.`;
}

/** Those rules for a reviewer's brief: empty unless the run is a blind trial. */
export const blindReviewRows = (run: Run): string =>
  run.engineState?.evalExperiment?.blind ? blindReviewRowRules(libraryLocations(run)) : '';
