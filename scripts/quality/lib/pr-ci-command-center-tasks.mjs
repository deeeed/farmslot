const VIEW_LINK_CONTRACT_TEST = 'apps/command-center/ui/src/utils/view-link-contract.test.ts';

export function pinnedParityTests(parity, eligible) {
  const pinned = [];
  for (const [label] of parity) {
    if (label === 'static review execution guard')
      pinned.push('services/gateway/src/review/static-review-execution.test.ts');
    if (label === 'wire budget') pinned.push('services/gateway/src/server/wire-budget.test.ts');
    if (label === 'deterministic receipt guard')
      pinned.push('packages/agent-runtime/test/deterministic-checks.test.cjs');
    if (label === 'view-link contract' && eligible.has(VIEW_LINK_CONTRACT_TEST))
      pinned.push(VIEW_LINK_CONTRACT_TEST);
  }
  return pinned;
}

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
