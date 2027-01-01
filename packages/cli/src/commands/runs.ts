import path from 'node:path';

import { type Command, Option } from 'commander';

import {
  exportRunAsPackage,
  exportRunsToBundle,
  importBundle,
  listBundle,
  resolveFarmslotRoot,
} from '@farmslot/run-bundle';

import { bold, cyan, dim, green } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import { OutputContext } from '../output.js';
import { withProgress } from '../progress.js';

import { resolveRunsExportProfile, resolveRunsImportMode } from './runs-cli-options.js';
import { registerRunsPackTaskCommand } from './runs-pack-task.js';

interface ExportOptions {
  output?: string;
  profile?: 'reference' | 'family' | 'full';
  forensic?: boolean;
  familyId?: string;
  runId?: string[];
  asPackage?: string;
  root?: string;
}

interface ImportOptions {
  readOnly?: boolean;
  keepIds?: boolean;
  mode?: 'reference-only' | 'seed' | 'mirror';
  force?: boolean;
  root?: string;
}

interface PruneOptions {
  status?: string;
  dryRun?: boolean;
  limit?: string;
}

function resolveRootFlag(root: string | undefined): string {
  return resolveFarmslotRoot(process.cwd(), {
    ...process.env,
    ...(root ? { FARMSLOT_ROOT: root } : {}),
  });
}

type PruneRunListRes = { runs: Array<{ id: string; status: string }> };
const PRUNE_LIST_PARAMS = { limit: 1000, view: 'summary' } as const;

function printImportResult(
  output: OutputContext,
  result: Awaited<ReturnType<typeof importBundle>>,
  mode: string,
  useGateway: boolean,
): void {
  output.write(
    `${green('Bundle imported')} ${bold(String(result.importedRunIds.length))} run(s) · ${dim(mode)}\n`,
  );
  for (const id of result.importedRunIds) {
    const note = result.existingRunIds?.includes(id)
      ? ` ${dim('already imported, nothing changed')}`
      : '';
    output.write(`  ${cyan(id)}${note}\n`);
  }
  if (result.packagePaths.length) {
    output.write(`  ${dim('packages')} ${result.packagePaths.join(', ')}\n`);
  }
  if (!useGateway) {
    output.write(`  ${dim('tip')} use --gateway/--url import to refresh the live run list\n`);
  }
}

export function registerRunsCommand(program: Command): void {
  const runs = program
    .command('runs')
    .description('Copy run history between gateways via .farmrun bundles (ADR-039)');

  runs
    .command('export [runId]')
    .description('Save run(s) to a .farmrun bundle')
    .option('-o, --output <path>', 'Output .farmrun path (required)')
    .option('--family-id <id>', 'Export all runs in a family (uses family profile)')
    .option('--run-id <id>', 'Additional run id (repeatable)', collect, [] as string[])
    .option('--forensic', 'Include analytics and debug extras (power users)')
    .option('--as-package <path>', 'Export only the result package JSON for a single run')
    .option('--root <path>', 'Farmslot repo root override (default: auto-detect)')
    .addOption(
      new Option(
        '--profile <profile>',
        'Legacy: reference, family, or full (scripts; prefer defaults and --forensic)',
      ).hideHelp(),
    )
    .action(async (runId: string | undefined, opts: ExportOptions, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      const emit = createEmitter(output, cmd);
      try {
        const farmslotRoot = resolveRootFlag(opts.root);
        if (opts.asPackage) {
          if (!runId) throw new Error('Provide a run id when using --as-package');
          const out = await exportRunAsPackage({
            farmslotRoot,
            runId,
            outputPath: path.resolve(opts.asPackage),
          });
          if (emit.machine) emit.ok({ packagePath: out });
          else output.write(`${green('Package exported')} ${cyan(out)}\n`);
          return;
        }
        if (!opts.output) throw new Error('--output is required for bundle export');
        const profile = resolveRunsExportProfile(opts);
        const result = await exportRunsToBundle({
          farmslotRoot,
          outputPath: path.resolve(opts.output),
          profile,
          familyId: opts.familyId,
          positionalRunId: runId,
          runIds: opts.runId ?? [],
        });
        if (emit.machine) emit.ok(result);
        else {
          output.write(
            `${green('Bundle exported')} ${bold(String(result.runCount))} run(s) → ${cyan(result.outputPath)}\n`,
          );
          output.write(`  ${dim('bundleId')}   ${result.manifest.bundleId}\n`);
          output.write(`  ${dim('profile')}   ${result.manifest.profile}\n`);
        }
      } catch (err) {
        emit.fail(err);
        return;
      }
    });

  registerRunsPackTaskCommand(runs);

  runs
    .command('import <bundlePath>')
    .description('Load a .farmrun bundle (default: writable sandbox copy)')
    .option('--read-only', 'Packages + read-only run stubs; no relaunch or prior-run dispatch')
    .option('--keep-ids', 'Preserve original run IDs (disaster recovery; avoid in worktrees)')
    .option('--force', 'Allow --keep-ids to overwrite conflicting run IDs')
    .option('--root <path>', 'Farmslot repo root override (default: auto-detect)')
    .addOption(
      new Option(
        '--mode <mode>',
        'Legacy: reference-only, seed, or mirror (scripts; prefer default and flags above)',
      ).hideHelp(),
    )
    .action(async (bundlePath: string, opts: ImportOptions, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const mode = resolveRunsImportMode(opts);
        const useGateway = Boolean(cmd.optsWithGlobals().gateway || cmd.optsWithGlobals().url);
        const label = `Importing ${path.basename(bundlePath)}`;
        let result: Awaited<ReturnType<typeof importBundle>>;
        if (useGateway) {
          result = await withProgress(
            label,
            () =>
              client.call<Awaited<ReturnType<typeof importBundle>>>('run.bundle.import', {
                bundlePath: path.resolve(bundlePath),
                mode,
                force: opts.force || undefined,
              }),
            !emit.machine,
          );
        } else {
          // Archive extraction is synchronous; print a notice before starting it.
          const showNotice = !emit.machine && (process.stderr.isTTY ?? false);
          if (showNotice) process.stderr.write(`${label}…`);
          try {
            result = await importBundle({
              farmslotRoot: resolveRootFlag(opts.root),
              bundlePath: path.resolve(bundlePath),
              mode,
              force: opts.force,
            });
          } finally {
            if (showNotice) process.stderr.write('\r\x1b[K');
          }
        }
        if (emit.machine) emit.ok(result);
        else printImportResult(output, result, mode, useGateway);
      } catch (err) {
        emit.fail(err);
        return;
      }
    });

  runs
    .command('prune')
    .description('Bulk-delete terminal runs matching status filters')
    .option(
      '--status <list>',
      'Comma-separated statuses (default failed,cancelled)',
      'failed,cancelled',
    )
    .option('--dry-run', 'List matching runs without deleting')
    .option('--limit <n>', 'Max runs to delete (default 200)', '200')
    .action(async (opts: PruneOptions, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const statuses = new Set(
          (opts.status ?? 'failed,cancelled')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        );
        const limit = Math.max(1, Number(opts.limit ?? 200) || 200);
        const listed = await withProgress(
          'Scanning runs',
          () => client.call<PruneRunListRes>('run.list', PRUNE_LIST_PARAMS),
          !emit.machine,
        );
        const targets = listed.runs
          .filter((run) => statuses.has(run.status))
          .slice(0, limit)
          .map((run) => run.id);
        if (opts.dryRun) {
          if (emit.machine) emit.ok({ dryRun: true, runIds: targets });
          else {
            output.write(`Would delete ${targets.length} run(s)\n`);
            for (const id of targets) output.write(`  ${id}\n`);
          }
          return;
        }
        const deleted = await withProgress(
          `Deleting ${targets.length} run(s)`,
          async () => {
            let count = 0;
            for (const runId of targets) {
              await client.call('run.delete', { runId });
              count++;
            }
            return count;
          },
          !emit.machine,
        );
        if (emit.machine) emit.ok({ deleted, runIds: targets });
        else output.write(`${green('Deleted')} ${bold(String(deleted))} run(s)\n`);
      } catch (err) {
        emit.fail(err);
        return;
      }
    });

  const traces = runs
    .command('traces')
    .description('Private training traces: transcripts and labels (ADR-039 Amendment 10)');
  traces
    .command('export')
    .description(
      'Build a redacted local dataset from a run filter; runs offline on the gateway host',
    )
    .requiredOption('--out <dir>', 'Export directory (refused when not empty, unless --update)')
    .option('--project <name>', 'Only this project')
    .option('--flow <type>', 'Only this flow')
    .option('--since <date>', 'Runs that ended at or after this date (ISO)')
    .option('--until <date>', 'Runs that ended at or before this date (ISO)')
    .option('--family <id>', 'Only this run family')
    .option('--has-grade', 'Only runs with at least one external grade')
    .option('--update', 'Refresh an existing export: add new transcripts, rewrite labels and index')
    .action(
      async (
        opts: {
          out: string;
          project?: string;
          flow?: string;
          since?: string;
          until?: string;
          family?: string;
          hasGrade?: boolean;
          update?: boolean;
        },
        cmd: Command,
      ) => {
        const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
        const emit = createEmitter(output, cmd);
        try {
          const { exportRunTraces } = await import('../traces/export.js');
          const result = await exportRunTraces(opts);
          if (emit.machine) emit.ok(result);
          else
            output.write(
              `${result.exported} run(s) exported to ${opts.out}; transcripts ${result.transcripts.present} present, ${result.transcripts.missing} missing${result.skipped.length ? `; ${result.skipped.length} skipped` : ''}\n`,
            );
        } catch (error) {
          emit.fail(error);
        }
      },
    );

  const episodes = runs.command('episodes').description('Run-end episodes (ADR-039 Amendment 4)');
  episodes
    .command('recapture')
    .description('Rewrite the episodes of runs that ended in a range, with current label values')
    .requiredOption('--since <date>', 'Ended at or after this date (ISO)')
    .option('--until <date>', 'Ended at or before this date (ISO)')
    .action(async (opts: { since: string; until?: string }, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const result = await client.call<import('@farmslot/protocol').RunEpisodeRecaptureResult>(
          'run.episode.recapture',
          { since: opts.since, ...(opts.until ? { until: opts.until } : {}) },
        );
        if (emit.machine) emit.ok(result);
        else output.write(`${result.queued} episode(s) queued for recapture\n`);
      } catch (error) {
        emit.fail(error);
      }
    });

  const bundle = runs.command('bundle').description('Inspect portable run bundles');
  bundle
    .command('retain <runId>')
    .description('Retain a captured run report and artifacts in its gateway-owned bundle')
    .action(async (runId: string, _opts: unknown, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const result = await client.call<import('@farmslot/protocol').RunBundleRetainResult>(
          'run.bundle.retain',
          { runId },
        );
        if (emit.machine) emit.ok(result);
        else
          output.write(
            `${result.ref.bundleDigest}${result.missingData.length ? ` · ${result.missingData.join('; ')}` : ''}\n`,
          );
      } catch (error) {
        emit.fail(error);
      }
    });

  bundle
    .command('ls <bundlePath>')
    .description('List manifest summary for a .farmrun bundle')
    .action((bundlePath: string, _opts: unknown, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      const emit = createEmitter(output, cmd);
      try {
        const manifest = listBundle(path.resolve(bundlePath));
        if (emit.machine) emit.ok({ manifest });
        else {
          output.write(`${bold(manifest.bundleId)} ${dim(manifest.exportedAt)}\n`);
          output.write(
            `  ${dim('profile')} ${manifest.profile} · ${manifest.runs.length} run(s)\n`,
          );
          output.write(`  ${dim('source')} ${manifest.source.farmslotRoot}\n`);
          for (const run of manifest.runs) {
            output.write(
              `  - ${run.originalRunId}${run.taskKey ? ` · task ${run.taskKey}` : ''}\n`,
            );
          }
        }
      } catch (err) {
        emit.fail(err);
        return;
      }
    });
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}
