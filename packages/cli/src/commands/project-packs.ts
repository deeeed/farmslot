import type { Command } from 'commander';

import type { ProjectPlan, ProjectPlanFileChange } from '@farmslot/protocol';

import { bold, cyan, dim, green, red, yellow } from '../colors.js';
import type { AddProgress } from '../onboarding/add.js';
import { type DoctorReport, runDoctor } from '../onboarding/doctor.js';
import { PackOperationError } from '../onboarding/pack-error.js';
import { exportProjectPack } from '../onboarding/pack-export.js';
import {
  type ApplyOptions,
  applyPackOperation,
  type ApplyResult,
  discardPlan,
  type PackRequest,
  planPackOperation,
} from '../onboarding/pack-operation.js';
import {
  checkPackUpdates,
  describeCheck,
  projectSourceStatus,
  shortVersion,
} from '../onboarding/pack-status.js';
import { onboardingWorkspace, type Workspace } from '../onboarding/workspace.js';
import { OutputContext } from '../output.js';

const collect = (value: string, previous: string[] = []) => [...previous, value];

function requireWorkspace(): Workspace {
  const ws = onboardingWorkspace();
  if (!ws) throw new Error('FARMSLOT_HOME is not initialized — run farmslot init (or install.sh)');
  return ws;
}

/** Run one command body; a refusal prints its code in JSON and always exits non-zero. */
async function runCommand(
  command: Command,
  body: (output: OutputContext, ws: Workspace) => Promise<void>,
): Promise<void> {
  const output = new OutputContext(command.optsWithGlobals<{ json?: boolean }>().json ?? false);
  try {
    await body(output, requireWorkspace());
  } catch (error) {
    if (output.json && error instanceof PackOperationError)
      output.writeJson({ error: { code: error.code, message: error.message, runs: error.runs } });
    output.failure(error);
  }
}

function progressTo(output: OutputContext): AddProgress {
  return {
    step: ({ label, detail }) =>
      output.notice(`${green('[OK]')} ${label}${detail ? dim(`  ${detail}`) : ''}\n`),
    info: (message) => output.notice(`${dim(message)}\n`),
    childOutputToStderr: output.json,
  };
}

const CHANGE_LABEL: Record<ProjectPlanFileChange, string> = {
  add: green('add       '),
  edit: cyan('edit      '),
  delete: yellow('delete    '),
  'keep-local': dim('keep local'),
  conflict: red('conflict  '),
};

function indent(text: string, by: string): string {
  return text.replace(/\n$/, '').replace(/^/gm, by) + '\n';
}

const formatBlockers = ({ blockers, claimable }: ProjectPlan): string[] => [
  ...blockers.map((blocker) => `\n${red('Cannot apply:')} ${blocker}\n`),
  ...claimable.map((name) => `  Claim it with: --claim ${name}\n`),
];

export function formatPlan(plan: ProjectPlan): string {
  const out: string[] = [`\n${bold(`${plan.kind} pack ${plan.pack.name}`)}\n`];
  if (plan.pack.description) out.push(`  ${dim(plan.pack.description)}\n`);
  for (const { path, url, from, to, commits, rewritten } of plan.commits) {
    const name = path === '.' ? url : `${path} (${url})`;
    const move = !from
      ? to.slice(0, 10)
      : from === to
        ? `${to.slice(0, 10)}, unchanged`
        : `${from.slice(0, 10)} → ${to.slice(0, 10)}`;
    const extent = rewritten
      ? red(', history was rewritten or a tag moved')
      : commits
        ? `, ${commits} commit(s)`
        : '';
    out.push(`  ${name}  ${move}${extent}\n`);
  }
  out.push(`\n${bold('Projects')}\n`);
  for (const { name, repoUrl, platform, slots } of plan.projects)
    out.push(`  ${name}  ${dim(`${platform}, ${slots} slot(s), ${repoUrl || 'no repo_url'}`)}\n`);
  // An update repeats only what changed; an import has shown nothing yet.
  const scripts =
    plan.kind === 'update' ? plan.scripts.filter(({ changed }) => changed) : plan.scripts;
  if (scripts.length > 0) {
    out.push(
      `\n${bold(plan.kind === 'update' ? 'Changed scripts' : 'Scripts')} ${dim('run as your user, without a sandbox')}\n`,
    );
    const shown = new Set<string>();
    for (const { when, command, files } of scripts) {
      out.push(`  ${when}: ${command}\n`);
      for (const { path, content } of files) {
        out.push(
          shown.has(path)
            ? `    ${dim(`${path} (shown above)`)}\n`
            : `    ${dim(path)}\n${indent(content, dim('    | '))}`,
        );
        shown.add(path);
      }
    }
  }
  if (plan.files.length > 0) {
    out.push(`\n${bold('Files')}\n`);
    for (const { path, change, keys, diff } of plan.files) {
      out.push(`  ${CHANGE_LABEL[change]} ${path}${keys ? dim(`  (${keys.join(', ')})`) : ''}\n`);
      if (diff && plan.kind === 'update') out.push(indent(diff, '    '));
    }
  }
  if (plan.autoUpdateHook)
    out.push(
      `\n${yellow('Note:')} this pack declares hooks.auto_update, which runs its own code on a schedule. ${
        plan.kind === 'import'
          ? 'It stays off for a new import unless you pass --allow-auto-update-hook.'
          : 'Switch it in Settings.'
      }\n`,
    );
  for (const note of plan.notes) out.push(`\n${yellow('Note:')} ${note}\n`);
  out.push(...formatBlockers(plan));
  return out.join('');
}

async function confirmApply(plan: ProjectPlan): Promise<boolean> {
  const { confirm } = await import('@clack/prompts');
  const answer = await confirm({ message: `Apply this ${plan.kind}?`, initialValue: false });
  return answer === true;
}

interface ApplyFlags extends Pick<ApplyOptions, 'noSetup' | 'preferences'> {
  yes?: boolean;
  overwriteLocal?: boolean;
  dryRun?: boolean;
}

/** Print the plan, ask, then apply that same plan. */
async function planAndApply(
  request: PackRequest,
  flags: ApplyFlags,
  output: OutputContext,
  ws: Workspace,
): Promise<void> {
  const progress = progressTo(output);
  const plan = await planPackOperation(request, ws, progress);
  let result: ApplyResult | undefined;
  try {
    if (!output.json) output.write(formatPlan(plan));
    const conflicts = plan.files
      .filter(({ change }) => change === 'conflict')
      .map(({ path }) => path);
    const refused = plan.blockers.length > 0 || (conflicts.length > 0 && !flags.overwriteLocal);
    if (plan.upToDate && !(request.kind === 'update' && request.ref)) {
      if (output.json) output.writeJson({ plan, applied: false });
      else output.write(`\n${green('Already up to date.')}\n`);
      return;
    }
    if (conflicts.length > 0 && !flags.overwriteLocal)
      output.notice(
        `\n${red(`${conflicts.length} conflict(s).`)} --overwrite-local takes the pack's version and backs yours up.\n`,
      );
    if (refused || flags.dryRun) {
      if (output.json) output.writeJson({ plan, applied: false });
      if (refused) process.exitCode = 1;
      return;
    }
    if (!flags.yes) {
      const interactive = !output.json && process.stdin.isTTY && process.stdout.isTTY;
      if (!interactive) {
        if (output.json) output.writeJson({ plan, applied: false });
        output.notice('\nNothing applied. Re-run with --yes to accept this plan.\n');
        process.exitCode = 1;
        return;
      }
      if (!(await confirmApply(plan))) {
        output.write('Nothing applied.\n');
        return;
      }
    }
    result = await applyPackOperation(
      {
        operationId: plan.operationId,
        planId: plan.planId,
        ...(flags.overwriteLocal ? { overwriteLocal: 'all' } : {}),
        noSetup: flags.noSetup,
        preferences: flags.preferences,
      },
      ws,
      progress,
    );
  } finally {
    discardPlan(plan.operationId);
  }
  await reportApplied(plan, result, output, ws);
}

export function writeDoctorFailures(output: OutputContext, report: DoctorReport): void {
  for (const { title, checks } of report.sections)
    for (const { ok, name, detail } of checks)
      if (!ok)
        output.write(`${red('[FAIL]')} ${title}: ${name}${detail ? dim(`  ${detail}`) : ''}\n`);
  output.write(report.ok ? green('doctor: all checks passed\n') : red('doctor: checks failed\n'));
}

/** Every onboarding command ends with doctor. */
async function reportApplied(
  plan: ProjectPlan,
  result: ApplyResult,
  output: OutputContext,
  ws: Workspace,
): Promise<void> {
  const doctor = await runDoctor(ws);
  const { pack, projects, slots, failures, add } = result;
  if (output.json) {
    output.writeJson({ plan, applied: true, pack, projects, slots, failures, doctor });
  } else {
    output.write(
      `\n${bold(`pack ${pack}: ${plan.kind} done`)}\n  projects: ${projects.join(', ')}\n  slots: ${slots.join(', ') || 'none'}\n`,
    );
    if (add?.deferredSetup)
      output.write(
        dim('setup deferred: run farmslot project add with the same source to build the slots\n'),
      );
    for (const failure of failures) output.write(`  ${red('[FAIL]')} ${failure}\n`);
    if (add?.pack.action_sheet) output.write(`\n${bold('Next steps')}\n${add.pack.action_sheet}\n`);
    writeDoctorFailures(output, doctor);
  }
  if (!doctor.ok || failures.length > 0) process.exitCode = 1;
}

interface ImportFlags extends ApplyFlags {
  ref?: string;
  project?: string[];
  slots?: string[];
  reference?: string;
  // Commander stores `--no-setup` as `setup: false`.
  setup?: boolean;
  autoCheck?: boolean;
  allowAutoUpdateHook?: boolean;
  claim?: string;
}

function registerImport(project: Command): void {
  project
    .command('import')
    .description('Review a project pack, then install it')
    .argument('<source>', 'git URL, GitHub owner/repo, pack directory, .zip or .tar.gz')
    .option('--ref <ref>', 'Branch, tag or full commit id to install and follow')
    .option('--project <name>', 'Only import one project from the pack (repeatable)', collect)
    .option(
      '--slots <spec>',
      'Slot count per project: <N> or <project=N> (1..32, repeatable)',
      collect,
    )
    .option('--reference <dir>', 'Local checkout new slot clones borrow git objects from')
    .option('--no-setup', 'Register, clone and sync fixtures only; defer setup and preflight')
    .option('--no-auto-check', 'Do not look for updates of this pack in the background')
    .option(
      '--allow-auto-update-hook',
      "Let the gateway run the pack's own hooks.auto_update on a schedule",
    )
    .option(
      '--claim <project>',
      'Let the pack own a project directory placed by hand; adds no slots',
    )
    .option('--overwrite-local', 'Replace local files that conflict; each is backed up first')
    .option('--yes', 'Accept the plan without asking')
    .action((source: string, flags: ImportFlags, command: Command) =>
      runCommand(command, (output, ws) =>
        planAndApply(
          {
            kind: 'import',
            source,
            ref: flags.ref,
            projects: flags.project,
            slots: flags.slots,
            reference: flags.reference,
            claim: flags.claim,
          },
          {
            ...flags,
            noSetup: flags.setup === false,
            preferences: {
              // Commander sets true without the flag; only a refusal is a choice.
              ...(flags.autoCheck === false ? { autoCheckUpdates: false } : {}),
              ...(flags.allowAutoUpdateHook ? { allowAutoUpdateHook: true } : {}),
            },
          },
          output,
          ws,
        ),
      ),
    );
}

function registerUpdate(project: Command): void {
  project
    .command('update')
    .description('Review and apply the newest version of the pack behind a project')
    .argument('<project>', 'project or pack name; every project of the pack is updated')
    .option(
      '--ref <ref>',
      'Follow this branch, tag or full commit id from now on (HEAD: the default branch)',
    )
    .option('--dry-run', 'Print the plan and stop')
    .option('--overwrite-local', 'Replace local files that conflict; each is backed up first')
    .option('--yes', 'Accept the plan without asking')
    .action((name: string, flags: ApplyFlags & { ref?: string }, command: Command) =>
      runCommand(command, (output, ws) =>
        planAndApply({ kind: 'update', project: name, ref: flags.ref }, flags, output, ws),
      ),
    );
}

function registerStatus(project: Command): void {
  project
    .command('status')
    .description('Show the installed pack version, local edits and last update check')
    .argument('[project]', 'one project; default all')
    .option('--check', 'Ask the pack remotes now')
    .action((name: string | undefined, flags: { check?: boolean }, command: Command) =>
      runCommand(command, async (output, ws) => {
        if (flags.check) await checkPackUpdates(ws, name === undefined ? undefined : [name]);
        const projects = projectSourceStatus(ws, name);
        if (output.json) return output.writeJson({ projects });
        if (projects.length === 0)
          return output.write('No projects. Start with: farmslot project import <url>\n');
        for (const { project: id, kind, origin, check, localEdits } of projects) {
          const facts =
            kind === 'installed'
              ? [
                  shortVersion(origin),
                  ...(origin?.kind === 'git' ? [describeCheck(check)] : []),
                  ...(localEdits ? [`${localEdits} local edit(s)`] : []),
                ]
              : [
                  kind === 'source-bound'
                    ? 'follows a declared source (farmslot sources status)'
                    : 'placed by hand, no recorded version',
                ];
          const badge =
            check?.state === 'update-available'
              ? yellow(`  update available: farmslot project update ${id}`)
              : '';
          output.write(`${bold(id)}  ${dim(facts.join(', '))}${badge}\n`);
        }
      }),
    );
}

function registerExport(project: Command): void {
  project
    .command('export')
    .description('Write an installed project as a pack archive others can import')
    .argument('<project>')
    .option('--out <file>', 'Destination .tar.gz or .zip (default: <pack>.tar.gz here)')
    .option('--whole-pack', 'Every project of the pack, with its hooks')
    .option('--include-learnings', 'Add the learnings notes')
    .action(
      (
        name: string,
        flags: { out?: string; wholePack?: boolean; includeLearnings?: boolean },
        command: Command,
      ) =>
        runCommand(command, async (output, ws) => {
          const result = await exportProjectPack(name, ws, flags);
          if (output.json) return output.writeJson(result);
          for (const file of result.files) output.write(`  ${file}\n`);
          output.write(`\n${green('[OK]')} ${result.path}\n  sha256 ${result.sha256}\n`);
          for (const note of result.notes) output.write(`${dim(note)}\n`);
          output.write(
            `${yellow('Read the file list before you share it:')} the scan finds known secret formats, not internal names or plain passwords.\n`,
          );
        }),
    );
}

export function registerProjectPackCommands(project: Command): void {
  registerImport(project);
  registerExport(project);
  registerStatus(project);
  registerUpdate(project);
}
