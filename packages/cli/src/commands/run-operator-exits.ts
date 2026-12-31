import type { Command } from 'commander';

import {
  DEV_INTERACTIVE_COMPLETION_ACTIONS,
  type DevInteractiveCompletionAction,
  failedRunCancelEffects,
  type RunForceCompleteResult,
  type RunInteractiveDevResolveResult,
} from '@farmslot/protocol';

import { cyan, green } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import { withProgress } from '../progress.js';

import { registerRunDeleteCommand } from './run-delete.js';
import { registerRunInteractiveCommands } from './run-interactive.js';

export function parseOptionalPrNumber(raw: string | undefined): number | undefined {
  if (raw == null || raw.trim() === '') return undefined;
  const prNumber = Number(raw);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error('--pr must be a positive integer');
  }
  return prNumber;
}

export function parseInteractiveCompletionAction(raw: string): DevInteractiveCompletionAction {
  const action = DEV_INTERACTIVE_COMPLETION_ACTIONS.find((value) => value === raw);
  if (!action)
    throw new Error(
      `Unknown action '${raw}'; use one of ${DEV_INTERACTIVE_COMPLETION_ACTIONS.join(', ')}`,
    );
  return action;
}

/** Operator exits from a run the pipeline will not finish by itself, and deleting ended runs. */
export function registerRunOperatorExitCommands(run: Command): void {
  registerRunInteractiveCommands(run);
  registerRunDeleteCommand(run);
  run
    .command('force-complete <runId>')
    .description('Force-complete a run (operator escape hatch)')
    .option('--pr <n>', 'PR number to attach when force-completing a failed run')
    .action(async (runId: string, opts: { pr?: string }, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const prNumber = parseOptionalPrNumber(opts.pr);
        const result = await withProgress(
          `Force-completing ${runId.slice(0, 8)}`,
          () =>
            client.call<RunForceCompleteResult>('run.forceComplete', {
              runId,
              ...(prNumber != null ? { prNumber } : {}),
            }),
          !emit.machine,
        );
        if (emit.machine) emit.ok(result);
        else {
          const prLabel = result.run.prNumber != null ? ` (#${result.run.prNumber})` : '';
          output.write(`${green('Force-completed')} ${cyan(runId.slice(0, 8))}${prLabel}\n`);
          for (const effect of failedRunCancelEffects(result.effects)) {
            output.write(`  warning: ${effect.name} failed — ${effect.detail ?? 'no detail'}\n`);
          }
        }
      } catch (err) {
        emit.fail(err);
      }
    });

  run
    .command('resolve-interactive <runId> <action>')
    .description(
      `Finish an interactive dev run held for its operator (${DEV_INTERACTIVE_COMPLETION_ACTIONS.join(', ')})`,
    )
    .option('--pr <ref>', 'PR to link (link-pr-and-ci-watch, link-pr-and-pr-complete)')
    .option('--reason <text>', 'Reason recorded with the action')
    .action(
      async (
        runId: string,
        rawAction: string,
        opts: { pr?: string; reason?: string },
        cmd: Command,
      ) => {
        const { client, output } = resolveContext(cmd);
        const emit = createEmitter(output, cmd);
        try {
          const action = parseInteractiveCompletionAction(rawAction);
          const result = await withProgress(
            `Resolving ${runId.slice(0, 8)} with ${action}`,
            () =>
              client.call<RunInteractiveDevResolveResult>('run.interactiveDev.resolve', {
                runId,
                action,
                ...(opts.pr ? { prRef: opts.pr } : {}),
                ...(opts.reason ? { reason: opts.reason } : {}),
              }),
            !emit.machine,
          );
          if (!result.ok) throw new Error(result.reason);
          if (emit.machine) emit.ok(result);
          else output.write(`${green('Resolved')} ${cyan(runId.slice(0, 8))} with ${action}\n`);
        } catch (err) {
          emit.fail(err);
        }
      },
    );
}
