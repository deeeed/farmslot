import type { Command } from 'commander';

import { Methods, type ProviderAccountsSnapshotResult } from '@farmslot/protocol';

import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import { formatQuotaReport, quotaReport } from '../formatters/quota.js';
import { withProgress } from '../progress.js';

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** Weekly and 5h subscription windows for every provider seat on every farm host. */
export function registerQuotaCommand(program: Command): void {
  program
    .command('quota')
    .description('Show subscription quota windows (5h, weekly) for every host and provider seat')
    .option('--machine <id>', 'Limit to a machine (repeatable)', collect, [])
    .option('--refresh', 'Wait for a live probe instead of the last snapshot (~20s per host)')
    .action(async (opts: { machine: string[]; refresh?: boolean }, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const snapshot = await withProgress(
          'Reading subscription quota',
          () =>
            client.call<ProviderAccountsSnapshotResult>(Methods.PROVIDER_ACCOUNTS_SNAPSHOT, {
              ...(opts.machine.length ? { machines: opts.machine } : {}),
              ...(opts.refresh ? { forceRefresh: true } : {}),
            }),
          !emit.machine,
        );
        const report = quotaReport(snapshot, Date.now());
        if (emit.machine) emit.ok(report);
        else output.write(formatQuotaReport(report));
      } catch (err) {
        emit.fail(err);
      }
    });
}
