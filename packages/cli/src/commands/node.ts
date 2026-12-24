import type { Command } from 'commander';

import {
  describeBuild,
  nodeDeployCommand,
  type NodeDeployParams,
  type NodeDeployResult,
  type NodeFreshness,
  type NodeInfo,
  nodesListGateway,
  type NodesListResult,
} from '@farmslot/protocol';

import { bold, dim, green, red, yellow } from '../colors.js';
import { resolveContext } from '../context.js';
import { isMachineMode } from '../envelope.js';
import { withProgress } from '../progress.js';

import {
  DEFAULT_DRAIN_TIMEOUT_SEC,
  describeBlockers,
  nodeDrainCall,
  parseDrainTimeout,
  waitForDrain,
} from './drain.js';
import { registerNodeMembershipCommands } from './node-membership.js';

const FRESHNESS_LABEL: Record<NodeFreshness, string> = {
  current: '✓ CURRENT',
  behind: '⚠ BEHIND',
  ahead: '⚠ AHEAD',
  unknown: '? UNKNOWN',
  incompatible: '✗ INCOMPATIBLE',
};

/** The node's state against the gateway: its build freshness, or bare compatibility from an older gateway. */
function nodeStatusLabel(node: NodeInfo): string {
  const label = node.freshness
    ? FRESHNESS_LABEL[node.freshness]
    : node.versionMatch == null
      ? 'UNVERIFIED'
      : node.versionMatch
        ? '✓ COMPATIBLE'
        : '✗ INCOMPATIBLE';
  return node.nativeHostSkew ? `${label} · HOST REFRESH` : label;
}

function colorNodeStatus(label: string, padded: string): string {
  if (label.startsWith('✗')) return red(padded);
  if (label.startsWith('✓') && !label.includes('HOST')) return green(padded);
  return yellow(padded);
}

export function formatNodeStatus(result: NodesListResult, now = Date.now()): string {
  const lines: string[] = [];
  const gateway = nodesListGateway(result);
  lines.push(`${dim('Gateway protocol:')} ${result.gatewayProtocolVersion}`);
  const gatewayBuild = describeBuild(gateway, now);
  if (gatewayBuild) lines.push(`${dim('Gateway build:')} ${gatewayBuild}`);
  lines.push('');

  if (result.nodes.length === 0) {
    lines.push(dim('No nodes connected.'));
    return lines.join('\n');
  }

  // Header
  const cols = ['MACHINE', 'PID', 'VERSION', 'BUILD', 'STATUS', 'CONNECTED', 'UPTIME'];
  const rows = result.nodes.map((a) => [
    a.machine,
    String(a.pid),
    a.protocolVersion ?? 'unknown',
    describeBuild(a, now) ?? '-',
    nodeStatusLabel(a),
    formatAge(a.connectedAt, now),
    a.uptime != null ? formatUptime(a.uptime) : '-',
  ]);

  // Calculate column widths
  const widths = cols.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const header = cols.map((h, i) => h.padEnd(widths[i])).join('  ');
  lines.push(bold(header));
  lines.push(dim(widths.map((w) => '─'.repeat(w)).join('  ')));

  for (const row of rows) {
    const colored = row.map((c, i) => {
      const padded = c.padEnd(widths[i]);
      if (i === 4) return colorNodeStatus(c, padded);
      if (i === 3 || i === 5) return dim(padded);
      return padded;
    });
    lines.push(colored.join('  '));
  }

  const attention = result.nodes.filter(
    (a) => a.freshness === 'behind' || a.freshness === 'incompatible',
  );
  if (attention.length) lines.push('');
  for (const a of attention) {
    const line = `${a.machine}: ${a.freshnessReason ?? a.freshness}`;
    lines.push(a.freshness === 'incompatible' ? red(`✗ ${line}`) : yellow(`⚠ ${line}`));
    lines.push(`  Update: ${nodeDeployCommand(a.machine)}`);
  }

  return lines.join('\n');
}

function formatAge(iso: string, now = Date.now()): string {
  const ms = now - new Date(iso).getTime();
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s ago`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  return `${Math.floor(ms / 3_600_000)}h ago`;
}

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

export function registerNodeCommand(program: Command): void {
  const node = program.command('node').description('Node management');
  registerNodeMembershipCommands(node);

  node
    .command('status')
    .description('Show connected nodes with version info')
    .action(async (_: any, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      try {
        const result = await withProgress(
          'Loading nodes',
          () => client.call<NodesListResult>('nodes.list'),
          !isMachineMode(output),
        );
        if (output.json) {
          output.writeJson(result);
        } else {
          output.write(`${formatNodeStatus(result)}\n`);
        }
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  node
    .command('drain <machine>')
    .description(
      'Hold new runs and executions on a node and wait until none is in flight. Running tmux workers, monitoring and Chat hosts stay alive; restarting the node clears the drain.',
    )
    .option(
      '--drain-timeout <sec>',
      `fail and cancel the drain after this many seconds (default ${DEFAULT_DRAIN_TIMEOUT_SEC})`,
    )
    .option('--cancel', 'cancel an active drain and reopen admissions')
    .option(
      '--hold-id <id>',
      'name the hold this drain opens; with --cancel, cancel only that hold and leave any other',
    )
    .option('--reason <text>', 'recorded on the drain')
    .action(
      async (
        machine: string,
        opts: { drainTimeout?: string; cancel?: boolean; holdId?: string; reason?: string },
        cmd: Command,
      ) => {
        const { client, output } = resolveContext(cmd);
        const call = nodeDrainCall(client, machine);
        try {
          const status = opts.cancel
            ? await call('cancel', opts.holdId ? { holdId: opts.holdId } : undefined)
            : await waitForDrain(
                call,
                `node ${machine}`,
                parseDrainTimeout(opts.drainTimeout),
                opts.reason,
                opts.holdId,
              );
          if (output.json) output.writeJson(status);
          else
            output.write(
              opts.cancel
                ? `${status.cancelPending ? yellow('cancel pending') : green('undrained')} node ${machine}${describeBlockers(status)}\n`
                : `${green('drained')} node ${machine} until ${status.expiresAt}\n`,
            );
        } catch (err) {
          output.error(err instanceof Error ? err.message : String(err));
          process.exit(1);
        }
      },
    );

  node
    .command('deploy <machine>')
    .description('Deploy/update node on a machine (rsync + restart service)')
    .option('--instance <instance>', "target instance: 'dev' or 'prod' (default prod)")
    .option(
      '--node-token-file <path>',
      'absolute path on the gateway host to an owner-only (chmod 600) node token file',
    )
    .action(async (machine: string, opts: Omit<NodeDeployParams, 'machine'>, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const params: NodeDeployParams = {
        machine,
        ...(opts.instance !== undefined ? { instance: opts.instance } : {}),
        ...(opts.nodeTokenFile !== undefined ? { nodeTokenFile: opts.nodeTokenFile } : {}),
      };
      try {
        const result = await withProgress(
          `Deploying node to ${machine}`,
          () => client.call<NodeDeployResult>('nodes.deploy', params),
          !isMachineMode(output),
        );
        if (output.json) {
          output.writeJson(result);
        } else {
          output.write(result.output);
          if (result.success) {
            output.write(`\n${green('✓')} Node deployed to ${machine}\n`);
          } else {
            output.error(`Node deploy to ${machine} failed`);
            process.exit(1);
          }
        }
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });
}
