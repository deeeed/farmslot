import type { Command } from 'commander';

import { bold, dim, green, red } from '../colors.js';
import { projectAdd } from '../onboarding/add.js';
import { runDoctor } from '../onboarding/doctor.js';
import { onboardingWorkspace } from '../onboarding/workspace.js';
import { OutputContext } from '../output.js';

import { registerProjectMaturitySubcommand } from './project-maturity.js';

interface ProjectAddCliOptions {
  // Commander stores `--no-setup` as `setup: false` (negated-boolean convention),
  // defaulting to `true`. There is no `noSetup` property — read `setup` instead.
  setup?: boolean;
  project?: string[];
  slots?: string[];
  activeSlots?: string[];
  adopt?: string[];
  reference?: string;
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

export function registerProjectCommand(program: Command): void {
  const project = program.command('project').description('Project pack management (onboarding)');

  project
    .command('add')
    .description('Register a project pack: projects, repos, slots, validation')
    .argument('<source>', 'pack directory or git URL containing pack.json')
    .option('--no-setup', 'Register/clone/sync fixtures only; defer setup/build/preflight')
    .option('--project <name>', 'Only add/repair one project from the pack (repeatable)', collect)
    .option(
      '--slots <spec>',
      'Override slot count per project: <N> (single project) or <project=N> (1..32, repeatable)',
      collect,
    )
    .option(
      '--active-slots <spec>',
      'Limit initially enabled slots per project: <N> or <project=N> (0..slots, repeatable); extra slots get enabled: false',
      collect,
    )
    .option(
      '--adopt <dir>',
      'Register an existing checkout as slot 1 of the project whose repo_url its origin tracks (repeatable)',
      collect,
    )
    .option(
      '--reference <dir>',
      'Clone new slot checkouts with git clone --reference-if-able <dir> --dissociate (a shallow <dir> cannot lend objects: slots are then cloned blobless)',
    )
    .action(async (source: string, opts: ProjectAddCliOptions, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      const ws = onboardingWorkspace();
      if (!ws) {
        output.error('FARMSLOT_HOME is not initialized — run farmslot init (or install.sh)');
        process.exit(1);
      }

      const infos: string[] = [];
      try {
        const result = await projectAdd(
          source,
          ws,
          {
            step: (s) => {
              if (!output.json) {
                output.write(
                  `${green('[OK]')} ${s.label}${s.detail ? dim(`  ${s.detail}`) : ''}\n`,
                );
              }
            },
            info: (msg) => {
              infos.push(msg);
              if (!output.json) output.write(`${dim(msg)}\n`);
            },
            childOutputToStderr: output.json,
          },
          {
            // `--no-setup` → opts.setup === false. (Reading opts.noSetup was always
            // undefined, so --no-setup was silently ignored and setup always ran.)
            noSetup: opts.setup === false,
            projects: opts.project,
            slots: opts.slots,
            activeSlots: opts.activeSlots,
            adopt: opts.adopt,
            reference: opts.reference,
          },
        );

        // Every onboarding command ends with doctor.
        const report = await runDoctor(ws);
        if (output.json) {
          output.writeJson({
            pack: result.pack.name,
            action: result.action,
            slots: result.slots,
            failures: result.failures,
            notes: infos,
            deferred_setup: result.deferredSetup,
            doctor: report,
          });
        } else {
          output.write(`\n${bold(`pack ${result.pack.name}: ${result.action}`)}\n`);
          output.write(`  ${green('✓')} slots: ${result.slots.join(', ')}\n`);
          if (result.deferredSetup) {
            output.write(
              `${dim('setup/build/preflight deferred — run the same command without --no-setup, optionally with --project <name>, when ready.')}\n`,
            );
          }
          if (result.failures.length > 0) {
            output.write(`\n${red('Projects that failed to install (others continued):')}\n`);
            for (const f of result.failures) output.write(`  ${red('✗')} ${f}\n`);
            output.write(
              `${dim('Fix the cause, then re-run `farmslot project add` to retry just the failed slots.')}\n`,
            );
          }
          if (result.pack.action_sheet) {
            output.write(`\n${bold('Next steps')}\n${result.pack.action_sheet}\n`);
          }
          output.write(`\n${bold('doctor')}\n`);
          for (const section of report.sections) {
            for (const check of section.checks) {
              if (!check.ok) {
                output.write(
                  `${red('[FAIL]')} ${section.title}: ${check.name}${check.detail ? dim(`  ${check.detail}`) : ''}\n`,
                );
              }
            }
          }
          output.write(
            report.ok
              ? `${green('doctor: all checks passed')}\n`
              : `${red('doctor: checks failed')}\n`,
          );
        }
        // A partial install must exit non-zero even if doctor passes: a failure
        // after the slot was registered in the pool leaves doctor's slot-in-pool
        // check green, so failures[] is the authoritative partial-failure signal.
        if (!report.ok || result.failures.length > 0) process.exit(1);
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  registerProjectMaturitySubcommand(project);
}
