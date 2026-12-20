import type { Command } from 'commander';

import {
  type ConfigPoolsResult,
  type ConfigProjectsResult,
  isSessionTransport,
  Methods,
  type SessionTransportSettings,
} from '@farmslot/protocol';

import { bold, cyan, dim } from '../colors.js';
import { resolveContext } from '../context.js';
import { isMachineMode } from '../envelope.js';
import { withProgress } from '../progress.js';

export function registerConfigCommand(program: Command): void {
  const config = program
    .command('config')
    .description('View pool and project configuration and the session transport default');

  config
    .command('pools')
    .description('Show pool configurations')
    .action(async (_: any, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      try {
        const result = await withProgress(
          'Fetching pools',
          () => client.call<ConfigPoolsResult>('config.pools'),
          !isMachineMode(output),
        );
        if (output.json) {
          output.writeJson(result);
        } else {
          for (const pool of result.pools) {
            output.write(
              `${bold(pool.machine)}  ${dim(`${pool.platform}/${pool.os}`)}  ${pool.host}\n`,
            );
            for (const slot of pool.slots) {
              const mode = slot.mode !== 'dispatch' ? dim(` [${slot.mode}]`) : '';
              output.write(`  ${slot.id}${mode}\n`);
            }
            output.write('\n');
          }
        }
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  config
    .command('projects')
    .description('Show project configurations')
    .action(async (_: any, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      try {
        const result = await withProgress(
          'Fetching projects',
          () => client.call<ConfigProjectsResult>('config.projects'),
          !isMachineMode(output),
        );
        if (output.json) {
          output.writeJson(result);
        } else {
          for (const proj of result.projects) {
            output.write(`${bold(proj.name)}\n`);
            output.write(`  repo:    ${proj.repoUrl}\n`);
            output.write(`  branch:  ${proj.defaultBranch}\n`);
            if (proj.ci?.watchChecks?.length) {
              output.write(`  checks:  ${dim(proj.ci.watchChecks.join(', '))}\n`);
            }
            output.write('\n');
          }
        }
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  config
    .command('session-transport [transport]')
    .description(
      'Show or set the default for new interactive sessions and Runs: native (Farmslot Chat) or tmux',
    )
    .action(async (transport: string | undefined, _: unknown, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      try {
        if (transport !== undefined && !isSessionTransport(transport))
          throw new Error('Session transport must be native or tmux');
        const result = await client.call<SessionTransportSettings>(
          transport ? Methods.CONFIG_SESSION_TRANSPORT_SET : Methods.CONFIG_SESSION_TRANSPORT_GET,
          transport ? { defaultTransport: transport } : {},
        );
        if (output.json) output.writeJson(result);
        else
          output.write(
            `${cyan(result.defaultTransport === 'native' ? 'native (Farmslot Chat)' : 'tmux')}${result.configured ? '' : dim('  (default)')}\n`,
          );
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });
}
