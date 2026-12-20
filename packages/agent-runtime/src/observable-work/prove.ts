import { spawn } from 'node:child_process';
import path from 'node:path';

import {
  COMMAND_CAPTURE_FORMAT,
  type CommandCapture,
  MAX_CAPTURE_BYTES,
  MAX_LOG_BYTES,
  storeCommandCapture,
  unitEvidenceStore,
} from './command-proof.js';
import { applyEdit } from './edits.js';
import { errnoOf, invalid, refused } from './errors.js';
import { readNamedFile } from './files.js';
import { readGitSubject } from './git-subject.js';
import type { WorkSnapshot } from './schema.js';
import { putWorkUnit, readWorkUnit, type WorkStoreOptions } from './store.js';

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

function readAttachments(files: readonly string[]) {
  return files.map((file) => ({
    name: path.basename(file),
    bytes: readNamedFile(file, MAX_CAPTURE_BYTES),
  }));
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
  const subject = readGitSubject(request.cwd, request.env);
  const ran = await runCaptured(request.argv, request.cwd, request.onOutput, request.env);
  const capture: CommandCapture = {
    subject,
    argv: request.argv,
    ...ran,
    attachments: readAttachments(request.attach ?? []),
    recorder: request.recorder,
  };
  const store = unitEvidenceStore(options.root, id);
  const digest = storeCommandCapture(store, capture);
  const proof = { format: COMMAND_CAPTURE_FORMAT, digest };
  // The same evidence twice is the same bundle: the unit already points at it.
  const same = current.proof?.format === proof.format && current.proof.digest === digest;
  const snapshot = same ? current : putWorkUnit(id, expectedSeq, { proof }, options);
  return {
    snapshot,
    digest,
    store,
    exitCode: ran.exitCode,
    signal: ran.signal,
    passed: ran.exitCode === 0,
  };
}
