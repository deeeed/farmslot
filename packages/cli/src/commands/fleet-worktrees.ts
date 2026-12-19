import type { Command } from 'commander';

import { type FleetWorktreesPruneResult, formatDiskBytes, Methods } from '@farmslot/protocol';

import { bold, dim, green, red, yellow } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import { withProgress } from '../progress.js';

export function formatWorktreesPrune(result: FleetWorktreesPruneResult): string {
  const lines = [
    bold(
      `${result.apply ? 'Removed' : 'Would remove'} ${result.removed.length} worktree(s) of ${result.repo} on ${result.machine}`,
    ),
    ...result.removed.map((entry) => green(`  - ${entry.path}  ${dim(entry.reason)}`)),
    ...result.failed.map((entry) => red(`  ! ${entry.path}  ${entry.reason}`)),
    dim(`Kept ${result.kept.length}:`),
    ...result.kept.map((entry) => dim(`  = ${entry.path}  ${entry.reason}`)),
  ];
  if (result.diskFreeBeforeBytes !== undefined)
    lines.push(
      `Free: ${formatDiskBytes(result.diskFreeBeforeBytes)}${result.diskFreeAfterBytes !== undefined ? ` -> ${formatDiskBytes(result.diskFreeAfterBytes)}` : ''}`,
    );
  if (!result.apply && result.removed.length > 0)
    lines.push(yellow('Dry run. Re-run with --apply to remove them.'));
  return `${lines.join('\n')}\n`;
}

export function registerFleetWorktreesCommand(fleet: Command): void {
  fleet
    .command('worktrees')
    .description('Dead linked worktrees on the gateway host')
    .command('prune')
    .description(
      'List (or with --apply remove) worktrees whose PR is merged or closed; open PRs, slots, live cwds, locked and dirty worktrees stay',
    )
    .option('--repo <path>', "Any checkout of the repository (default: the gateway's checkout)")
    .option('--apply', 'Remove the listed worktrees (default is a dry run)')
    .action(async (opts: { repo?: string; apply?: boolean }, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const result = await withProgress(
          opts.apply ? 'Pruning worktrees' : 'Listing dead worktrees',
          () =>
            client.call<FleetWorktreesPruneResult>(Methods.FLEET_WORKTREES_PRUNE, {
              ...(opts.repo ? { repo: opts.repo } : {}),
              ...(opts.apply ? { apply: true } : {}),
            }),
          !emit.machine,
        );
        if (emit.machine) emit.ok(result);
        else output.write(formatWorktreesPrune(result));
        // Removals git refused leave worktrees behind: scripts must see that as a failure.
        if (result.failed.length > 0) process.exitCode = 1;
      } catch (err) {
        emit.fail(err);
      }
    });
}
