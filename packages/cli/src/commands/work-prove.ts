import type { Command } from 'commander';

import {
  isWorkState,
  proveWorkUnit,
  waitForWorkUnit,
  WORK_STATES,
  type WorkWaitCondition,
} from '@farmslot/agent-runtime/observable-work';

import { callerEnv } from '../caller-env.js';

import {
  collect,
  detailFlags,
  expectedSeq,
  proofReportFlags,
  requireId,
  rootFlags,
  type RootOptions,
  seqFlags,
  type SeqOptions,
  store,
  written,
} from './work-common.js';
import { type DetailOptions, proofReport, usage, wholeNumber } from './work-input.js';
import { runWorkCommand, type WorkCallContext, workCommand } from './work-output.js';
import { detailFromFlags } from './work-steps.js';

// `prove` runs a command and keeps what it did as the unit's proof; `wait` blocks until a unit
// changes the way its owner is waiting for.

const RECORDER = 'farmslot work prove';

interface ProveOptions extends SeqOptions, DetailOptions {
  attach?: string[];
  step?: string;
  check?: string;
  breakPaths?: string;
  reviewVerdict?: string;
}

function registerProve(work: Command): void {
  proofReportFlags(detailFlags(seqFlags(work.command('prove [id] [command...]'))))
    .description(
      'Run a command after --, keep its exit code, output and --attach files as evidence, and set the proof',
    )
    .option('--attach <path>', 'A file the command wrote, kept as evidence (repeatable)', collect)
    .option('--check <name>', 'Name this run as one check of the proof, like unit tests')
    .option('--step <n>', 'The named step it backs up (default: the one in progress)')
    .option('--note <text>', 'One status line people read')
    .action(
      async (
        id: string | undefined,
        argv: string[] | undefined,
        options: ProveOptions,
        cmd: Command,
      ) => {
        const context: WorkCallContext = { id };
        await runWorkCommand(cmd, context, async () => {
          const target = store(options, context);
          const unit = requireId(id);
          const seq = expectedSeq(options, target, unit);
          if (!argv?.length) throw usage('name the command to run after --, like -- yarn test');
          const result = await proveWorkUnit(
            unit,
            seq,
            {
              argv,
              cwd: process.cwd(),
              attach: options.attach,
              recorder: RECORDER,
              env: callerEnv(),
              check: options.check,
              report: proofReport(options),
              detail: detailFromFlags(options, options.step),
              // Output goes to stderr as it arrives, so stdout stays one report.
              onOutput: (chunk) => process.stderr.write(chunk),
            },
            target,
          );
          const shown = written(result.snapshot, context);
          const verify = workCommand(`verify ${unit} --require-pass`, context);
          const how = result.signal ?? `exit code ${String(result.exitCode)}`;
          return {
            data: {
              ...shown.data,
              digest: result.digest,
              exitCode: result.exitCode,
              signal: result.signal,
              passed: result.passed,
              provenance: 'cli-command-capture',
              verifyCommand: verify,
            },
            text: `${result.passed ? 'The command passed' : `The command failed (${how})`}; its evidence is ${result.digest}\nCheck it: ${verify}\n${shown.text}`,
            exitCode: result.passed ? 0 : 1,
          };
        });
      },
    );
}

interface WaitOptions extends RootOptions {
  until?: string;
  sinceSeq?: string;
  timeout?: string;
}

/**
 * --timeout of this verb, in seconds. The program's own --timeout <ms> (the gateway call timeout)
 * takes the flag wherever it appears, so a value written after `wait` is read back from it. One
 * written before `work` stays the gateway's and is not a wait limit.
 */
function timeoutSeconds(options: WaitOptions, cmd: Command): string | undefined {
  if (options.timeout !== undefined) return options.timeout;
  const args = process.argv.slice(2);
  const end = args.indexOf('--');
  const verb = verbIndex(args.slice(0, end === -1 ? undefined : end), ['work', cmd.name()]);
  const given = args
    .slice(verb + 1, end === -1 ? undefined : end)
    .some((arg) => arg === '--timeout' || arg.startsWith('--timeout='));
  if (verb === -1 || !given) return undefined;
  for (let parent = cmd.parent; parent; parent = parent.parent)
    if (parent.getOptionValueSource('timeout') === 'cli')
      return String(parent.getOptionValue('timeout'));
  return undefined;
}

/** Program flags that take a value, whose value is never a command name. */
const PROGRAM_VALUE_FLAGS = new Set(['--url', '--gateway', '--timeout']);

/** Where the last of `path` (like work, wait) stands among the positional tokens, or -1. */
function verbIndex(args: readonly string[], path: readonly string[]): number {
  let matched = 0;
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (PROGRAM_VALUE_FLAGS.has(token)) index++;
    else if (token.startsWith('-')) continue;
    else if (token !== path[matched]) return -1;
    else if (++matched === path.length) return index;
  }
  return -1;
}

/** setTimeout fires at once for a longer delay, so longer waits are refused. */
const MAX_WAIT_MS = 2 ** 31 - 1;

function waitMs(seconds: string | undefined): number | undefined {
  if (seconds === undefined) return undefined;
  const ms = Math.round(Number(seconds) * 1000);
  if (!/^\d+(?:\.\d+)?$/.test(seconds) || ms > MAX_WAIT_MS)
    throw usage(
      `--timeout is in seconds, up to ${Math.floor(MAX_WAIT_MS / 1000)}; got ${JSON.stringify(seconds)}`,
      {
        '--timeout': '<seconds>',
      },
    );
  return ms;
}

function registerWait(work: Command): void {
  rootFlags(work.command('wait [id]'))
    .description('Wait until the open question has a reply, or --until a state, or --since-seq')
    .option('--until <state>', `Wait for this state (${WORK_STATES.join(', ')})`)
    .option('--since-seq <n>', 'Wait for any revision after this one')
    .option('--timeout <seconds>', 'Give up after this long and exit 6')
    .action(async (id: string | undefined, options: WaitOptions, cmd: Command) => {
      const context: WorkCallContext = { id };
      await runWorkCommand(cmd, context, async () => {
        const { root } = store(options, context);
        const unit = requireId(id);
        const { until } = options;
        if (until !== undefined && !isWorkState(until))
          throw usage(`--until must be one of ${WORK_STATES.join(', ')}`, {
            '--until': '<state>',
          });
        const condition: WorkWaitCondition = {
          ...(until === undefined ? {} : { until }),
          ...(options.sinceSeq === undefined
            ? {}
            : { sinceSeq: wholeNumber(options.sinceSeq, '--since-seq') }),
        };
        const timeoutMs = waitMs(timeoutSeconds(options, cmd));
        const { snapshot, outcome } = await waitForWorkUnit(root, unit, condition, { timeoutMs });
        const shown = written(snapshot, context);
        return {
          data: { ...shown.data, outcome },
          text: `${outcome}\n${shown.text}`,
        };
      });
    });
}

export function registerProveAndWait(work: Command): void {
  registerProve(work);
  registerWait(work);
}
