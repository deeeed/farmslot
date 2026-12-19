// graph-clone.ts - `farmslot graph clone`: copy an archived or settled plan into a new draft.

import type { Command } from 'commander';

import type { WorkGraphCloneResult } from '@farmslot/protocol';

import { cyan, green, yellow } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import { withProgress } from '../progress.js';

import { registerGraphDismissCommands } from './graph-dismiss.js';

function registerGraphCloneCommand(graph: Command): void {
  graph
    .command('clone <graphId>')
    .description(
      'Copy an archived, done or failed plan into a new draft with its own backlog items',
    )
    .option(
      '--title <title>',
      'Title of the new draft (defaults to the source title plus "(copy)")',
    )
    .action(async (graphId: string, opts: { title?: string }, cmd: Command) => {
      const ctx = resolveContext(cmd);
      const emit = createEmitter(ctx.output, cmd);
      try {
        const result = await withProgress(
          `Cloning ${graphId}`,
          () =>
            ctx.client.call<WorkGraphCloneResult>('workGraph.clone', {
              graphId,
              ...(opts.title ? { title: opts.title } : {}),
            }),
          !emit.machine,
        );
        if (emit.machine) {
          emit.ok(result);
          return;
        }
        const { graph: draft, nodes } = result.graph;
        ctx.output.write(
          `${green('Created draft')} ${cyan(draft.id)} "${draft.title}" with ${nodes.length} node(s)\n`,
        );
        for (const notice of result.notices)
          ctx.output.write(`  ${yellow(notice.kind)} ${notice.title}: ${notice.detail}\n`);
      } catch (err) {
        emit.fail(err);
      }
    });
}

/** Whole-plan verbs: clone, archive and delete. */
export function registerGraphLifecycleCommands(graph: Command): void {
  registerGraphCloneCommand(graph);
  registerGraphDismissCommands(graph);
}
