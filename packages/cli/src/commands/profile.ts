import { type Command, InvalidArgumentError } from 'commander';

import {
  isNativeProfileScope,
  NATIVE_PROFILE_SCOPES,
  type NativeProfileScope,
} from '@farmslot/protocol';

import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import { bootstrapProfiles, formatProfileBootstrap } from '../profile-bootstrap.js';
import { withProgress } from '../progress.js';

const DEFAULT_RUNNERS = ['claude', 'codex'];

interface BootstrapFlags {
  allNodes?: boolean;
  machine?: string;
  runner?: string[];
  label: string;
  scope?: NativeProfileScope;
  priority?: number;
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function parseScope(value: string): NativeProfileScope {
  if (isNativeProfileScope(value)) return value;
  throw new InvalidArgumentError(`Use one of ${NATIVE_PROFILE_SCOPES.join(', ')}.`);
}

function parsePriority(value: string): number {
  if (/^-?\d+$/.test(value)) return Number(value);
  throw new InvalidArgumentError('Use a whole number; the lowest is tried first.');
}

/** Isolated runner accounts on the farm's nodes, for failover between subscriptions. */
export function registerProfileCommand(program: Command): void {
  const profile = program
    .command('profile')
    .description('Set up additional runner accounts on farm nodes');

  profile
    .command('bootstrap')
    .description('Create private account directories on nodes and print how to sign in to each')
    .option('--all-nodes', 'Every connected node')
    .option('--machine <id>', 'One connected machine')
    .option('--runner <id>', 'Runner to set up (repeatable; default: claude and codex)', collect)
    .option('--label <name>', 'Profile label; the profile ID is <runner>-<label>', 'backup')
    .option('--scope <scope>', `Account scope: ${NATIVE_PROFILE_SCOPES.join(', ')}`, parseScope)
    .option('--priority <n>', 'Failover priority; the lowest is tried first', parsePriority)
    .action(async (opts: BootstrapFlags, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const report = await withProgress(
          'Setting up runner profiles',
          () =>
            bootstrapProfiles((method, params) => client.call(method, params), {
              allNodes: opts.allNodes,
              machine: opts.machine,
              runners: opts.runner ?? DEFAULT_RUNNERS,
              label: opts.label,
              scope: opts.scope,
              failoverPriority: opts.priority,
            }),
          !emit.machine,
        );
        if (!emit.machine) output.write(formatProfileBootstrap(report));
        const failed = report.rows.filter((row) => row.error);
        if (failed.length)
          throw Object.assign(
            new Error(`${failed.length} of ${report.rows.length} profiles need attention`),
            {
              code: 'PROFILE_BOOTSTRAP_INCOMPLETE',
              userAction: 'Fix the reported errors and run the same command again.',
              details: report,
            },
          );
        if (emit.machine) emit.ok(report);
      } catch (err) {
        emit.fail(err);
      }
    });
}
