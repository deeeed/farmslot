import { statSync } from 'node:fs';

import type { Command } from 'commander';

import {
  readWorkUnit,
  resolveWorkRoot,
  REVIEW_VERDICTS,
  type WorkSnapshot,
  type WorkStoreOptions,
} from '@farmslot/agent-runtime/observable-work';

import { usage, wholeNumber } from './work-input.js';
import {
  describeUnit,
  nextCommand,
  replyCommand,
  teachUsageErrors,
  type WorkCallContext,
} from './work-output.js';

// What every `farmslot work` verb shares: the root, the expected revision and the printed result.

export interface RootOptions {
  root?: string;
  lockTimeout?: string;
}
export interface SeqOptions extends RootOptions {
  ifSeq?: string;
}

export const collect = (value: string, previous: string[] | undefined) => [
  ...(previous ?? []),
  value,
];

export function store(options: RootOptions, context: WorkCallContext): WorkStoreOptions {
  context.root = options.root;
  context.badRoot = true;
  const { path: root, source } = resolveWorkRoot({ root: options.root });
  context.rootPath = root;
  context.badRoot = false;
  context.absentRoot =
    source !== 'git' && !statSync(root, { throwIfNoEntry: false })?.isDirectory();
  return {
    root,
    ...(options.lockTimeout === undefined
      ? {}
      : { lockTimeoutMs: wholeNumber(options.lockTimeout, '--lock-timeout') }),
  };
}

export function expectedSeq(options: SeqOptions, target: WorkStoreOptions, id: string): number {
  if (options.ifSeq !== undefined) return wholeNumber(options.ifSeq, '--if-seq');
  const { seq } = readWorkUnit(target.root, id).snapshot;
  throw usage(`--if-seq is required: name the revision you read (the unit is at seq ${seq})`);
}

export function written(snapshot: WorkSnapshot, context: WorkCallContext) {
  const next = nextCommand(snapshot, context);
  const reply = replyCommand(snapshot, context);
  return {
    data: { snapshot, next, ...(reply ? { replyCommand: reply } : {}) },
    text: `${describeUnit(snapshot)}\nNext: ${next}\n${reply ? `For whoever answers: ${reply}\n` : ''}`,
  };
}

export function rootFlags(command: Command): Command {
  return teachUsageErrors(command).option(
    '--root <dir>',
    'Absolute collection root (default: OBSERVABLE_WORK_ROOT, else one per Git worktree)',
  );
}
export function writeFlags(command: Command): Command {
  return rootFlags(command).option('--lock-timeout <ms>', 'How long to wait for another writer');
}
export function seqFlags(command: Command): Command {
  return writeFlags(command).option('--if-seq <n>', 'The revision you read; a mismatch exits 3');
}

/** What backs up the step in progress, or the one --step names. */
export function detailFlags(command: Command): Command {
  return command
    .option('--evidence <text>', 'A result or link that backs the step up (repeatable)', collect)
    .option('--file <path>', 'A file the step touched (repeatable)', collect);
}
export function proofReportFlags(command: Command): Command {
  return command
    .option('--break-paths <caught/total>', 'Deliberate breaks tried against the proof, like 3/3')
    .option('--review-verdict <verdict>', REVIEW_VERDICTS.join(' | '));
}

export function requireId(id: string | undefined): string {
  if (id === undefined) throw usage('a unit id is required; farmslot work read lists them');
  return id;
}
