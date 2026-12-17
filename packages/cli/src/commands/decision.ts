// decision.ts — global pending-decision operator surface (gateway decision.*).

import type { Command } from 'commander';

import {
  buildRunDecisionActionRequest,
  type DecisionListResult,
  type DecisionResolveParams,
  Methods,
  type PendingDecision,
  type Run,
  type RunDecisionActionRequest,
} from '@farmslot/protocol';

import { bold, cyan, dim, green, yellow } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import type { GatewayClient } from '../gateway-client.js';
import { withProgress } from '../progress.js';

function renderDecisions(decisions: PendingDecision[]): string {
  if (decisions.length === 0) return dim('no pending decisions') + '\n';
  const lines: string[] = [];
  for (const decision of decisions) {
    lines.push(`${cyan(decision.id)}  ${yellow(decision.type)}  ${bold(decision.title)}`);
    if (decision.slotId) lines.push(`  slot ${decision.slotId}`);
    if (decision.description) lines.push(`  ${dim(decision.description.slice(0, 120))}`);
    for (const action of decision.actions ?? []) {
      lines.push(`  - ${green(action.id)}  ${action.label}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The resolve call for a pending decision. A run's decision goes through the shared run action
 * request, built from the run as it is now, so a ready gate is bound to the package it holds
 * (the same path Command Center and Companion use). Any other decision resolves by id.
 */
export async function decisionResolveRequest(
  client: Pick<GatewayClient, 'call'>,
  decisionId: string,
  actionId: string,
): Promise<
  | RunDecisionActionRequest
  | { method: typeof Methods.DECISION_RESOLVE; params: DecisionResolveParams }
> {
  const { decisions } = await client.call<DecisionListResult>(Methods.DECISION_LIST, {});
  const runId = decisions.find((decision) => decision.id === decisionId)?.runMeta?.runId;
  if (!runId) return { method: Methods.DECISION_RESOLVE, params: { decisionId, actionId } };
  const { run } = await client.call<{ run: Run }>(Methods.RUN_GET, { runId });
  const decision = run.decisions?.find((entry) => entry.id === decisionId);
  if (!decision)
    throw new Error(
      `Decision ${decisionId} is no longer on run ${runId}; run \`farmslot decision list\` again.`,
    );
  return buildRunDecisionActionRequest({ runId, decision, actionId });
}

export function registerDecisionCommand(program: Command): void {
  const decision = program.command('decision').description('Pending human decisions (gateway RPC)');

  decision
    .command('list')
    .description('List pending decisions across the fleet')
    .action(async (_opts: unknown, cmd: Command) => {
      const ctx = resolveContext(cmd);
      const emit = createEmitter(ctx.output, cmd);
      try {
        const result = await withProgress(
          'Loading decisions',
          () => ctx.client.call<DecisionListResult>('decision.list', {}),
          !emit.machine,
        );
        if (emit.machine) emit.ok(result);
        else ctx.output.write(renderDecisions(result.decisions));
      } catch (err) {
        emit.fail(err);
      }
    });

  decision
    .command('resolve <decisionId> <actionId>')
    .description('Resolve a pending decision with an action id')
    .action(async (decisionId: string, actionId: string, _opts: unknown, cmd: Command) => {
      const ctx = resolveContext(cmd);
      const emit = createEmitter(ctx.output, cmd);
      try {
        const result = await withProgress(
          `Resolving ${decisionId}`,
          async () => {
            const request = await decisionResolveRequest(ctx.client, decisionId, actionId);
            return ctx.client.call(request.method, request.params);
          },
          !emit.machine,
        );
        if (emit.machine) emit.ok(result);
        else ctx.output.write(`${green('Resolved')} ${cyan(decisionId)} with ${actionId}\n`);
      } catch (err) {
        emit.fail(err);
      }
    });
}
