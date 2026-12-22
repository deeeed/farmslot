import { type Command, CommanderError } from 'commander';

import {
  COMMAND_CAPTURE_FORMAT,
  findWorkUnit,
  isTerminalWorkState,
  ObservableWorkError,
  WORK_ID,
  type WorkSnapshot,
  type WorkStep,
  type WorkStepStatus,
} from '@farmslot/agent-runtime/observable-work';

import { commandPathOf, errorEnvelope, isMachineMode, okEnvelope } from '../envelope.js';
import { OutputContext } from '../output.js';

import { type FlagFix, WorkUsageError } from './work-input.js';

// What `farmslot work` prints: one envelope or short lines, and always the next valid command.

// A leading = is quoted too: zsh expands =name to the path of that command.
const quote = (value: string) =>
  /^[\w./:@+-][\w./:@=+-]*$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

/** What a pass needs. The reader names the target, so nothing here is filled in from the unit. */
const VERIFY_FLAGS =
  '--store <evidence-dir> --repo <owner/name> --head <sha> --run-result <file> --require-pass';

// Placeholders stay placeholders: run as printed, an invented value would be a false report.
const EXAMPLES: Record<string, string> = {
  read: 'read',
  reply: 'reply <id> --if-seq <seq> <choice>',
  resolve: 'resolve <id> --if-seq <seq> <resolution> <state>',
  verify: `verify <id> ${VERIFY_FLAGS}`,
  prove: 'prove <id> --if-seq <seq> -- <command...>',
  wait: 'wait <id>',
  reconcile: 'reconcile --task-dir <dir>',
};
/** The verbs whose flags are the report itself. */
const EDITS = ['init', 'put', 'step'];

export interface WorkCallContext {
  /** The explicit root, repeated in every suggested command. */
  root?: string;
  /** The resolved root, once known. */
  rootPath?: string;
  /** The root is what was wrong, so suggestions ask for another one. */
  badRoot?: boolean;
  /** An explicit root that does not exist yet: init may create it, nothing can read it. */
  absentRoot?: boolean;
  id?: string;
}

export function workCommand(rest: string, { root, badRoot }: WorkCallContext): string {
  if (badRoot) return `farmslot work ${rest} --root <absolute-dir>`;
  return `farmslot work ${rest}${root === undefined ? '' : ` --root ${quote(root)}`}`;
}

/** What someone else runs to answer the open question. The choice is left to them. */
export function replyCommand(
  { id, seq, ask }: WorkSnapshot,
  context: WorkCallContext,
): string | undefined {
  if (!ask || ask.reply !== undefined) return undefined;
  return workCommand(`reply ${id} --if-seq ${seq} <choice>`, context);
}

/** Finish the step in progress and start the one after it, or start one, or end the unit. */
function nextStep({ id, seq, plan }: WorkSnapshot, steps: readonly WorkStep[]): string {
  const step = `step ${id} --if-seq ${seq} --step`;
  const active = steps.findIndex(({ status }) => status === 'in_progress');
  const following = steps.findIndex(({ status }, index) => status === 'pending' && index > active);
  const waiting = following < 0 ? steps.findIndex(({ status }) => status === 'pending') : following;
  if (active >= 0)
    return `${step} ${active + 1} --status done${waiting < 0 ? '' : ` --next ${waiting + 1}`}`;
  if (waiting >= 0) return `${step} ${waiting + 1} --status in_progress`;
  // A failed step is left: whether the unit still succeeded is the owner's to say.
  return `put ${id} --if-seq ${seq} --state ${plan?.done === steps.length ? 'done' : '<state>'}`;
}

/** The command that moves this unit on from where it is now. */
export function nextCommand(snapshot: WorkSnapshot, context: WorkCallContext): string {
  const { id, seq, ask, plan, steps } = snapshot;
  if (isTerminalWorkState(snapshot.state)) {
    if (!snapshot.proof) return workCommand(`read ${id}`, context);
    // A captured command's evidence is beside the unit and its target is the reader's checkout.
    const captured = snapshot.proof.format === COMMAND_CAPTURE_FORMAT;
    return workCommand(`verify ${id} ${captured ? '--require-pass' : VERIFY_FLAGS}`, context);
  }
  if (ask?.reply !== undefined)
    return workCommand(`resolve ${id} --if-seq ${seq} accept running`, context);
  // Only someone else may answer, so the owner waits until ask.reply is there.
  if (ask) return workCommand(`wait ${id}`, context);
  if (steps) return workCommand(nextStep(snapshot, steps), context);
  if (plan && plan.done < plan.total)
    return workCommand(`step ${id} --if-seq ${seq} --done ${plan.done + 1}`, context);
  return workCommand(`put ${id} --if-seq ${seq} --state done`, context);
}

function currentSnapshot({ rootPath, id }: WorkCallContext): WorkSnapshot | undefined {
  if (!rootPath || !id || !WORK_ID.test(id)) return undefined;
  try {
    return findWorkUnit(rootPath, id)?.snapshot;
  } catch {
    // Only a hint is being built; the error that led here is already being reported.
    return undefined;
  }
}

/** The command as it was given, with the flags in `fix` added or replaced. */
function sameCommand(cmd: Command, fix: FlagFix, context: WorkCallContext): string {
  const parts = [cmd.name(), ...cmd.args.map(quote)];
  const needsId = cmd.registeredArguments.length > 0 && cmd.name() !== 'read';
  if (needsId && !cmd.args.length) parts.push('<id>');
  for (const option of cmd.options) {
    const flag = option.long!;
    const value: unknown = cmd.getOptionValue(option.attributeName());
    if (flag === '--root') continue;
    if (Object.hasOwn(fix, flag)) {
      if (fix[flag]) parts.push(`${flag} ${fix[flag]}`);
    } else if (value === true) parts.push(flag);
    else if (value !== undefined)
      for (const entry of Array.isArray(value) ? value : [value])
        // After a space, a value like --timeout could be read as a flag of its own.
        parts.push(`${flag}${String(entry).startsWith('-') ? '=' : ' '}${quote(String(entry))}`);
    // Never filled in: the caller may not have read the current revision.
    else if (flag === '--if-seq') parts.push('--if-seq <seq>');
  }
  return workCommand(parts.join(' '), context);
}

const checkAction = (context: WorkCallContext) =>
  `${workCommand('check <id>', context)} (or name a file: farmslot work check ./work.json)`;

function userAction(error: ObservableWorkError, cmd: Command, context: WorkCallContext): string {
  const verb = cmd.name();
  const id = error.details.id ?? context.id;
  // prove already ran the command and stored its evidence: link that, never run it again.
  const { proof } = error.details;
  if (proof && !error.commitUnknown)
    return workCommand(
      `put ${id ?? '<id>'} --if-seq <seq> --proof ${proof.digest} --proof-format ${proof.format}`,
      context,
    );
  if (error.commitUnknown)
    return `Read what was published before acting: ${workCommand(`read ${id ?? ''}`.trim(), context)}`;
  if (error.kind === 'busy') return 'Run the same command again; nothing was written.';
  // Waiting again is safe: wait writes nothing.
  if (error.kind === 'timeout') return sameCommand(cmd, { '--timeout': '<seconds>' }, context);
  if (verb === 'check') return checkAction(context);
  const snapshot = currentSnapshot(context);
  const read = workCommand(snapshot ? `read ${snapshot.id}` : 'read', context);
  // After a lost race, or a decision that was not understood, a suggested write could undo
  // someone's choice. The read shows the unit and its next command.
  if (error.kind === 'conflict')
    return snapshot
      ? `${read} (it is ${snapshot.state} at seq ${snapshot.seq}); decide from what it shows`
      : read;
  const edit = EDITS.includes(verb);
  const refusesEdits = snapshot && (snapshot.ask || isTerminalWorkState(snapshot.state));
  if (snapshot && ['reply', 'resolve'].includes(verb)) return read;
  if (edit && refusesEdits) return read;
  return fixAction(error, cmd, context, snapshot);
}

/** How to correct a call that was refused as given, for a unit that can take it. */
function fixAction(
  error: ObservableWorkError,
  cmd: Command,
  context: WorkCallContext,
  snapshot: WorkSnapshot | undefined,
): string {
  const verb = cmd.name();
  const edit = EDITS.includes(verb);
  const fix = error instanceof WorkUsageError ? error.fix : undefined;
  if (fix || context.badRoot || error.kind === 'io' || (edit && error instanceof WorkUsageError))
    return sameCommand(cmd, fix ?? {}, context);
  // The unit cannot be found or read: the list shows the ones there are.
  if (!snapshot && context.id)
    return workCommand('read', { ...context, badRoot: context.absentRoot });
  // The message names the field; the help names what each flag accepts.
  if (edit) return `farmslot work ${verb} --help`;
  return workCommand(EXAMPLES[verb]!.replace('<id>', snapshot?.id ?? '<id>'), context);
}

export interface WorkResult {
  data: unknown;
  text: string;
  /** Not 0 when the command worked but its verdict is negative, as in `doctor`. */
  exitCode?: number;
}

/** Run one verb and report it with the spec's exit codes. */
export async function runWorkCommand(
  cmd: Command,
  context: WorkCallContext,
  action: () => Promise<WorkResult> | WorkResult,
): Promise<void> {
  const output = new OutputContext(cmd.optsWithGlobals<{ json?: boolean }>().json === true);
  const machine = isMachineMode(output);
  const path = commandPathOf(cmd);
  try {
    const { data, text, exitCode = 0 } = await action();
    if (machine) output.writeJson({ ...okEnvelope(path, data), exitCode });
    else output.write(text);
    if (exitCode) process.exitCode = exitCode;
  } catch (error) {
    const failure =
      error instanceof ObservableWorkError
        ? error
        : new ObservableWorkError('io', error instanceof Error ? error.message : String(error));
    const taught = Object.assign(failure, { userAction: userAction(failure, cmd, context) });
    if (machine) {
      const envelope = errorEnvelope(path, taught);
      output.writeJson({
        ...envelope,
        exitCode: failure.exitCode,
        error: {
          ...envelope.error,
          details: {
            ...failure.details,
            ...(failure.commitUnknown ? { commitUnknown: true } : {}),
          },
        },
      });
    } else output.failure(taught);
    process.exitCode = failure.exitCode;
  }
}

/** Give Commander's own usage errors the spec's exit code 2 and one matching envelope. */
export function teachUsageErrors(command: Command): Command {
  return command.exitOverride((error) => {
    if (error.exitCode === 0) throw error;
    const output = new OutputContext(process.argv.includes('--json'));
    const verb = command.name() === 'work' ? '' : `${command.name()} `;
    const help = `farmslot work ${verb}--help`;
    if (isMachineMode(output)) {
      const taught = Object.assign(new Error(error.message), {
        code: 'USAGE_ERROR',
        userAction: help,
      });
      output.writeJson({ ...errorEnvelope(commandPathOf(command), taught), exitCode: 2 });
    } else process.stderr.write(`Next: ${help}\n`);
    // Reported here; the help code tells the entry point to keep the exit code and print nothing.
    throw new CommanderError(2, 'commander.help', error.message);
  });
}

const STEP_MARKS: Record<WorkStepStatus, string> = {
  pending: '[ ]',
  in_progress: '[>]',
  done: '[x]',
  skipped: '[-]',
  failed: '[!]',
};

export function describeUnit(snapshot: WorkSnapshot): string {
  const { plan, steps = [], ask, cost } = snapshot;
  return [
    `${snapshot.id}  ${snapshot.state}  seq ${snapshot.seq}  ${snapshot.title}`,
    plan && `  plan ${plan.done}/${plan.total}${plan.current ? ` · ${plan.current}` : ''}`,
    ...steps.map(({ status, title }, index) => `    ${STEP_MARKS[status]} ${index + 1}. ${title}`),
    snapshot.note && `  ${snapshot.note}`,
    ask &&
      `  ask: ${ask.text} [${Object.keys(ask.choices).join(', ')}]${ask.reply ? ` reply: ${ask.reply}` : ''}`,
    cost && `  cost $${cost.usd} (${cost.basis})`,
    snapshot.proof && `  proof ${snapshot.proof.format} (not verified here)`,
  ]
    .filter(Boolean)
    .join('\n');
}
