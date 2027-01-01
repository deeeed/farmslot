// runs pack-task — pack a finished skill-only task directory, offline (ADR-039 Amendment 14)
import path from 'node:path';

import type { Command } from 'commander';

import { bold, cyan, dim, green, yellow } from '../colors.js';
import { createEmitter } from '../envelope.js';
import { OutputContext } from '../output.js';

/** The reader's own message names the file under this user's home. */
function refuseUnreadable(): never {
  throw Object.assign(
    new Error("Refusing to pack: a file with this machine's secrets cannot be read."),
    {
      code: 'PACK_TASK_REFUSED',
      userAction: 'Check that the Farmslot credential and provider files are readable JSON.',
    },
  );
}

interface PackTaskOptions {
  output?: string;
  transcript?: string;
  reviewDir?: string;
  project?: string;
  repo?: string;
}

export function registerRunsPackTaskCommand(runs: Command): void {
  runs
    .command('pack-task <task-dir>')
    .description('Pack a finished skill task that has no gateway run as a .farmrun, offline')
    .option('-o, --output <path>', 'Archive to write (default: ./<task-dir-name>.farmrun)')
    .option(
      '--transcript <path>',
      'Runner session JSONL to include (Claude, Codex, Pi, Antigravity or Grok)',
    )
    .option(
      '--review-dir <path>',
      'External blind review directory to attach (feedback.md, result.json, REVIEW.md)',
    )
    .option('--project <name>', 'Project, instead of the one in inputs/handoff.json')
    .option('--repo <owner/repo>', 'Repository, instead of the one in inputs/handoff.json')
    .action(async (taskDir: string, opts: PackTaskOptions, cmd: Command) => {
      // No gateway target: an unknown FARMSLOT_URL or profile must not stop an offline command.
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      const emit = createEmitter(output, cmd);
      try {
        const { taskScrubber } = await import('@farmslot/trace-scrubber');
        const { hostScrubStores, traceScrubInputs } = await import('@farmslot/trace-scrubber/host');
        const { packTask } = await import('@farmslot/run-bundle');
        const { manifest, ...result } = packTask({
          taskDir: path.resolve(taskDir),
          outputPath: opts.output,
          transcriptPath: opts.transcript,
          reviewDir: opts.reviewDir,
          project: opts.project,
          repo: opts.repo,
          scrubber: taskScrubber(await traceScrubInputs(hostScrubStores()).catch(refuseUnreadable)),
        });
        const report = { ...result, bundleId: manifest.bundleId, origin: manifest.runs[0]?.origin };
        if (emit.machine) {
          emit.ok(report);
          return;
        }
        output.write(
          `${green('Task packed')} ${bold(result.runId)} → ${cyan(result.outputPath)}\n`,
        );
        output.write(`  ${dim('bundle')} ${report.bundleId}\n`);
        for (const missing of result.missingData) output.write(`  ${dim('note')} ${missing}\n`);
        if (result.unscannedMedia)
          output.write(
            `  ${yellow(`${result.unscannedMedia} image, video or audio file(s) were not scanned.`)} Look at them before you share this file.\n`,
          );
      } catch (error) {
        emit.fail(error);
      }
    });
}
