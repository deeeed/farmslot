import { spawn } from 'node:child_process';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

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
import type { JsonObject } from './json.js';
import {
  MAX_PROOF_CHECKS,
  serializeWorkSnapshot,
  type WorkProof,
  type WorkProofCheck,
  type WorkSnapshot,
} from './schema.js';
import { detailFields, type WorkDetail } from './steps.js';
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
  /** Name this run as one check of the proof. The earlier checks of the same commit are kept. */
  check?: string;
  /** What the owner says about the proof, beside the captured run. */
  report?: Pick<WorkProof, 'breakPaths' | 'reviewVerdict'>;
  detail?: WorkDetail;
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

/** The proof after a run at `headSha`. What was reported for another commit does not carry over. */
function proofAfter(
  current: WorkProof | undefined,
  digest: string,
  headSha: string,
  check: WorkProofCheck | undefined,
  report: ProveRequest['report'] = {},
): WorkProof {
  const kept = current?.headSha === headSha ? current : undefined;
  const others = (kept?.checks ?? []).filter(({ name }) => name !== check?.name);
  const checks = check ? [...others, check].slice(-MAX_PROOF_CHECKS) : others;
  const breakPaths = report.breakPaths ?? kept?.breakPaths;
  const reviewVerdict = report.reviewVerdict ?? kept?.reviewVerdict;
  return {
    format: COMMAND_CAPTURE_FORMAT,
    digest,
    headSha,
    ...(checks.length ? { checks } : {}),
    ...(breakPaths ? { breakPaths } : {}),
    ...(reviewVerdict ? { reviewVerdict } : {}),
  };
}

function proofFields(
  current: WorkSnapshot,
  digest: string,
  headSha: string,
  request: ProveRequest,
  check?: WorkProofCheck,
): JsonObject {
  return {
    proof: { ...proofAfter(current.proof, digest, headSha, check, request.report) },
    ...detailFields(current, request.detail ?? {}),
  };
}

/** The named check this run settles. A pass on uncommitted changes stands for no commit. */
function checkOf(name: string | undefined, ran: Ran, dirty: boolean): WorkProofCheck | undefined {
  if (name === undefined) return undefined;
  if (ran.exitCode !== 0)
    return { name, status: 'fail', detail: ran.signal ?? `exit code ${String(ran.exitCode)}` };
  return dirty
    ? { name, status: 'warn', detail: 'ran on uncommitted changes' }
    : { name, status: 'pass' };
}

/** Link the stored evidence under the lock; the same evidence again publishes nothing. */
function linkProof(
  id: string,
  expectedSeq: number,
  digest: string,
  options: WorkStoreOptions,
  fieldsFor: (current: WorkSnapshot) => JsonObject,
) {
  try {
    return mutateWorkUnit(id, options, (current, at) => {
      if (current.seq !== expectedSeq)
        throw refused(`seq is ${current.seq}, not ${expectedSeq}; the proof was not linked`, {
          id,
          currentSeq: current.seq,
        });
      const fields = fieldsFor(current);
      const same = Object.entries(fields).every(([key, value]) =>
        isDeepStrictEqual(Object.entries(current).find(([name]) => name === key)?.[1], value),
      );
      return same ? null : applyEdit(current, fields, at);
    }).snapshot;
  } catch (error) {
    // The command already ran: the caller needs the stored evidence, not advice to run it again.
    if (error instanceof ObservableWorkError)
      error.details.proof = { format: COMMAND_CAPTURE_FORMAT, digest };
    throw error;
  }
}

/** A placeholder digest, to ask the edit rules before the command runs whether a proof fits. */
const PROBE = `sha256:${'0'.repeat(64)}`;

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
  assertCapturable(request.argv, request.attach ?? []);
  const before = readGitSubject(request.cwd, request.env);
  // The longest check row this run can end in, so a proof that would not fit is refused now.
  const probe: WorkProofCheck | undefined = request.check
    ? { name: request.check, status: 'warn', detail: 'ran on uncommitted changes' }
    : undefined;
  serializeWorkSnapshot(
    applyEdit(
      current,
      proofFields(current, PROBE, before.revision, request, probe),
      (options.now ?? Date.now)(),
    ),
  );
  const ran = await runCaptured(request.argv, request.cwd, request.onOutput, request.env);
  const budget = MAX_CAPTURE_BYTES - ran.log.byteLength;
  const subject = subjectAfterRun(before, request.cwd, request.env);
  const capture: CommandCapture = {
    subject,
    argv: request.argv,
    ...ran,
    attachments: readAttachments(request.attach ?? [], request.cwd, budget),
    recorder: request.recorder,
  };
  const store = unitEvidenceStore(options.root, id);
  const digest = storeCommandCapture(store, capture);
  const snapshot = linkProof(id, expectedSeq, digest, options, (latest) =>
    proofFields(
      latest,
      digest,
      subject.revision,
      request,
      checkOf(request.check, ran, subject.dirty),
    ),
  );
  return {
    snapshot,
    digest,
    store,
    exitCode: ran.exitCode,
    signal: ran.signal,
    passed: ran.exitCode === 0,
  };
}
