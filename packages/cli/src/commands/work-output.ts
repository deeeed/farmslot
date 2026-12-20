import { type Command, CommanderError } from 'commander';

import {
  findWorkUnit,
  isTerminalWorkState,
  ObservableWorkError,
  WORK_ID,
  type WorkSnapshot,
} from '@farmslot/agent-runtime/observable-work';

import { commandPathOf, errorEnvelope, isMachineMode, okEnvelope } from '../envelope.js';
import { OutputContext } from '../output.js';

// What `farmslot work` prints: one envelope or short lines, and always the next valid command.

const quote = (value: string) =>
  /^[\w./:@=+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

const EXAMPLES: Record<string, string> = {
  init: 'init --title "Fix the login redirect" --total 4',
  read: 'read',
  put: 'put <id> --if-seq <seq> --note "Running the tests"',
  step: 'step <id> --if-seq <seq> --done 1 --current "Write the fix"',
  reply: 'reply <id> --if-seq <seq> <choice>',
  resolve: 'resolve <id> --if-seq <seq> accept running',
  check: 'check ./work.json',
  verify: 'verify <id> --store <evidence-dir> --repo <owner/name> --head <sha>',
  reconcile: 'reconcile --task-dir "$FARMSLOT_TASK_DIR"',
};

export interface WorkCallContext {
  /** The explicit root, repeated in every suggested command. */
  root?: string;
  /** The resolved root, once known. */
  rootPath?: string;
  id?: string;
}

export function workCommand(rest: string, { root }: WorkCallContext): string {
  return `farmslot work ${rest}${root === undefined ? '' : ` --root ${quote(root)}`}`;
}

/** The command that moves this unit on from where it is now. */
export function nextCommand(snapshot: WorkSnapshot, context: WorkCallContext): string {
  const { id, seq, ask, plan } = snapshot;
  if (isTerminalWorkState(snapshot.state))
    return workCommand(snapshot.proof ? `verify ${id}` : `read ${id}`, context);
  if (ask?.reply !== undefined)
    return workCommand(`resolve ${id} --if-seq ${seq} accept running`, context);
  if (ask)
    return workCommand(`reply ${id} --if-seq ${seq} ${Object.keys(ask.choices)[0]}`, context);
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

function userAction(error: ObservableWorkError, verb: string, context: WorkCallContext): string {
  const id = error.details.id ?? context.id;
  if (error.commitUnknown)
    return `Read what was published before acting: ${workCommand(`read ${id ?? ''}`.trim(), context)}`;
  if (error.kind === 'busy') return 'Run the same command again; nothing was written.';
  const snapshot = currentSnapshot(context);
  // A lost race needs a fresh look first: repeating the write at the new seq would be a rebase.
  if (error.kind === 'conflict')
    return snapshot
      ? `${workCommand(`read ${snapshot.id}`, context)} (it is ${snapshot.state} at seq ${snapshot.seq}), then for example: ${nextCommand(snapshot, context)}`
      : workCommand('read', context);
  const example = EXAMPLES[verb]!;
  // `verify` and `check` change nothing, so their own example always holds.
  const reads = ['read', 'check', 'verify', 'reconcile'].includes(verb);
  if (!snapshot) return workCommand(example, context);
  // Only an open unit without a question accepts an edit; otherwise name what it does accept.
  const editable = !snapshot.ask && !isTerminalWorkState(snapshot.state);
  if (!reads && (!editable || !['put', 'step'].includes(verb)))
    return nextCommand(snapshot, context);
  const planned = verb === 'step' && !snapshot.plan ? `${example} --total 3` : example;
  return workCommand(
    planned.replace('<id>', snapshot.id).replace('<seq>', String(snapshot.seq)),
    context,
  );
}

/** Run one verb and report it with the spec's exit codes. */
export async function runWorkCommand(
  cmd: Command,
  context: WorkCallContext,
  action: () => Promise<{ data: unknown; text: string }> | { data: unknown; text: string },
): Promise<void> {
  const output = new OutputContext(cmd.optsWithGlobals<{ json?: boolean }>().json === true);
  const machine = isMachineMode(output);
  const path = commandPathOf(cmd);
  try {
    const { data, text } = await action();
    if (machine) output.writeJson(okEnvelope(path, data));
    else output.write(text);
  } catch (error) {
    const failure =
      error instanceof ObservableWorkError
        ? error
        : new ObservableWorkError('io', error instanceof Error ? error.message : String(error));
    const taught = Object.assign(failure, { userAction: userAction(failure, cmd.name(), context) });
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
    if (isMachineMode(output)) {
      const taught = Object.assign(new Error(error.message), {
        code: 'USAGE_ERROR',
        userAction: workCommand(EXAMPLES[command.name()] ?? '--help', {}),
      });
      output.writeJson({ ...errorEnvelope(commandPathOf(command), taught), exitCode: 2 });
    } else process.stderr.write(`Next: ${workCommand(EXAMPLES[command.name()] ?? '--help', {})}\n`);
    // Reported here; the help code tells the entry point to keep the exit code and print nothing.
    throw new CommanderError(2, 'commander.help', error.message);
  });
}

export function describeUnit(snapshot: WorkSnapshot): string {
  const { plan, ask, cost } = snapshot;
  return [
    `${snapshot.id}  ${snapshot.state}  seq ${snapshot.seq}  ${snapshot.title}`,
    plan && `  plan ${plan.done}/${plan.total}${plan.current ? ` · ${plan.current}` : ''}`,
    snapshot.note && `  ${snapshot.note}`,
    ask &&
      `  ask: ${ask.text} [${Object.keys(ask.choices).join(', ')}]${ask.reply ? ` reply: ${ask.reply}` : ''}`,
    cost && `  cost $${cost.usd} (${cost.basis})`,
    snapshot.proof && `  proof ${snapshot.proof.format} (not verified here)`,
  ]
    .filter(Boolean)
    .join('\n');
}
