/** Repository suites whose inputs the test import graph cannot show. */
export function repositoryGuardPrTasks(command, changed) {
  const changedAny = (matches) => changed === null || changed.some(matches);
  const tasks = [];
  if (
    changedAny((file) =>
      /^(?:(?:apps|packages|services)\/.+\/)?(?:package|tsconfig)\.json$/.test(file),
    )
  )
    tasks.push(
      command(
        'typecheck-discovery',
        ['node', '--test', 'scripts/quality/run-typecheck.test.mjs'],
        1,
      ),
    );
  if (changedAny((file) => /^scripts\/(?:lib\/|tests\/|.*\.sh$)/.test(file)))
    tasks.push(command('shell-script-tests', ['bash', 'scripts/tests/run-shell-tests.sh'], 80));
  return tasks;
}
