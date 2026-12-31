import type { Command } from 'commander';

import {
  isTerminalRunStatus,
  type Run,
  type RunBulkDeleteResult,
  type RunBundleCollection,
  type RunDeleteResult,
} from '@farmslot/protocol';

import { bold, green } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import { withProgress } from '../progress.js';

interface DeletePreview {
  runId: string;
  status?: Run['status'];
  ticketOrPr?: string;
  /** Why the gateway would refuse this run. */
  refused?: string;
}

/** What the gateway checks first; it decides again, with its slot and worker guards, on delete. */
export function previewRunDelete(run: Run): DeletePreview {
  const refused = !isTerminalRunStatus(run.status)
    ? `still active (${run.status}); cancel it first`
    : run.backlogReconcilePending
      ? 'backlog reconciliation is pending; retry shortly'
      : undefined;
  return {
    runId: run.id,
    status: run.status,
    ticketOrPr: run.ticketOrPr,
    ...(refused ? { refused } : {}),
  };
}

function bundleLine(bundles: RunBundleCollection | undefined): string {
  if (!bundles) return 'Bundle cleanup: not reported; this gateway predates it';
  const freed = `Bundle cleanup: ${(bundles.reclaimedBytes / 1e6).toFixed(1)} MB freed`;
  return bundles.error ? `${freed}; some bundles stay: ${bundles.error}` : freed;
}

export function registerRunDeleteCommand(run: Command): void {
  run
    .command('delete <runId...>')
    .description('Permanently delete ended runs and the retained bundles only they use')
    .option('--dry-run', 'Show what would be deleted and change nothing')
    .option('-y, --yes', 'Delete without asking (required when not interactive)')
    .action(async (ids: string[], opts: { dryRun?: boolean; yes?: boolean }, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      const runIds = [...new Set(ids)];
      try {
        const preview = await withProgress(
          `Reading ${runIds.length} run(s)`,
          () =>
            Promise.all(
              runIds.map(async (runId) => {
                try {
                  return previewRunDelete(
                    (await client.call<{ run: Run }>('run.get', { runId })).run,
                  );
                } catch (err) {
                  // Named per run, so one wrong id does not hide what happens to the others.
                  return { runId, refused: err instanceof Error ? err.message : String(err) };
                }
              }),
            ),
          !emit.machine,
        );
        if (!emit.machine)
          for (const row of preview) {
            const label = [row.runId, row.status, row.ticketOrPr].filter(Boolean).join('  ');
            output.write(`  ${label}${row.refused ? `  (kept: ${row.refused})` : ''}\n`);
          }
        const targets = preview.filter((row) => !row.refused).map((row) => row.runId);
        const refused = preview.flatMap((row) =>
          row.refused ? [{ runId: row.runId, reason: row.refused }] : [],
        );
        if (opts.dryRun) {
          if (emit.machine) emit.ok({ dryRun: true, runs: preview });
          else output.write(`Would delete ${targets.length} run(s); nothing was changed\n`);
          return;
        }
        if (!targets.length)
          throw new Error(
            `No run can be deleted: ${refused.map((row) => `${row.runId}: ${row.reason}`).join('; ')}`,
          );
        if (!opts.yes) {
          if (emit.machine || !process.stdin.isTTY)
            throw Object.assign(new Error('Deleting runs cannot be undone and needs --yes here'), {
              code: 'CONFIRMATION_REQUIRED',
              userAction: 'Check the list with --dry-run, then run the command again with --yes.',
            });
          const { confirm } = await import('@clack/prompts');
          const answer = await confirm({
            message: `Permanently delete ${targets.length} run(s)?`,
            initialValue: false,
          });
          if (answer !== true) {
            output.write('Nothing was deleted\n');
            return;
          }
        }
        const result = await withProgress(
          `Deleting ${targets.length} run(s)`,
          async (): Promise<RunBulkDeleteResult> => {
            if (targets.length > 1)
              return client.call<RunBulkDeleteResult>('run.bulkDelete', {
                runIds: targets,
                collectBundles: true,
              });
            const { bundles, linkError } = await client.call<RunDeleteResult>('run.delete', {
              runId: targets[0],
              collectBundles: true,
            });
            return {
              deleted: 1,
              deletedRunIds: targets,
              ...(linkError ? { linkErrors: [{ runId: targets[0]!, reason: linkError }] } : {}),
              ...(bundles ? { bundles } : {}),
            };
          },
          !emit.machine,
        );
        const skipped = [...refused, ...(result.skipped ?? [])];
        // Some runs the caller named are still there.
        const exitCode = skipped.length || result.deleted < targets.length ? 1 : 0;
        if (emit.machine) emit.ok({ ...result, skipped }, exitCode);
        else {
          output.write(`${green('Deleted')} ${bold(String(result.deleted))} run(s)\n`);
          for (const row of result.skipped ?? [])
            output.write(`  kept ${row.runId}: ${row.reason}\n`);
          for (const row of result.linkErrors ?? [])
            output.write(
              `  deleted ${row.runId}, but its backlog item or work graph may be out of date: ${row.reason}\n`,
            );
          output.write(`${bundleLine(result.bundles)}\n`);
          process.exitCode = exitCode;
        }
      } catch (err) {
        emit.fail(err);
      }
    });
}
