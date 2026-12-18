// graph-dismiss.ts - `farmslot graph archive|delete`: retire a plan without touching its Runs.

import type { Command } from 'commander';

import type { WorkGraphArchiveResult, WorkGraphDeleteResult } from '@farmslot/protocol';

import { cyan, dim, yellow } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import { withProgress } from '../progress.js';

export const GRAPH_DISMISS_VERBS = ['archive', 'delete'] as const;

export const GRAPH_DISMISS_VERB_METHODS = {
  archive: 'workGraph.archive',
  delete: 'workGraph.delete',
} as const satisfies Record<(typeof GRAPH_DISMISS_VERBS)[number], string>;

const DESCRIPTIONS = {
  archive:
    'Archive a plan: hide it from default lists, stop scheduling it and cancel its queued rows (runs are kept)',
  delete:
    'Delete a plan record and cancel its queued rows; backlog items are detached and runs are kept',
} as const;

const FORCE_HELP = 'Proceed even while runs of this plan are still executing';

export function registerGraphDismissCommands(graph: Command): void {
  for (const verb of GRAPH_DISMISS_VERBS) {
    graph
      .command(`${verb} <graphId>`)
      .description(DESCRIPTIONS[verb])
      .option('--force', FORCE_HELP)
      .action(async (graphId: string, opts: { force?: boolean }, cmd: Command) => {
        const ctx = resolveContext(cmd);
        const emit = createEmitter(ctx.output, cmd);
        try {
          const result = await withProgress(
            `${verb === 'archive' ? 'Archiving' : 'Deleting'} ${graphId}`,
            () =>
              ctx.client.call<WorkGraphArchiveResult | WorkGraphDeleteResult>(
                GRAPH_DISMISS_VERB_METHODS[verb],
                { graphId, ...(opts.force ? { force: true } : {}) },
              ),
            !emit.machine,
          );
          if (emit.machine) emit.ok(result);
          else
            ctx.output.write(
              `${yellow(result.status === 'archived' ? 'Archived' : 'Deleted')} ${cyan(graphId)} ${dim(
                `(${result.cancelledQueueItems} queued row(s) cancelled)`,
              )}\n`,
            );
        } catch (err) {
          emit.fail(err);
        }
      });
  }
}
