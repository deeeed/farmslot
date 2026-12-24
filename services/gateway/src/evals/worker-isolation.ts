import type { Run } from '@farmslot/protocol';

/** Machine-owned rules every blind eval worker's brief carries, whatever its execution policy. */
export const BLIND_EVAL_ISOLATION = `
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
export function blindReferenceBindings(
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
