import type { Command } from 'commander';

import {
  Methods,
  type PRListResult,
  type PRMonitor,
  type PRStatusResult,
  type PRWatchListResult,
  type PRWatchPruneWorkspaceResult,
  type PRWatchResult,
} from '@farmslot/protocol';

import { resolveContext } from '../context.js';
import { createEmitter, isMachineMode } from '../envelope.js';
import {
  formatPRList,
  formatPRStatus,
  formatPRWatchList,
  formatPRWatchMonitor,
  formatPRWatchPrune,
} from '../formatters/pr.js';
import type { GatewayClient } from '../gateway-client.js';
import { withProgress } from '../progress.js';

export function registerPRCommand(program: Command): void {
  const pr = program.command('pr').description('PR status and monitoring');

  pr.command('status')
    .description('Show PR status')
    .argument('<num>', 'PR number')
    .action(async (num: string, _: any, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      try {
        const result = await withProgress(
          `Fetching PR #${num}`,
          () => client.call<PRStatusResult>('pr.status', { pr: Number(num) }),
          !isMachineMode(output),
        );
        if (output.json) {
          output.writeJson(result);
        } else {
          output.write(formatPRStatus(result.pr));
        }
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  pr.command('list')
    .description('List active PRs')
    .option('--project <name>', 'Filter by project')
    .option('--cached', "Accept the gateway's warm copy instead of waiting for a fresh GitHub read")
    .action(async (opts: any, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      try {
        // A one-shot command exits before any background refresh lands, so
        // it asks for fresh data unless the caller opts into the warm copy.
        const result = await withProgress(
          'Fetching PRs',
          () =>
            client.call<PRListResult>('pr.list', {
              project: opts.project,
              force: !opts.cached,
            }),
          !isMachineMode(output),
        );
        if (output.json) {
          output.writeJson(result);
        } else {
          if (opts.cached && result.fetchedAt)
            output.write(
              `Fetched ${result.fetchedAt}${result.refreshing ? ' (gateway refreshing)' : ''}`,
            );
          output.write(formatPRList(result.prs));
        }
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  registerPRWatchCommand(pr);
}

type PRWatchLifecycleVerb = 'pause' | 'resume' | 'stop';
export const PR_WATCH_LIFECYCLE_TARGETS: Record<PRWatchLifecycleVerb, PRMonitor['lifecycle']> = {
  pause: 'paused',
  resume: 'active',
  stop: 'stopped',
};

const PR_REF = /^(?:([a-z0-9][a-z0-9.-]*)\/)?([\w.-]+\/[\w.-]+)#(\d+)$/i;

/** Resolves `<monitor id>`, `owner/repo#num` or `host/owner/repo#num` to one monitor. */
export async function resolvePRWatchMonitor(
  client: GatewayClient,
  ref: string,
): Promise<PRMonitor> {
  const match = PR_REF.exec(ref.trim());
  if (!match) {
    const { monitor } = await client.call<PRWatchResult>(Methods.PR_WATCH_GET, { id: ref });
    return monitor;
  }
  const [, host, repo = '', num] = match;
  const { monitors } = await client.call<PRWatchListResult>(Methods.PR_WATCH_LIST, {});
  const hits = monitors.filter(
    (m) =>
      m.config.pr.repo.toLowerCase() === repo.toLowerCase() &&
      m.config.pr.number === Number(num) &&
      (!host || m.config.pr.host.toLowerCase() === host.toLowerCase()),
  );
  const [only] = hits;
  if (only && hits.length === 1) return only;
  if (!only) throw Object.assign(new Error(`No PR monitor for ${ref}`), { code: 'NOT_FOUND' });
  throw new Error(
    `${ref} matches ${hits.length} monitors (${hits.map((m) => m.id).join(', ')}); pass a monitor id`,
  );
}

function registerPRWatchCommand(pr: Command): void {
  const watch = pr
    .command('watch')
    .description('Persistent PR monitors (prWatch.*) and their repair worktrees');

  watch
    .command('list')
    .description('List PR monitors')
    .option('--active', 'Only monitors whose lifecycle is active')
    .action(async (opts: { active?: boolean }, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const result = await client.call<PRWatchListResult>(Methods.PR_WATCH_LIST, {});
        const monitors = opts.active
          ? result.monitors.filter((m) => m.lifecycle === 'active')
          : result.monitors;
        if (emit.machine) emit.ok({ ...result, monitors });
        else output.write(formatPRWatchList(monitors, result.schedulerError));
      } catch (err) {
        emit.fail(err);
      }
    });

  watch
    .command('status')
    .description('Show one PR monitor')
    .argument('<ref>', 'Monitor id or owner/repo#num')
    .action(async (ref: string, _: unknown, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const monitor = await resolvePRWatchMonitor(client, ref);
        if (emit.machine) emit.ok({ monitor });
        else output.write(formatPRWatchMonitor(monitor));
      } catch (err) {
        emit.fail(err);
      }
    });

  for (const verb of Object.keys(PR_WATCH_LIFECYCLE_TARGETS) as PRWatchLifecycleVerb[]) {
    const lifecycle = PR_WATCH_LIFECYCLE_TARGETS[verb];
    watch
      .command(verb)
      .description(`Set a PR monitor lifecycle to ${lifecycle}`)
      .argument('<ref>', 'Monitor id or owner/repo#num')
      .action(async (ref: string, _: unknown, cmd: Command) => {
        const { client, output } = resolveContext(cmd);
        const emit = createEmitter(output, cmd);
        try {
          const current = await resolvePRWatchMonitor(client, ref);
          const { monitor } = await client.call<PRWatchResult>(Methods.PR_WATCH_LIFECYCLE, {
            id: current.id,
            revision: current.revision,
            lifecycle,
          });
          if (emit.machine) emit.ok({ monitor });
          else output.write(formatPRWatchMonitor(monitor));
        } catch (err) {
          emit.fail(err);
        }
      });
  }

  watch
    .command('prune')
    .description('Prune the idle off-slot repair worktree of a PR monitor')
    .argument('<ref>', 'Monitor id or owner/repo#num')
    .action(async (ref: string, _: unknown, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const current = await resolvePRWatchMonitor(client, ref);
        const ws = current.repairWorkspace;
        const result = await client.call<PRWatchPruneWorkspaceResult>(
          Methods.PR_WATCH_PRUNE_WORKSPACE,
          {
            id: current.id,
            revision: current.revision,
            ...(ws ? { machine: ws.machine, workspaceId: ws.workspaceId } : {}),
          },
        );
        if (emit.machine) emit.ok(result);
        else output.write(formatPRWatchPrune(result));
      } catch (err) {
        emit.fail(err);
      }
    });
}
