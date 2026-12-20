import { spawn } from 'node:child_process';
import path from 'node:path';

import {
  assertCapturable,
  COMMAND_CAPTURE_FORMAT,
  type CommandCapture,
  MAX_CAPTURE_BYTES,
  MAX_LOG_BYTES,
  storeCommandCapture,
  unitEvidenceStore,
} from './command-proof.js';
import { applyEdit } from './edits.js';
import { errnoOf, invalid, ObservableWorkError, refused } from './errors.js';
import { readNamedFile } from './files.js';
import { type GitSubject, readGitSubject } from './git-subject.js';
import type { WorkSnapshot } from './schema.js';
import { mutateWorkUnit, readWorkUnit, type WorkStoreOptions } from './store.js';

// `prove`: run one command, keep what it did as content-addressed evidence beside the unit, then
// point the unit's proof at it under the owner lock (Observable Work Spec v1 §6 write order).

export interface ProveRequest {
  argv: string[];
  /** The worktree the command runs in; its HEAD is the subject. */
  cwd: string;
  /** Files the command produced, kept as evidence by their base name. */
  attach?: string[];
  /** The tool name recorded as the capturing recorder. */
  recorder: string;
  /** Each chunk of output as it arrives, for a person watching. */
  onOutput?: (chunk: Buffer) => void;
  env?: NodeJS.ProcessEnv;
}

export interface ProveResult {
  snapshot: WorkSnapshot;
  digest: string;
  store: string;
  exitCode: number | null;
  signal: string | null;
  passed: boolean;
}

interface Ran {
  exitCode: number | null;
  signal: string | null;
  log: Buffer;
  truncatedBytes: number;
}

/** Run argv without a shell; stdout and stderr interleave into one log as they arrive. */
export function runCaptured(
  argv: string[],
  cwd: string,
  onOutput?: (chunk: Buffer) => void,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Ran> {
  const [command, ...args] = argv;
  if (!command) return Promise.reject(invalid('name the command to run after --'));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let kept = 0;
    let truncatedBytes = 0;
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const take = (chunk: Buffer) => {
      onOutput?.(chunk);
      const room = Math.max(0, MAX_LOG_BYTES - kept);
      if (room < chunk.byteLength) truncatedBytes += chunk.byteLength - room;
      if (room > 0) chunks.push(chunk.subarray(0, room));
      kept += Math.min(room, chunk.byteLength);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (error) =>
      reject(invalid(`Cannot run ${command}: ${errnoOf(error) ?? error.message}`)),
    );
    child.on('close', (exitCode, signal) =>
      resolve({ exitCode, signal, log: Buffer.concat(chunks), truncatedBytes }),
    );
  });
}

/** Read named files within what is left of the capture budget; relative names are from `cwd`. */
function readAttachments(files: readonly string[], cwd: string, budget: number) {
  let left = budget;
  return files.map((file) => {
    const bytes = readNamedFile(path.resolve(cwd, file), left);
    left -= bytes.byteLength;
    return { name: path.basename(file), bytes };
  });
}

/**
 * The subject the run can stand for. A command that changed tracked files or moved HEAD did not
 * test exactly the commit it started on, so the subject is marked dirty.
 */
function subjectAfterRun(before: GitSubject, cwd: string, env?: NodeJS.ProcessEnv): GitSubject {
  const after = readGitSubject(cwd, env);
  const moved = after.revision !== before.revision || after.repo !== before.repo;
  return { ...before, dirty: before.dirty || after.dirty || moved };
}

/** Link the stored evidence under the lock; the same evidence again publishes nothing. */
function linkProof(id: string, expectedSeq: number, digest: string, options: WorkStoreOptions) {
  const proof = { format: COMMAND_CAPTURE_FORMAT, digest };
  try {
    return mutateWorkUnit(id, options, (current, at) => {
      if (current.seq !== expectedSeq)
        throw refused(`seq is ${current.seq}, not ${expectedSeq}; the proof was not linked`, {
          id,
          currentSeq: current.seq,
        });
      const same = current.proof?.format === proof.format && current.proof.digest === digest;
      return same ? null : applyEdit(current, { proof }, at);
    }).snapshot;
  } catch (error) {
    // The command already ran: the caller needs the stored evidence, not advice to run it again.
    if (error instanceof ObservableWorkError) error.details.proof = proof;
    throw error;
  }
}

/** A placeholder pointer, to ask the edit rules before the command runs whether a proof fits. */
const PROBE = { format: COMMAND_CAPTURE_FORMAT, digest: `sha256:${'0'.repeat(64)}` };

export async function proveWorkUnit(
  id: string,
  expectedSeq: number,
  request: ProveRequest,
  options: WorkStoreOptions,
): Promise<ProveResult> {
  // Refuse before a possibly long run: the same checks are made again under the lock.
  const { snapshot: current } = readWorkUnit(options.root, id);
  if (current.seq !== expectedSeq)
    throw refused(`seq is ${current.seq}, not ${expectedSeq}; nothing was run or written`, {
      id,
      currentSeq: current.seq,
    });
  applyEdit(current, { proof: { ...PROBE } }, (options.now ?? Date.now)());
  assertCapturable(request.argv, request.attach ?? []);
  const before = readGitSubject(request.cwd, request.env);
  const ran = await runCaptured(request.argv, request.cwd, request.onOutput, request.env);
  const budget = MAX_CAPTURE_BYTES - ran.log.byteLength;
  const capture: CommandCapture = {
    subject: subjectAfterRun(before, request.cwd, request.env),
    argv: request.argv,
    ...ran,
    attachments: readAttachments(request.attach ?? [], request.cwd, budget),
    recorder: request.recorder,
  };
  const store = unitEvidenceStore(options.root, id);
  const digest = storeCommandCapture(store, capture);
  const snapshot = linkProof(id, expectedSeq, digest, options);
  return {
    snapshot,
    digest,
    store,
    exitCode: ran.exitCode,
    signal: ran.signal,
    passed: ran.exitCode === 0,
  };
}
