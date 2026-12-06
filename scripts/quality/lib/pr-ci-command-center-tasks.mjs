export function commandCenterPrTasks(command, affected, touches) {
  const tasks = [];
  if (affected.has('@farmslot/command-center') || affected.has('@farmslot/command-center-ui')) {
    tasks.push(
      command('command-center-authority', [
        'bash',
        'apps/command-center/scripts/check-auto-recovery-authority.sh',
      ]),
      command('recipe-operational-scripts', [
        'node',
        '--test',
        'apps/command-center/scripts/agentic/run-recipe.test.mjs',
        'apps/command-center/scripts/agentic/recording-target.test.mjs',
      ]),
    );
  }
  if (
    affected.has('@farmslot/command-center-ui') ||
    touches(['scripts/quality/check-bundle-budget', 'scripts/quality/bundle-budget.json'])
  ) {
    tasks.push(
      command('command-center-ui-bundle-budget', ['yarn', 'quality:bundle-budget:ci'], 45),
    );
  }
  return tasks;
}
