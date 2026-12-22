import type { Command } from 'commander';

import {
  createWorkUnit,
  isWorkResolution,
  isWorkState,
  type JsonObject,
  putWorkUnit,
  readWorkCollection,
  readWorkUnit,
  replyToWorkUnit,
  resolveWorkUnit,
  sumWorkCost,
  WORK_RESOLUTIONS,
  WORK_STATES,
  WORK_STEP_STATUSES,
} from '@farmslot/agent-runtime/observable-work';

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
  writeFlags,
  written,
} from './work-common.js';
import {
  type DetailOptions,
  fieldsFromFlags,
  readStdinFields,
  usage,
  type WorkFieldOptions,
} from './work-input.js';
import {
  describeUnit,
  runWorkCommand,
  teachUsageErrors,
  type WorkCallContext,
} from './work-output.js';
import { registerProveAndWait } from './work-prove.js';
import {
  assertStepCount,
  detailFromFlags,
  newSteps,
  refusePlanFlags,
  type StepOptions,
  stepsAfter,
  withDetail,
} from './work-steps.js';
import { registerChecks } from './work-verify.js';

// `farmslot work`: the reference interface of docs/specs/observable-work-v1.md §9.

function planFlags(command: Command): Command {
  return command
    .option('--done <n>', 'Finished plan steps')
    .option('--total <n>', 'Plan steps in all')
    .option('--current <text>', 'The step in progress ("" removes it)')
    .option('--note <text>', 'One status line people read');
}
function fieldFlags(command: Command): Command {
  return proofReportFlags(planFlags(command))
    .option('--stdin', 'Read a JSON object of fields from standard input; flags win')
    .option('--title <text>', 'What a person calls the work')
    .option('--state <state>', WORK_STATES.join(' | '))
    .option('--ask <question>', 'Open a question (sets state blocked)')
    .option('--choice <key=label>', 'An answer to --ask; give 2 to 12', collect)
    .option('--cost <usd>', 'Spend of this attempt alone; leave out when unknown')
    .option('--cost-basis <basis>', 'metered | estimate (default: estimate)')
    .option('--change <added,removed,files>', 'Size of the working change')
    .option('--review <ref>', 'Review request, like owner/repo#12 or a URL')
    .option('--revision <sha>', 'The revision under --review')
    .option('--checks <state>', 'pending | passing | failing | unknown')
    .option('--proof <sha256:hex>', 'Digest of the evidence manifest')
    .option('--proof-format <name>', 'How to read --proof');
}

function registerRead(work: Command): void {
  rootFlags(work.command('read [id]'))
    .description('Show one unit, or every unit of this worktree')
    .action(async (id: string | undefined, options: RootOptions, cmd: Command) => {
      const context: WorkCallContext = { id };
      await runWorkCommand(cmd, context, () => {
        const { root } = store(options, context);
        if (id !== undefined) return written(readWorkUnit(root, id).snapshot, context);
        if (context.absentRoot) {
          context.badRoot = true;
          throw usage(`the root ${root} is not a directory; init creates it`);
        }
        const entries = readWorkCollection(root);
        const units = entries.flatMap((entry) => ('snapshot' in entry ? [entry.snapshot] : []));
        const unreadable = entries.flatMap((entry) =>
          'error' in entry ? [{ id: entry.id, reason: entry.error.message }] : [],
        );
        const lines = [
          ...units.map(describeUnit),
          ...unreadable.map((entry) => `${entry.id}  unreadable: ${entry.reason}`),
        ];
        return {
          data: { root, units, unreadable, cost: sumWorkCost(units) },
          text: lines.length ? `${lines.join('\n')}\n` : `No units in ${root}\n`,
        };
      });
    });
}

function registerOwnerVerbs(work: Command): void {
  fieldFlags(writeFlags(work.command('init')))
    .description('Start a unit: one attempt at some work, with a fresh id')
    .option('--producer <name>', 'Who reports, like org.example.agent (default: local.agent-cli)')
    .option('--parent <id>', 'The unit this one is part of; it never changes')
    .option('--step <title>', 'Name a plan step, in order; repeat for up to 20', collect)
    .action(
      async (
        options: WorkFieldOptions &
          RootOptions & { producer?: string; parent?: string; step?: string[] },
        cmd: Command,
      ) => {
        const context: WorkCallContext = {};
        await runWorkCommand(cmd, context, () => {
          const target = store(options, context);
          const { root: _root, lockTimeout: _timeout, producer, parent, step, ...fields } = options;
          if (step) {
            // First: past the cap only counts are left, so they must stay in the corrected command.
            assertStepCount(step);
            refusePlanFlags(fields);
          }
          const input = readStdinFields({ ...fields }, { '--title': '"<title>"' });
          const report: JsonObject = {
            state: 'running',
            ...input,
            ...fieldsFromFlags(fields, input),
          };
          const snapshot = createWorkUnit(
            {
              producer: 'local.agent-cli',
              ...report,
              ...(step ? newSteps(step, report) : {}),
              ...(producer === undefined ? {} : { producer }),
              ...(parent === undefined ? {} : { parent }),
            },
            target,
          );
          return written(snapshot, context);
        });
      },
    );
  detailFlags(fieldFlags(seqFlags(work.command('put [id]'))))
    .description('Change named fields of your unit and keep the rest; also opens a question')
    .option('--clear <field>', 'Remove an optional field', collect)
    .action(async (id: string | undefined, options: WorkFieldOptions & SeqOptions, cmd: Command) =>
      edit(id, options, cmd, true),
    );
  detailFlags(planFlags(seqFlags(work.command('step [id]'))))
    .description('Report plan progress; also moves progressAt')
    .option('--step <n>', 'A named step, counted from 1; the plan follows from it')
    .option('--status <status>', WORK_STEP_STATUSES.join(' | '))
    .option('--next <n>', 'The named step you start now')
    .action(
      async (
        id: string | undefined,
        options: WorkFieldOptions & SeqOptions & StepOptions,
        cmd: Command,
      ) => edit(id, options, cmd, false),
    );
}

async function edit(
  id: string | undefined,
  options: WorkFieldOptions & SeqOptions & StepOptions & DetailOptions,
  cmd: Command,
  stdin: boolean,
): Promise<void> {
  const context: WorkCallContext = { id };
  await runWorkCommand(cmd, context, () => {
    const target = store(options, context);
    const unit = requireId(id);
    const seq = expectedSeq(options, target, unit);
    const { root: _root, lockTimeout: _timeout, ifSeq: _seq, ...given } = options;
    const { step, status, next, evidence, file, ...fields } = given;
    const detail = detailFromFlags({ note: fields.note, evidence, file }, step);
    const attached = Boolean(evidence ?? file);
    // `--step 2 --note x` adds to a step; without anything to add it must move it.
    const adds = attached || (step !== undefined && fields.note !== undefined);
    const named = [adds ? undefined : step, status, next].some((value) => value !== undefined);
    const planned = [fields.done, fields.total, fields.current].some(
      (value) => value !== undefined,
    );
    if (named) refusePlanFlags(fields);
    if (!stdin && !planned && !named && !adds) {
      const { plan, steps } = readWorkUnit(target.root, unit).snapshot;
      if (steps)
        throw usage('step needs --step and --status', { '--step': '<n>', '--status': '<status>' });
      throw usage('step needs --done, --total or --current', {
        '--done': '<n>',
        ...(plan ? {} : { '--total': '<n>' }),
      });
    }
    const input =
      stdin && (fields.stdin || !attached) ? readStdinFields(fields, { '--note': '"<text>"' }) : {};
    // The plan is completed from the snapshot read under the lock, never from an earlier one.
    const snapshot = putWorkUnit(
      unit,
      seq,
      (current) =>
        withDetail(
          current,
          {
            ...input,
            ...fieldsFromFlags(fields, {
              ...(current.plan ? { plan: { ...current.plan } } : {}),
              ...(current.proof ? { proof: { ...current.proof } } : {}),
              ...input,
            }),
            ...(named ? stepsAfter(current, { step, status, next }) : {}),
          },
          detail,
        ),
      target,
    );
    return written(snapshot, context);
  });
}

function registerDecisionVerbs(work: Command): void {
  seqFlags(work.command('reply [id] [choice]'))
    .description('Propose an answer to the open question; the first reply wins')
    .action(
      async (
        id: string | undefined,
        choice: string | undefined,
        options: SeqOptions,
        cmd: Command,
      ) => {
        const context: WorkCallContext = { id };
        await runWorkCommand(cmd, context, () => {
          const target = store(options, context);
          const unit = requireId(id);
          const seq = expectedSeq(options, target, unit);
          if (choice === undefined) throw usage('a choice key is required');
          return written(replyToWorkUnit(unit, seq, choice, target), context);
        });
      },
    );
  detailFlags(seqFlags(work.command('resolve [id] [resolution] [state]')))
    .option('--note <text>', 'One status line people read')
    .description('Close your question (accept, reject or withdraw) and name the next state')
    .action(
      async (
        id: string | undefined,
        resolution: string | undefined,
        state: string | undefined,
        options: SeqOptions & DetailOptions,
        cmd: Command,
      ) => {
        const context: WorkCallContext = { id };
        await runWorkCommand(cmd, context, () => {
          const target = store(options, context);
          const unit = requireId(id);
          const seq = expectedSeq(options, target, unit);
          if (!isWorkResolution(resolution))
            throw usage(`the resolution must be ${WORK_RESOLUTIONS.join(', ')}`);
          if (!isWorkState(state))
            throw usage(
              `name the next state (${WORK_STATES.join(', ')}); nothing resumes by itself`,
            );
          return written(
            resolveWorkUnit(unit, seq, resolution, state, target, detailFromFlags(options)),
            context,
          );
        });
      },
    );
}

interface ReconcileCliOptions extends RootOptions {
  taskDir?: string;
  run?: string;
  subtask?: string;
  title?: string;
}

function registerReconcile(work: Command): void {
  writeFlags(work.command('reconcile'))
    .description('Project a Farmslot task (SIGNAL.json and its checklist) into its unit')
    .option('--task-dir <dir>', 'The task directory (default: FARMSLOT_TASK_DIR)')
    .option('--run <id>', 'The run id (default: the physical task directory)')
    .option('--subtask <id>', 'Project this registered child unit instead')
    .option('--title <text>', 'Title (default: the first heading of TASK.md)')
    .action(async (options: ReconcileCliOptions, cmd: Command) => {
      const context: WorkCallContext = {};
      await runWorkCommand(cmd, context, async () => {
        const target = store(options, context);
        const taskDir = options.taskDir ?? process.env.FARMSLOT_TASK_DIR;
        if (!taskDir) throw usage('--task-dir is required outside a Farmslot task');
        const { reconcileFarmslotTask } =
          await import('@farmslot/agent-runtime/observable-work/farmslot');
        const { run, subtask, title } = options;
        const result = reconcileFarmslotTask({ ...target, taskDir, run, subtask, title });
        const { snapshot } = result;
        return {
          data: result,
          text: [
            `${result.outcome}${result.reason ? `: ${result.reason}` : ''}`,
            ...(snapshot ? [describeUnit(snapshot)] : []),
            '',
          ].join('\n'),
        };
      });
    });
}

export function registerWorkCommand(program: Command): void {
  const work = teachUsageErrors(program.command('work')).description(
    'Report one attempt at some work as a small local file any tool can read',
  );
  registerOwnerVerbs(work);
  registerRead(work);
  registerDecisionVerbs(work);
  registerProveAndWait(work);
  registerChecks(work);
  registerReconcile(work);
}
