// Debrief of an eval trial, on unless `eval.trial.start` said `postFreezeDebrief: false`, or asked
// for later with `eval.trial.debrief`. It starts only once the
// trial is frozen, its package final and its slot released, reads retained records, and writes one run interview:
// the run, its package and its slot are never touched.
import { AsyncResource } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { resolveDebriefScrubOptions, scrubDebriefText } from '@farmslot/handoff';
import {
  type EvalTrialDebriefResult,
  isTerminalRunStatus,
  primaryRoleForFlow,
  type ResultPackageManifest,
  type Run,
} from '@farmslot/protocol';

import { selectAgentContext } from '../agents/contexts.js';
import { EVAL_WORKER_EVIDENCE_DIR } from '../core/artifact-copy-policy.js';
import { admitDisruptiveStep } from '../core/gateway-drain.js';
import { isGatewayShuttingDown } from '../core/gateway-shutdown.js';
import { ownsRunSlotCleanup, readSlotRow } from '../core/index.js';
import { onStatusCommit } from '../core/state.js';
import { readEvalReviewContribution } from '../evals/judge.js';
import { readResultPackageManifest } from '../evals/package-store.js';
import { callClaudeReadOnly } from '../host-services/claude-read-only.js';
import { readArchivedTranscript, readBoundedFile } from '../runners/debrief-context.js';
import { archiveRefsOf } from '../runners/session-archive.js';
import { getAllRuns, getRun } from '../runs/store.js';

import { buildDebriefPrompt, debriefBody } from './post-freeze-debrief-text.js';
import { runEpisodeDir } from './run-episode.js';
import { buildTranscriptDigest, type TranscriptDigest } from './transcript-digest.js';

/** The subscription alias; the interview records the model the CLI reports. */
const DEBRIEF_MODEL = 'opus';
const TIMEOUT_MS = 10 * 60_000;
const RESUME_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_LEARNINGS_BYTES = 4 * 1024 * 1024;

type Ask = (prompt: string) => Promise<{ text: string; model: string }>;

const askClaude: Ask = async (prompt) => {
  const { text, usage } = await callClaudeReadOnly({
    model: DEBRIEF_MODEL,
    prompt,
    usageRole: 'post-freeze-debrief',
    timeoutMs: TIMEOUT_MS,
  });
  return { text, model: usage.model };
};

export type PostFreezeDebriefResult =
  | { status: 'recorded'; file: string }
  | { status: 'waiting'; slotId: string }
  | { status: 'failed'; reason: string }
  | { status: 'skipped'; reason: string };

interface DebriefSubject {
  run: Run;
  candidate: ResultPackageManifest;
  /** Changes when the trial is replayed or its output or package is replaced. */
  identity: string;
}

async function slotReleased(slotId: string, runId: string): Promise<boolean> {
  const slot = await readSlotRow(slotId);
  return !!slot && !ownsRunSlotCleanup(slot, runId) && slot.handoff_run_id !== runId;
}

type NotDue = Exclude<PostFreezeDebriefResult, { status: 'recorded' }>;

const skipped = (reason: string) => ({ status: 'skipped' as const, reason });

/** An operator's request for one end of a trial, by its identity; `any` takes the current end. */
type Asked = { identity: string } | 'any' | undefined;

/** The frozen end of a trial that wants a debrief, or what it still lacks. */
async function trialEnd(runId: string, asked: Asked): Promise<DebriefSubject | NotDue> {
  const notAsked = skipped('the trial did not ask for a debrief');
  const run = getRun(runId);
  const experiment = run?.engineState?.evalExperiment;
  if (!run || !experiment || !(asked || experiment.postFreezeDebrief)) return notAsked;
  if (!isTerminalRunStatus(run.status)) return skipped(`the run is still ${run.status}`);
  const first = experiment.blind?.firstOutput;
  if (!first) return skipped('the trial has no frozen first output');
  // A judged trial's package becomes final only with the judge's verdict. With `review:false` the
  // final package itself is the trigger, on purpose: such trials are graded outside the gateway,
  // which never sees a verdict first. The debrief reads the package and writes only an interview,
  // so it cannot change the package or a grade recorded later.
  const candidate = await readResultPackageManifest(experiment.packagePath);
  if (candidate.status !== 'final') return skipped('its package is not final');
  const generation = run.engineState?.generation ?? 0;
  const identity = createHash('sha256')
    .update([generation, first.diffSha256, candidate.packageHash].join(':'))
    .digest('hex');
  // A request for an earlier end does not cover a replay that opted out.
  const covered = asked === 'any' || asked?.identity === identity;
  return covered || experiment.postFreezeDebrief ? { run, candidate, identity } : notAsked;
}

/** The trial once it may be debriefed, or what it still lacks. */
async function debriefSubject(runId: string, asked: Asked): Promise<DebriefSubject | NotDue> {
  const end = await trialEnd(runId, asked);
  if ('status' in end) return end;
  const { slotId } = end.run;
  return !slotId || (await slotReleased(slotId, runId)) ? end : { status: 'waiting', slotId };
}

const attemptMarker = (runId: string, identity: string) =>
  path.join(runEpisodeDir(), 'interviews', runId, `.post-freeze-debrief-${identity.slice(0, 16)}`);

/** Claims the single provider call of one end of the trial; false when it was already made. */
async function claimAttempt(marker: string): Promise<boolean> {
  await mkdir(path.dirname(marker), { recursive: true });
  try {
    await (await open(marker, 'wx')).close();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

const ATTEMPTED = skipped('its debrief was already attempted');

const FAILED_MARK = 'failed: ';
const MAX_REASON_CHARS = 300;

/** A failure that would repeat on the same frozen evidence, so it ends the debrief. */
class DebriefFailure extends Error {}

/** The failure as an operator may read it: one short line that cleared redaction. */
function failureReason(error: unknown): string {
  const line = (error as Error).message.replace(/\s+/gu, ' ').trim();
  const clean = redact(line)?.slice(0, MAX_REASON_CHARS).trim();
  return clean || 'The debrief failed and its error text did not clear redaction.';
}

/** What an earlier attempt left: its interview, its failure, or only that it was made. */
async function attemptOutcome(
  marker: string,
): Promise<Exclude<PostFreezeDebriefResult, { status: 'waiting' }> | undefined> {
  if (!existsSync(marker)) return undefined;
  const file = (await readFile(marker, 'utf8')).trim();
  if (file.startsWith(FAILED_MARK))
    return { status: 'failed', reason: file.slice(FAILED_MARK.length) };
  return file ? { status: 'recorded', file } : ATTEMPTED;
}

/** Every retained session of the trial's worker. */
async function workerTranscripts(run: Run): Promise<string[]> {
  const context = selectAgentContext(run, { role: primaryRoleForFlow(run.flowType) });
  const archives = archiveRefsOf(
    context?.runnerSessionArchives,
    context?.runnerSessionArchive,
  ).filter(({ status }) => status === 'captured');
  if (!context || !archives.length) throw new Error('No worker transcript was retained.');
  const transcripts: string[] = [];
  for (const archive of archives)
    transcripts.push(await readArchivedTranscript(run.id, context.id, archive));
  return transcripts;
}

/** The worker's own learnings as frozen; the judge writes to the original path afterwards. */
async function readLearnings(run: Run, candidate: ResultPackageManifest): Promise<string> {
  const entry = candidate.validationEvidence.find(
    ({ path: file }) => file === `artifacts/${EVAL_WORKER_EVIDENCE_DIR}/learnings.md`,
  );
  if (!entry || !run.taskFile) return '';
  let bytes: Buffer;
  try {
    const taskDir = await realpath(path.dirname(run.taskFile));
    const file = path.join(taskDir, entry.path);
    if ((await realpath(file)) !== file)
      throw new DebriefFailure('The frozen worker learnings moved.');
    bytes = await readBoundedFile(file, MAX_LEARNINGS_BYTES);
  } catch (error) {
    // Learnings are optional evidence, and retention may already have removed the task directory.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
  if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256)
    throw new DebriefFailure('The frozen worker learnings changed.');
  return bytes.toString('utf8');
}

function redact(text: string): string | undefined {
  return scrubDebriefText(text, {
    scrub: resolveDebriefScrubOptions(),
    tokens: { home: homedir(), farmslotHome: process.env.FARMSLOT_HOME },
  });
}

function scrub(text: string, part: 'prompt' | 'answer'): string {
  const clean = redact(text);
  if (clean === undefined) throw new DebriefFailure(`The debrief ${part} did not clear redaction.`);
  return clean;
}

/**
 * Debriefs one trial, or says why it is not due. Throws when a due debrief fails; a failure that
 * would repeat, or one after the provider call, is recorded first and is the trial's outcome.
 */
export async function runPostFreezeDebrief(
  runId: string,
  { ask = askClaude, asked }: { ask?: Ask; asked?: Asked } = {},
): Promise<PostFreezeDebriefResult> {
  const subject = await debriefSubject(runId, asked);
  if ('status' in subject) return subject;
  const marker = attemptMarker(runId, subject.identity);
  const earlier = await attemptOutcome(marker);
  if (earlier) return earlier.status === 'failed' ? earlier : ATTEMPTED;
  let input: DebriefInput;
  try {
    input = await debriefInput(subject);
  } catch (error) {
    if (error instanceof DebriefFailure && (await claimAttempt(marker)))
      await recordFailure(marker, error);
    throw error;
  }
  // The call cannot be repeated, so a restart waits for it and a drain holds one not made yet.
  const settled = await admitDisruptiveStep({
    runId,
    step: 'debrief',
    stillWanted: () => !isGatewayShuttingDown(),
  });
  if (!settled) return skipped('the gateway is shutting down');
  try {
    if (!(await claimAttempt(marker))) return ATTEMPTED;
    return await askForDebrief(subject, input, marker, ask, asked);
  } finally {
    settled();
  }
}

const recordFailure = (marker: string, error: unknown) =>
  writeFile(marker, `${FAILED_MARK}${failureReason(error)}`);

interface DebriefInput {
  digest: TranscriptDigest;
  prompt: string;
}

/** The redacted prompt, from the trial's frozen records. */
async function debriefInput({ run, candidate }: DebriefSubject): Promise<DebriefInput> {
  const digest = buildTranscriptDigest(await workerTranscripts(run));
  if (!digest.text) throw new DebriefFailure('The worker transcript has no readable conversation.');
  // Verifying a supplied answer pins its bundle on the run it is given; the stored run stays as it is.
  const { diffText } = await readEvalReviewContribution(structuredClone(run));
  const learnings = await readLearnings(run, candidate);
  const prompt = buildDebriefPrompt({ run, candidate, patch: diffText, learnings, digest });
  return { digest, prompt: scrub(prompt, 'prompt') };
}

/** Makes the single provider call of a claimed attempt and stores its answer or its failure. */
async function askForDebrief(
  { run, candidate, identity }: DebriefSubject,
  { digest, prompt }: DebriefInput,
  marker: string,
  ask: Ask,
  asked: Asked,
): Promise<PostFreezeDebriefResult> {
  const runId = run.id;
  const sameEnd = (latest: DebriefSubject | NotDue) =>
    !('status' in latest) && latest.identity === identity;
  const reopened = skipped('the trial was reopened');
  const { runInterviewRecord } = await import('../methods/run/traces.js');
  try {
    // A replay can take the trial back during the reads above. It gets its own attempt.
    if (!sameEnd(await debriefSubject(runId, asked))) {
      await rm(marker, { force: true });
      return reopened;
    }
  } catch (error) {
    // Nothing was asked yet, so a later request may still try.
    await rm(marker, { force: true });
    throw error;
  }
  try {
    const answer = await ask(prompt);
    // The call is made, so the marker stays. Only a replay voids the answer: storing it needs no slot.
    if (!sameEnd(await trialEnd(runId, asked))) return reopened;
    const header = [
      '---',
      'schema: farmslot-post-freeze-debrief-v1',
      `model: ${answer.model}`,
      // Names the end of the trial it describes, should a replay start while it is stored.
      `generation: ${run.engineState?.generation ?? 0}`,
      `packageHash: ${candidate.packageHash}`,
      `sourceDigestBytes: ${digest.sourceBytes}`,
      `truncated: ${digest.truncated}`,
      `clippedBlocks: ${digest.clippedBlocks}`,
      `unreadableLines: ${digest.unreadableLines}`,
      '---',
    ].join('\n');
    const { file } = await runInterviewRecord({
      runId,
      kind: 'debrief',
      text: `${header}\n\n${debriefBody(scrub(answer.text.trim(), 'answer'))}`,
    });
    await writeFile(marker, file);
    return { status: 'recorded', file };
  } catch (error) {
    await recordFailure(marker, error);
    throw error;
  }
}

/** Queued trials, each with the operator's request for it, if any. */
const requested = new Map<string, Asked>();
/** Trials due but for their slot, re-checked when the slot status is next written. */
const waiting = new Map<string, { slotId: string; asked: Asked }>();
let watchingSlots = false;
let queue: Promise<void> = Promise.resolve();
/**
 * The module's own async scope. A debrief outlives the request that ended the trial, so it must
 * not inherit that request's cancellation or its usage recorder, which writes to the run.
 */
const detached = new AsyncResource('PostFreezeDebrief');

/** Never rejects: a trial whose slot cannot be read keeps waiting for the next status write. */
async function requestReleased(): Promise<void> {
  for (const [runId, { slotId, asked }] of waiting) {
    try {
      if (!(await slotReleased(slotId, runId)) || !waiting.delete(runId)) continue;
      void requestPostFreezeDebrief(runId, asked);
    } catch (error) {
      console.error(
        `[post-freeze-debrief] ${runId} slot check failed: ${(error as Error).message}`,
      );
    }
  }
}

function waitForRelease(runId: string, slotId: string, asked: Asked): void {
  waiting.set(runId, { slotId, asked });
  if (watchingSlots) return;
  watchingSlots = true;
  onStatusCommit(() => {
    if (waiting.size) void requestReleased();
  });
}

function describe(result: PostFreezeDebriefResult): string {
  if (result.status === 'recorded') return `recorded ${result.file}`;
  if (result.status === 'waiting') return `waiting for ${result.slotId} to be released`;
  return `${result.status}, ${result.reason}`;
}

async function settle(runId: string): Promise<void> {
  const asked = requested.get(runId);
  // From here a new request is for a later end of the trial and must queue its own pass.
  requested.delete(runId);
  try {
    const result = await runPostFreezeDebrief(runId, { asked });
    if (result.status === 'waiting') waitForRelease(runId, result.slotId, asked);
    console.log(`[post-freeze-debrief] ${runId}: ${describe(result)}`);
  } catch (error) {
    // The trial's grade and slot are already settled and stay as they are.
    console.error(`[post-freeze-debrief] ${runId} failed: ${(error as Error).message}`);
  }
  // The release may have landed between the slot check and the wait.
  if (waiting.has(runId)) await requestReleased();
}

/** Queues a debrief behind the caller, one at a time; its failure is logged and changes nothing. */
export function requestPostFreezeDebrief(runId: string, asked?: Asked): Promise<void> {
  const queued = requested.has(runId);
  // An operator's request joins a queued automatic one, which could otherwise be skipped.
  requested.set(runId, asked ?? requested.get(runId));
  if (queued) return queue;
  return detached.runInAsyncScope(() => {
    queue = queue.then(() => settle(runId));
    return queue;
  });
}

/**
 * Queues the debrief an operator asked for, or says what there is instead. Evidence is checked
 * first, so a trial that can no longer be debriefed is refused here and not only in the log.
 */
export async function startTrialDebrief(runId: string): Promise<EvalTrialDebriefResult> {
  const subject = await debriefSubject(runId, 'any');
  if ('status' in subject) return { runId, ...subject };
  const outcome = await attemptOutcome(attemptMarker(runId, subject.identity));
  if (outcome) return { runId, ...outcome };
  await workerTranscripts(subject.run);
  void requestPostFreezeDebrief(runId, { identity: subject.identity });
  return { runId, status: 'queued' };
}

/** Queues recent debriefs that a restart interrupted before their provider call. */
export function resumePostFreezeDebriefs(now = Date.now()): void {
  for (const run of getAllRuns())
    if (
      run.engineState?.evalExperiment?.postFreezeDebrief &&
      isTerminalRunStatus(run.status) &&
      now - Date.parse(run.completedAt ?? run.updatedAt) < RESUME_WINDOW_MS
    )
      void requestPostFreezeDebrief(run.id);
}
