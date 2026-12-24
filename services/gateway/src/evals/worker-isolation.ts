/** Machine-owned rules every blind eval worker's brief carries, whatever its execution policy. */
export const BLIND_EVAL_ISOLATION = `
## Blind eval isolation

Set by the farm for this trial. It overrides any other instruction in this task.

- Never read, list or search a sibling \`*-ref/\` checkout, or any other checkout beside this one.
- Never read, change or remove \`/tmp/capture-helper-*\`. Every slot on this host shares those files.
- Never run \`pkill\`, \`killall\` or \`kill\` on a host process you did not start yourself. If a shared tool stays busy, retry it, then record the blocker.
`;
