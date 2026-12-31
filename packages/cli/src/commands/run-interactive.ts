// ADR-088: start, review and close a lead-driven run.
import type { Command } from 'commander';

import {
  interactiveRunDefaults,
  Methods,
  type NativeSessionListResult,
  type RunCloseParams,
  type RunCloseRecord,
  type RunCloseResult,
  type RunLeadReviewResult,
  type RunLeadSession,
  type RunReviewParams,
} from '@farmslot/protocol';

import { bold, cyan, green, yellow } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import type { GatewayClient } from '../gateway-client.js';
import { nativeSessionClaimFromEnv } from '../native-session-attribution.js';
import { withProgress } from '../progress.js';

import { resolveChatTarget } from './chat-model.js';

export interface InteractiveCreateOptions {
  interactive?: boolean;
  base?: string;
  /** A session, or false for `--no-parent`. */
  parent?: string | boolean;
  flowType?: string;
}

export function addInteractiveCreateOptions(command: Command): Command {
  return command
    .option('--interactive', 'Dev run whose worker you lead: chat, review and close it by run ID')
    .option('--base <ref>', 'Branch, tag or commit to start from (default: the default branch)')
    .option('--parent <session>', 'Session that hears about each turn (default: this session)')
    .option('--no-parent', 'Send turn messages to nobody');
}

/** `--interactive` stands for the dev flow, so the caller does not have to name it. */
export function withInteractiveFlow<T extends InteractiveCreateOptions>(opts: T): T {
  return opts.interactive && !opts.flowType ? { ...opts, flowType: 'dev' } : opts;
}

async function resolveLead(
  client: Pick<GatewayClient, 'call'>,
  parent: string | boolean | undefined,
): Promise<RunLeadSession | undefined> {
  if (parent === false) return undefined;
  if (typeof parent !== 'string') {
    const claim = nativeSessionClaimFromEnv();
    return (
      claim && { sessionId: claim.sessionId, executionNodeId: claim.executionNodeId ?? 'local' }
    );
  }
  const inventory = await client.call<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {});
  const session = resolveChatTarget(inventory.sessions, parent, {
    unavailableExecutionNodes: inventory.unavailableExecutionNodes,
  });
  return { sessionId: session.id, executionNodeId: session.executionNodeId };
}

/** Adds the lead-driven fields; a conflicting flag fails here, before anything is created. */
export async function withInteractiveParams(
  client: Pick<GatewayClient, 'call'>,
  opts: InteractiveCreateOptions,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const based = opts.base?.trim() ? { ...params, startRef: opts.base.trim() } : params;
  if (!opts.interactive) {
    if (opts.parent !== undefined && opts.parent !== true)
      throw new Error('--parent and --no-parent apply to --interactive');
    return based;
  }
  const defaults = interactiveRunDefaults(based);
  const parentSession = await resolveLead(client, opts.parent);
  return {
    ...based,
    ...defaults,
    interactive: true,
    ...(parentSession ? { parentSession } : {}),
  };
}

export function buildReviewParams(
  runId: string,
  opts: { runner?: string; model?: string; effort?: string },
): RunReviewParams {
  if (!opts.runner && (opts.model || opts.effort))
    throw new Error('--model and --effort need --runner');
  return {
    runId,
    ...(opts.runner
      ? {
          reviewer: {
            runner: opts.runner,
            ...(opts.model ? { model: opts.model } : {}),
            ...(opts.effort ? { effort: opts.effort } : {}),
          },
        }
      : {}),
  };
}

export function buildCloseParams(
  runId: string,
  opts: { pr?: string; keep?: boolean; discard?: boolean },
): RunCloseParams {
  if (opts.keep && opts.discard) throw new Error('Use either --keep or --discard, not both');
  return {
    runId,
    ...(opts.pr ? { prRef: opts.pr } : {}),
    ...(opts.keep ? { unsavedWork: 'keep' as const } : {}),
    ...(opts.discard ? { unsavedWork: 'discard' as const } : {}),
  };
}

/** A refused close is a failure for scripts, with the files and commits it names. */
function closeRefusal(result: Extract<RunCloseResult, { ok: false }>): Error {
  const listed = [
    ...(result.unsaved?.files ?? []).map((file) => `  ${file}`),
    ...(result.unsaved?.commits ?? []).map(({ sha, subject }) => `  ${sha.slice(0, 8)} ${subject}`),
  ];
  return Object.assign(new Error([result.reason, ...listed].join('\n')), {
    code: 'RUN_CLOSE_REFUSED',
    ...(result.unsaved
      ? {
          userAction: 'Close again with --keep or --discard, or ask the worker to commit and push.',
          details: { unsaved: result.unsaved },
        }
      : {}),
  });
}

function discardedFilesLine({ count, paths }: NonNullable<RunCloseRecord['discardedFiles']>) {
  const more = count > paths.length ? ` and ${count - paths.length} more` : '';
  return `Discarded ${count} uncommitted file${count === 1 ? '' : 's'}: ${paths.join(', ')}${more}`;
}

function closeLines({ close, run }: Extract<RunCloseResult, { ok: true }>): string[] {
  return [
    `${green('Closed')} ${cyan(run.id.slice(0, 8))}${close.prRef ? ` with PR ${close.prRef}` : ''}`,
    ...(close.branch
      ? [
          close.branchKept
            ? `Branch ${bold(close.branch)} kept at ${close.headSha?.slice(0, 8)}`
            : `Local branch ${close.branch} deleted; it was at ${close.headSha}`,
        ]
      : []),
    ...(close.discardedSha ? [yellow(`Discarded unpushed work at ${close.discardedSha}`)] : []),
    ...(close.discardedFiles ? [yellow(discardedFilesLine(close.discardedFiles))] : []),
    ...(close.patchPath ? [`Uncommitted files saved in ${close.patchPath}`] : []),
    ...(close.stagedPatchPath ? [`Staged versions saved in ${close.stagedPatchPath}`] : []),
  ];
}

export function registerRunInteractiveCommands(run: Command): void {
  run
    .command('review <runId>')
    .description('Have a second model review a lead-driven run; the run stays open')
    .option(
      '--runner <name>',
      'Reviewer (default: the project reviewer, else another model family)',
    )
    .option('--model <name>', 'Reviewer model; needs --runner')
    .option('--effort <effort>', 'Reviewer effort; needs --runner')
    .action(
      async (
        runId: string,
        opts: { runner?: string; model?: string; effort?: string },
        cmd: Command,
      ) => {
        const { client, output } = resolveContext(cmd);
        const emit = createEmitter(output, cmd);
        try {
          const result = await withProgress(
            `Starting review of ${runId.slice(0, 8)}`,
            () =>
              client.call<RunLeadReviewResult>(Methods.RUN_REVIEW, {
                ...buildReviewParams(runId, opts),
              }),
            !emit.machine,
          );
          if (emit.machine) return emit.ok(result);
          const { review } = result;
          output.write(
            `${green('Review started')} by ${bold([review.runner, review.model].filter(Boolean).join(' '))} on ${review.baseSha.slice(0, 8)}..${review.headSha.slice(0, 8)}. Findings go to the lead session and the run.\n`,
          );
        } catch (err) {
          emit.fail(err);
        }
      },
    );

  run
    .command('close <runId>')
    .description('End a lead-driven run: stop its worker, save its evidence, free its slot')
    .option('--pr <ref>', 'Attach this PR and continue to CI watch')
    .option('--keep', 'Keep the branch, and save uncommitted files as a patch')
    .option('--discard', 'Drop uncommitted files and unpushed commits; the run records the commit')
    .action(
      async (
        runId: string,
        opts: { pr?: string; keep?: boolean; discard?: boolean },
        cmd: Command,
      ) => {
        const { client, output } = resolveContext(cmd);
        const emit = createEmitter(output, cmd);
        try {
          const params = buildCloseParams(runId, opts);
          const result = await withProgress(
            `Closing ${runId.slice(0, 8)}`,
            () => client.call<RunCloseResult>(Methods.RUN_CLOSE, { ...params }),
            !emit.machine,
          );
          if (!result.ok) throw closeRefusal(result);
          if (emit.machine) return emit.ok(result);
          output.write(`${closeLines(result).join('\n')}\n`);
        } catch (err) {
          emit.fail(err);
        }
      },
    );
}
