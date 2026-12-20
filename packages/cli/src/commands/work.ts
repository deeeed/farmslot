import { statSync } from 'node:fs';
import path from 'node:path';

import type { Command } from 'commander';

import {
  createWorkUnit,
  isWorkResolution,
  isWorkState,
  MAX_SNAPSHOT_BYTES,
  parseStrictJsonObject,
  parseWorkSnapshot,
  putWorkUnit,
  readNamedFile,
  readWorkCollection,
  readWorkUnit,
  replyToWorkUnit,
  resolveWorkRoot,
  resolveWorkUnit,
  sumWorkCost,
  verifyWorkProof,
  WORK_ID,
  WORK_RESOLUTIONS,
  WORK_STATES,
  type WorkSnapshot,
  type WorkStoreOptions,
} from '@farmslot/agent-runtime/observable-work';

import {
  fieldsFromFlags,
  readStdinFields,
  usage,
  wholeNumber,
  type WorkFieldOptions,
} from './work-input.js';
import {
  describeUnit,
  nextCommand,
  replyCommand,
  runWorkCommand,
  teachUsageErrors,
  type WorkCallContext,
} from './work-output.js';

// `farmslot work`: the reference interface of docs/specs/observable-work-v1.md §9.

interface RootOptions {
  root?: string;
  lockTimeout?: string;
}
interface SeqOptions extends RootOptions {
  ifSeq?: string;
}

const collect = (value: string, previous: string[] | undefined) => [...(previous ?? []), value];

function store(options: RootOptions, context: WorkCallContext): WorkStoreOptions {
  context.root = options.root;
  context.badRoot = true;
  context.rootPath = resolveWorkRoot({ root: options.root }).path;
  context.badRoot = false;
  return {
    root: context.rootPath,
    ...(options.lockTimeout === undefined
      ? {}
      : { lockTimeoutMs: wholeNumber(options.lockTimeout, '--lock-timeout') }),
  };
}

function expectedSeq(options: SeqOptions, target: WorkStoreOptions, id: string): number {
  if (options.ifSeq !== undefined) return wholeNumber(options.ifSeq, '--if-seq');
  const { seq } = readWorkUnit(target.root, id).snapshot;
  throw usage(`--if-seq is required: name the revision you read (the unit is at seq ${seq})`);
}

function written(snapshot: WorkSnapshot, context: WorkCallContext) {
  const next = nextCommand(snapshot, context);
  const reply = replyCommand(snapshot, context);
  return {
    data: { snapshot, next, ...(reply ? { replyCommand: reply } : {}) },
    text: `${describeUnit(snapshot)}\nNext: ${next}\n${reply ? `For whoever answers: ${reply}\n` : ''}`,
  };
}

function rootFlags(command: Command): Command {
  return teachUsageErrors(command).option(
    '--root <dir>',
    'Absolute collection root (default: OBSERVABLE_WORK_ROOT, else one per Git worktree)',
  );
}
function writeFlags(command: Command): Command {
  return rootFlags(command).option('--lock-timeout <ms>', 'How long to wait for another writer');
}
function seqFlags(command: Command): Command {
  return writeFlags(command).option('--if-seq <n>', 'The revision you read; a mismatch exits 3');
}
function planFlags(command: Command): Command {
  return command
    .option('--done <n>', 'Finished plan steps')
    .option('--total <n>', 'Plan steps in all')
    .option('--current <text>', 'The step in progress ("" removes it)')
    .option('--note <text>', 'One status line people read');
}
function fieldFlags(command: Command): Command {
  return planFlags(command)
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
        if (resolveWorkRoot({ root: options.root }).source !== 'git') statRoot(root, context);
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

function statRoot(root: string, context: WorkCallContext): void {
  if (statSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  context.badRoot = true;
  throw usage(`the root ${root} is not a directory; init creates it`);
}

function registerOwnerVerbs(work: Command): void {
  fieldFlags(writeFlags(work.command('init')))
    .description('Start a unit: one attempt at some work, with a fresh id')
    .option('--producer <name>', 'Who reports, like org.example.agent (default: local.agent-cli)')
    .option('--parent <id>', 'The unit this one is part of; it never changes')
    .action(
      async (
        options: WorkFieldOptions & RootOptions & { producer?: string; parent?: string },
        cmd: Command,
      ) => {
        const context: WorkCallContext = {};
        await runWorkCommand(cmd, context, () => {
          const target = store(options, context);
          const { root: _root, lockTimeout: _timeout, producer, parent, ...fields } = options;
          const input = readStdinFields({ ...fields }, { '--title': '"<title>"' });
          const snapshot = createWorkUnit(
            {
              producer: 'local.agent-cli',
              state: 'running',
              ...input,
              ...fieldsFromFlags(fields, input),
              ...(producer === undefined ? {} : { producer }),
              ...(parent === undefined ? {} : { parent }),
            },
            target,
          );
          return written(snapshot, context);
        });
      },
    );
  fieldFlags(seqFlags(work.command('put [id]')))
    .description('Change named fields of your unit and keep the rest; also opens a question')
    .option('--clear <field>', 'Remove an optional field', collect)
    .action(async (id: string | undefined, options: WorkFieldOptions & SeqOptions, cmd: Command) =>
      edit(id, options, cmd, true),
    );
  planFlags(seqFlags(work.command('step [id]')))
    .description('Report plan progress; also moves progressAt')
    .action(async (id: string | undefined, options: WorkFieldOptions & SeqOptions, cmd: Command) =>
      edit(id, options, cmd, false),
    );
}

async function edit(
  id: string | undefined,
  options: WorkFieldOptions & SeqOptions,
  cmd: Command,
  stdin: boolean,
): Promise<void> {
  const context: WorkCallContext = { id };
  await runWorkCommand(cmd, context, () => {
    const target = store(options, context);
    const unit = requireId(id);
    const seq = expectedSeq(options, target, unit);
    const { root: _root, lockTimeout: _timeout, ifSeq: _seq, ...fields } = options;
    const planned = [fields.done, fields.total, fields.current].some(
      (value) => value !== undefined,
    );
    if (!stdin && !planned) {
      const { plan } = readWorkUnit(target.root, unit).snapshot;
      throw usage('step needs --done, --total or --current', {
        '--done': '<n>',
        ...(plan ? {} : { '--total': '<n>' }),
      });
    }
    const input = stdin ? readStdinFields(fields, { '--note': '"<text>"' }) : {};
    // The plan is completed from the snapshot read under the lock, never from an earlier one.
    const snapshot = putWorkUnit(
      unit,
      seq,
      (current) => ({
        ...input,
        ...fieldsFromFlags(fields, { ...(current.plan ? { plan: current.plan } : {}), ...input }),
      }),
      target,
    );
    return written(snapshot, context);
  });
}

function requireId(id: string | undefined): string {
  if (id === undefined) throw usage('a unit id is required; farmslot work read lists them');
  return id;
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
  seqFlags(work.command('resolve [id] [resolution] [state]'))
    .description('Close your question (accept, reject or withdraw) and name the next state')
    .action(
      async (
        id: string | undefined,
        resolution: string | undefined,
        state: string | undefined,
        options: SeqOptions,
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
          return written(resolveWorkUnit(unit, seq, resolution, state, target), context);
        });
      },
    );
}

interface VerifyOptions extends RootOptions {
  store?: string;
  repo?: string;
  head?: string;
  runResult?: string;
  requirePass?: boolean;
}

function registerChecks(work: Command): void {
  rootFlags(work.command('check [id-or-file]'))
    .description('Validate one snapshot: a unit id under the root, or the path of a file')
    .action(async (target: string | undefined, options: RootOptions, cmd: Command) => {
      const context: WorkCallContext = { root: options.root };
      await runWorkCommand(cmd, context, () => {
        if (target === undefined) throw usage('a unit id or a snapshot file is required');
        // Any other text is a path, so ./<id> still names a file that looks like an id.
        const snapshot = WORK_ID.test(target)
          ? readWorkUnit(store(options, context).root, target).snapshot
          : parseWorkSnapshot(readNamedFile(target, MAX_SNAPSHOT_BYTES));
        const profiles = ['L0', 'L1', 'D', 'P'];
        return {
          data: { valid: true, snapshot, supportedProfiles: profiles },
          text: `valid\n${describeUnit(snapshot)}\n`,
        };
      });
    });
  rootFlags(work.command('verify [id]'))
    .description("Check a unit's proof: bytes, target and outcome, reported separately")
    .option('--store <dir>', 'Local evidence folder holding bundles/ and blobs/')
    .option('--repo <owner/name>', 'The repository you expect, chosen by you')
    .option('--head <sha>', 'The full commit you expect, for example the current PR head')
    .option('--run-result <file>', 'JSON run result you trust, from the recipe run itself')
    .option('--require-pass', 'Exit 1 unless all three checks hold (verifiedPass is true)')
    .action(async (id: string | undefined, options: VerifyOptions, cmd: Command) => {
      const context: WorkCallContext = { id };
      await runWorkCommand(cmd, context, async () => {
        const { root } = store(options, context);
        const { snapshot } = readWorkUnit(root, requireId(id));
        if ((options.repo === undefined) !== (options.head === undefined))
          throw usage(
            '--repo and --head name one target; give both',
            options.repo === undefined ? { '--repo': '<owner/name>' } : { '--head': '<sha>' },
          );
        const report = verifyWorkProof(
          snapshot.proof,
          await evidenceRegistry(options),
          options.repo && options.head ? { repo: options.repo, revision: options.head } : undefined,
        );
        return {
          data: { id: snapshot.id, seq: snapshot.seq, proof: snapshot.proof ?? null, ...report },
          text: [
            report.summary,
            `  bytes: ${report.byteIntegrity}`,
            `  target: ${report.targetMatch}`,
            `  outcome: ${report.executionOutcome}`,
            ...report.reasons.map((reason) => `  ${reason}`),
            '',
          ].join('\n'),
          exitCode: options.requirePass && !report.verifiedPass ? 1 : 0,
        };
      });
    });
}

async function evidenceRegistry(options: VerifyOptions) {
  if (options.store === undefined) return new Map();
  const { FARMSLOT_EVIDENCE_FORMAT, farmslotEvidenceResolver } =
    await import('@farmslot/agent-runtime/observable-work/farmslot');
  let runResult: unknown;
  if (options.runResult !== undefined) {
    // Strict, because JSON.parse would let a second "runPassed" overrule the first.
    runResult = parseStrictJsonObject(readNamedFile(options.runResult, MAX_SNAPSHOT_BYTES));
  }
  const resolver = farmslotEvidenceResolver({ store: path.resolve(options.store), runResult });
  return new Map([[FARMSLOT_EVIDENCE_FORMAT, resolver]]);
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
  registerChecks(work);
  registerReconcile(work);
}
