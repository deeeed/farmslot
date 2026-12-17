// decision.ts — global pending-decision operator surface (gateway decision.*).

import type { Command } from 'commander';

import {
  buildRunResolveDecisionParams,
  type DecisionListResult,
  type DecisionResolveParams,
  Methods,
  type PendingDecision,
  type Run,
  type RunDecision,
  type RunResolveDecisionParams,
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
    const listed = decision.payload?.kind === 'ready' ? decision.payload.prPackage : undefined;
    if (listed) lines.push(`  package ${listed.packageHash} (head ${listed.headSha})`);
    for (const action of decision.actions ?? []) {
      lines.push(`  - ${green(action.id)}  ${action.label}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The resolve call for a pending decision. A ready gate goes through `run.resolveDecision`, bound
 * to the package the operator reviewed: `packageHash` must name the gate's current package, so a
 * command written before a package refresh cannot approve the replacement. Every other decision
 * resolves by id through `decision.resolve`, as before.
 */
export async function decisionResolveRequest(
  client: Pick<GatewayClient, 'call'>,
  decisionId: string,
  actionId: string,
  packageHash?: string,
): Promise<
  | { method: typeof Methods.RUN_RESOLVE_DECISION; params: RunResolveDecisionParams }
  | { method: typeof Methods.DECISION_RESOLVE; params: DecisionResolveParams }
> {
  const byId = { method: Methods.DECISION_RESOLVE, params: { decisionId, actionId } } as const;
  const { decisions } = await client.call<DecisionListResult>(Methods.DECISION_LIST, {});
  const runId = decisions.find((decision) => decision.id === decisionId)?.runMeta?.runId;
  if (!runId) return byId;
  const { run } = await client.call<{ run: Run }>(Methods.RUN_GET, { runId });
  const decision = run.decisions?.find((entry) => entry.id === decisionId);
  if (!decision)
    throw new Error(
      `Decision ${decisionId} is no longer on run ${runId}; run \`farmslot decision list\` again.`,
    );
  return readyGateResolveRequest(runId, decision, actionId, packageHash) ?? byId;
}

/**
 * The `run.resolveDecision` call for a ready gate, refused unless `packageHash` names the package
 * the gate holds now. Undefined for any other decision.
 */
export function readyGateResolveRequest(
  runId: string,
  decision: RunDecision,
  actionId: string,
  packageHash: string | undefined,
): { method: typeof Methods.RUN_RESOLVE_DECISION; params: RunResolveDecisionParams } | undefined {
  const prPackage = decision.payload?.kind === 'ready' ? decision.payload.prPackage : undefined;
  if (!prPackage) return undefined;
  if (packageHash !== prPackage.packageHash)
    throw new Error(
      `${packageHash ? 'The package changed since you reviewed it' : 'Ready gate approval needs the package you reviewed'}: ` +
        `current package ${prPackage.id} (hash ${prPackage.packageHash}, head ${prPackage.headSha}). ` +
        `Review it, then re-run with --package-hash ${prPackage.packageHash}.`,
    );
  return {
    method: Methods.RUN_RESOLVE_DECISION,
    params: buildRunResolveDecisionParams({ runId, decision, actionId }),
  };
}

/** Whether the decision is settled, or waits on a queued restore of its parked run. */
function resolveOutcome(
  method: string,
  result: unknown,
): { resolved: boolean; restoreQueued?: true } {
  if (method !== Methods.RUN_RESOLVE_DECISION) return { resolved: true };
  const queued =
    typeof result === 'object' && result !== null && Reflect.get(result, 'restoreQueued') === true;
  return queued ? { resolved: false, restoreQueued: true } : { resolved: true };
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
    .option(
      '--package-hash <hash>',
      'Ready gate: the package hash you reviewed (refused if the package changed since)',
    )
    .action(
      async (
        decisionId: string,
        actionId: string,
        opts: { packageHash?: string },
        cmd: Command,
      ) => {
        const ctx = resolveContext(cmd);
        const emit = createEmitter(ctx.output, cmd);
        try {
          const outcome = await withProgress(
            `Resolving ${decisionId}`,
            async () => {
              const request = await decisionResolveRequest(
                ctx.client,
                decisionId,
                actionId,
                opts.packageHash?.trim() || undefined,
              );
              const result = await ctx.client.call(request.method, request.params);
              return resolveOutcome(request.method, result);
            },
            !emit.machine,
          );
          if (emit.machine) emit.ok(outcome);
          else if (outcome.restoreQueued)
            ctx.output.write(
              `${yellow('Queued')} ${cyan(decisionId)} with ${actionId}: it resolves once the parked run is restored\n`,
            );
          else ctx.output.write(`${green('Resolved')} ${cyan(decisionId)} with ${actionId}\n`);
        } catch (err) {
          emit.fail(err);
        }
      },
    );
}
