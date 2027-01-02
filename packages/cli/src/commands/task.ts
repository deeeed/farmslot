import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Argument, type Command, InvalidArgumentError, Option } from 'commander';

import type { TaskExecutionInput } from '@farmslot/agent-runtime';
import type { CliOptions } from '@farmslot/recipe-cli/harness';

import { errorEnvelope } from '../envelope.js';
import { OutputContext } from '../output.js';

import { projectCommandInvocation, projectRecipeHostOptions } from './recipe-project.js';
import { collectRecipeOption, recipeProjectOptions } from './recipe-project-options.js';

const hostOnly = new Set([
  '--target',
  '--projects-dir',
  '--authorize-provider',
  '--adapter',
  '--app',
  '--slot',
  '--device',
  '--watcher-port',
  '--cdp-port',
  '--runtime-dir',
  '--library',
  // Root program defines global --timeout <ms> (default 30000). Never forward that
  // default onto task helpers; only an explicit `task mark ... --timeout <sec>` is forwarded.
  '--timeout',
]);

/** Root program flags that take a value before a subcommand verb. */
const ROOT_VALUE_FLAGS = new Set(['--url', '--gateway', '--timeout']);

function verbIndex(args: readonly string[], verbs: readonly string[]): number {
  let matched = 0;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === '--') return -1;
    if (ROOT_VALUE_FLAGS.has(token)) {
      index += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    if (token === verbs[matched]) {
      matched += 1;
      if (matched === verbs.length) return index;
    } else if (matched > 0) return -1;
  }
  return -1;
}

function readRawArgs(command: Command): readonly string[] {
  const candidate: unknown = Object.getOwnPropertyDescriptor(command, 'rawArgs')?.value;
  if (
    Array.isArray(candidate) &&
    candidate.every((entry): entry is string => typeof entry === 'string')
  ) {
    return candidate;
  }
  return process.argv;
}

/**
 * Explicit `--timeout <seconds>` passed after `task mark`, distinct from the root
 * program's `--timeout <ms>` default (entry.ts) and any gateway timeout passed before `task`.
 */
function explicitMarkTimeout(command: Command): string | undefined {
  let root: Command = command;
  while (root.parent) root = root.parent;
  const raw = readRawArgs(root);
  const end = raw.indexOf('--');
  const slice = end === -1 ? raw : raw.slice(0, end);
  // Skip node + script argv entries when parseAsync() used process.argv.
  const start = slice.length >= 2 && slice[0] === process.execPath ? 2 : 0;
  const markAt = verbIndex(slice.slice(start), ['task', 'mark']);
  if (markAt === -1) return undefined;
  const afterMark = slice.slice(start + markAt + 1);
  let last: string | undefined;
  for (let index = 0; index < afterMark.length; index += 1) {
    const token = afterMark[index]!;
    if (token === '--timeout') {
      if (index + 1 < afterMark.length) last = afterMark[index + 1];
      index += 1;
    } else if (token.startsWith('--timeout=')) {
      last = token.slice('--timeout='.length);
    }
  }
  if (last === undefined) return undefined;
  if (command.getOptionValueSource('timeout') === 'cli')
    return String(command.getOptionValue('timeout'));
  for (let parent = command.parent; parent; parent = parent.parent)
    if (parent.getOptionValueSource('timeout') === 'cli')
      return String(parent.getOptionValue('timeout'));
  return last;
}

const MARK_COMMANDS = new Set([
  'start',
  'status',
  'complete',
  'no-change',
  'blocked',
  'sub',
  'wait',
  'resume',
]);

/** Preserve task helper flags while consuming root binding controls once. */
export function taskHelperArgv(command: Command, includePlatform = false): string[] {
  const argv = projectCommandInvocation(command, {}).argv;
  const forwarded: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!.split('=', 1)[0]!;
    if (hostOnly.has(flag) || (!includePlatform && flag === '--platform')) {
      if (!argv[index]!.includes('=')) index += 1;
    } else forwarded.push(argv[index]!);
  }
  if (command.name() === 'mark') {
    const timeout = explicitMarkTimeout(command);
    if (timeout !== undefined) forwarded.push('--timeout', timeout);
  }
  return forwarded;
}

/** The marker never executes the control-plane boundary builder. Its retained
 * tree must be hashable inside a blind seatbelt, where these sources are denied. */
export function cliTaskInputExclusions(distributionRoot: string): string[] {
  return ['py', 'ts', 'js'].map((extension) =>
    path.join(distributionRoot, `services/gateway/src/evals/blind-git.${extension}`),
  );
}

/** `moduleUrl` names this module inside the installation to check; the default is this CLI. */
export function cliInstallation(
  moduleUrl: string = import.meta.url,
): Omit<TaskExecutionInput, 'bindingIdentity' | 'inputs'> {
  const packageRoot = fs.realpathSync(fileURLToPath(new URL('../..', moduleUrl)));
  const workspace = path.resolve(packageRoot, '../..');
  const workspaceInstall = fs.existsSync(path.join(workspace, 'yarn.lock'));
  if (workspaceInstall && !fs.existsSync(path.join(workspace, 'DEPLOYED-REVISION.json'))) {
    throw Object.assign(
      new Error(
        'Task pinning requires the immutable CLI distribution, not a full development workspace.',
      ),
      {
        code: 'TASK_INSTALL_UNSUPPORTED',
        exitCode: 2,
        userAction: 'Use the CLI snapshot installed through the supported node CLI installation.',
      },
    );
  }
  const distributionRoot = workspaceInstall ? workspace : packageRoot;
  return {
    packageRoot,
    distributionRoot,
    excludedRoots: cliTaskInputExclusions(distributionRoot),
    executable: path.join(packageRoot, 'bin/farmslot.mjs'),
  };
}

export async function runTaskCommand(
  action: 'init' | 'verify' | 'mark' | 'closeout' | 'repin',
  command: Command,
): Promise<number> {
  const shared = await import('@farmslot/recipe-cli/harness');
  const options: CliOptions = { ...command.optsWithGlobals() };
  const argv = taskHelperArgv(command, action === 'init');
  const taskDir = path.resolve(command.args[0]!);
  if (action === 'repin') {
    const { previous, receipt } = await shared.repinSelectedTask(
      await projectRecipeHostOptions('task', undefined, options),
      taskDir,
      cliInstallation(),
    );
    const summary = {
      pin: receipt.pin,
      previousPin: previous.pin,
      resolvedExecutable: receipt.resolvedExecutable,
      provider: {
        previous: previous.bindingIdentity?.provider,
        current: receipt.bindingIdentity?.provider,
      },
    };
    process.stdout.write(
      options.json ? `${JSON.stringify(summary, null, 2)}\n` : `${receipt.resolvedExecutable}\n`,
    );
    return 0;
  }
  if (action === 'init' && fs.existsSync(path.join(taskDir, 'artifacts/harness-provenance.json'))) {
    await shared.verifySelectedTaskAsync(taskDir);
    throw shared.usageError(
      'This task is already initialized. Use farmslot task verify to resume its retained tooling.',
    );
  }
  if (action !== 'init') {
    const receipt = await shared.verifySelectedTaskAsync(taskDir);
    if (action === 'verify') {
      process.stdout.write(
        options.json ? `${JSON.stringify(receipt, null, 2)}\n` : `${receipt.resolvedExecutable}\n`,
      );
      return 0;
    }
    // A provider's closeout runs the handoff CLI named by HANDOFF_BIN. This CLI ships
    // @farmslot/handoff, so its copy is the default; an explicit HANDOFF_BIN still wins.
    process.env.HANDOFF_BIN ||= fileURLToPath(new URL('../../bin/handoff.mjs', import.meta.url));
    if (receipt.bindingIdentity === null) return shared.handleChecklist([action, ...argv]);
    return shared.withTaskProjectHost(
      await projectRecipeHostOptions('task', undefined, options),
      taskDir,
      async ({ provider }) => {
        const policy = provider.commandOptions?.task;
        if (!policy || !Array.isArray(policy.stepGates))
          throw shared.usageError('The selected provider does not declare task gates.');
        return shared.handleChecklist([action, ...argv], policy);
      },
      receipt,
    );
  }
  const host = await projectRecipeHostOptions('task', undefined, options);
  host.deferOutput = false;
  // Absence of a project permits an explicit static template. A resolved broken
  // project, ambiguous selection or unauthorized provider never takes this path.
  try {
    await shared.resolveProjectContext(host);
  } catch (error) {
    if (
      options.project !== undefined ||
      !(error instanceof shared.ProjectBindingError) ||
      error.code !== 'PROJECT_NOT_FOUND' ||
      error.selectedProject !== undefined
    )
      throw error;
    return shared.handleTaskInit(
      ['init', ...argv],
      {},
      {
        ...cliInstallation(),
        bindingIdentity: null,
        inputs: [],
        selectedConfiguration: '{"identity":null}',
      },
    );
  }
  return shared.withProjectRecipeHost(host, async (selected) => {
    const policy = selected.provider.commandOptions?.task;
    if (!policy || !Array.isArray(policy.stepGates))
      throw shared.usageError('The selected provider does not declare task gates.');
    return shared.handleTaskInit(
      ['init', ...argv],
      policy,
      await shared.projectTaskExecution(selected, cliInstallation()),
    );
  });
}

export function registerTaskCommand(program: Command): void {
  const task = program
    .command('task')
    .description('Initialize, verify and close tasks with retained tooling');
  const debrief = task.command('debrief').description('Prepare and read a local task debrief');
  for (const action of ['prepare', 'finalize', 'validate', 'show']) {
    const operation = debrief.command(action).argument('<task-dir>');
    if (action !== 'show') {
      operation.option(
        '--prompt-file <file>',
        action === 'validate'
          ? 'Custom Markdown debrief prompt path (requires --bound)'
          : 'Custom Markdown debrief prompt path',
      );
      operation.option(
        '--project-dir <dir>',
        action === 'validate'
          ? 'Project pack root for debrief config and confined prompt resolution (requires --bound)'
          : 'Project pack root for debrief config and confined prompt resolution',
      );
    }
    if (action === 'validate')
      operation.option('--bound', 'Verify against the current task evidence');
    if (action === 'show')
      operation.option('--export <file>', 'Write the Markdown view to a new file');
    operation.action(
      async (
        directory: string,
        options: { bound?: boolean; export?: string; promptFile?: string; projectDir?: string },
      ) => {
        const { runTaskDebriefCli } = await import('@farmslot/handoff');
        await runTaskDebriefCli([
          action,
          directory,
          ...(options.promptFile !== undefined ? ['--prompt-file', options.promptFile] : []),
          ...(options.projectDir !== undefined ? ['--project-dir', options.projectDir] : []),
          ...(options.bound ? ['--bound'] : []),
          ...(options.export !== undefined ? ['--export', options.export] : []),
        ]);
      },
    );
  }
  const init = recipeProjectOptions(
    task
      .command('init')
      .description('Create a task from an execution template')
      .argument('<task-dir>'),
  )
    .option('--target <path>', 'Product checkout')
    .requiredOption('--flow <flow>', 'Execution flow')
    .requiredOption('--template <id>', 'Execution template')
    .requiredOption('--title <text>', 'Task title')
    .addOption(
      new Option('--run-mode <mode>', 'Execution mode').choices([
        'interactive',
        'autonomous',
        'validation',
      ]),
    );
  for (const [flag, description] of [
    ['--domain <name>', 'Domain selection'],
    ['--task-text <text>', 'Task description'],
    ['--task-file <path>', 'Read the task description'],
    ['--ticket <key>', 'Ticket identity'],
    ['--source-ref <ref>', 'Task source'],
    ['--surface <surface>', 'Task surface'],
    ['--repo <owner/name>', 'Repository identity'],
    ['--attempt-id <id>', 'Attempt identity'],
    ['--task-dir-label <label>', 'Rendered task directory'],
    ['--mode-preamble <text>', 'Mode instructions'],
    ['--addendum-file <path>', 'Authored task addendum'],
    ['--project-worker <path>', 'Project worker templates'],
    ['--project-name <name>', 'Project template identity'],
    ['--package-templates <path>', 'Package template catalog'],
    ['--package-id <id>', 'Package template identity'],
  ])
    init.option(flag!, description!);
  for (const [flag, description] of [
    ['--dir <path>', 'Template source'],
    ['--domain-dir <name=path>', 'Domain templates'],
    ['--var <key=value>', 'Template variable'],
    ['--acceptance <criterion>', 'Acceptance criterion'],
  ])
    init.option(flag!, description!, collectRecipeOption, []);
  const verify = task
    .command('verify')
    .description('Verify retained task tooling without running it')
    .argument('<task-dir>');
  const repin = task
    .command('repin')
    .description('Repin the task to the provider its checkout changed (operator)')
    .argument('<task-dir>');
  const mark = recipeProjectOptions(
    task
      .command('mark')
      .description('Mark task progress through provider gates')
      .argument('<task-dir>')
      .addArgument(
        new Argument('<step>').argParser((step: string) => {
          if (MARK_COMMANDS.has(step) || (Number.isInteger(Number(step)) && Number(step) >= 1))
            return step;
          throw new InvalidArgumentError(
            'Use start, a positive step number, status, complete, no-change, blocked, sub, wait or resume.',
          );
        }),
      )
      .argument('[args...]'),
  );
  for (const flag of [
    '--reason <text>',
    '--checklist <path>',
    '--signal <path>',
    '--who <name>',
    '--report <path>',
    // The engine's own order refusal tells the worker to run
    // `./mark N --skip "<reason>"`, and that wrapper comes through here.
    '--skip <reason>',
  ])
    mark.option(flag);
  for (const flag of [
    '--skip-learnings',
    '--mark-last',
    '--already-fixed',
    '--no-review',
    '--skip-checklist',
    '--allow-empty',
  ])
    mark.option(flag);
  for (const flag of ['--step <number>', '--from <path>', '--detach', '--timeout <seconds>'])
    mark.option(flag);
  mark.option('--var <key=value>', 'Subtask template variable', collectRecipeOption, []);
  const closeout = recipeProjectOptions(
    task
      .command('closeout')
      .description('Stage task closeout under project policy')
      .argument('<task-dir>'),
  ).option('--share', 'Explicitly share the staged learning package');
  for (const flag of ['--config <path>', '--destination <path>', '--metadata <json>'])
    closeout.option(flag);
  for (const [action, cmd] of [
    ['init', init],
    ['verify', verify],
    ['repin', repin],
    ['mark', mark],
    ['closeout', closeout],
  ] as const) {
    cmd.action(async (...args: unknown[]) => {
      const actual = args.at(-1);
      if (actual !== cmd) throw new Error('Task command registration mismatch.');
      try {
        process.exitCode = await runTaskCommand(action, cmd);
      } catch (error) {
        new OutputContext(true).writeJson(errorEnvelope(`task.${action}`, error));
        process.exitCode =
          error instanceof Error && 'exitCode' in error && typeof error.exitCode === 'number'
            ? error.exitCode
            : 1;
      }
    });
  }
}
