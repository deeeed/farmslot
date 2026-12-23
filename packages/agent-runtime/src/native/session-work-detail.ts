// Builds what `native.session.work.read` returns: one unit in full, its captured run, the session's
// other units and the worktree's Git facts. Strictly read-only, and every text passes the display scrubber.
import {
  NATIVE_SESSION_WORK_ARTIFACT_IMAGE_BYTES,
  NATIVE_SESSION_WORK_ARTIFACT_TEXT_BYTES,
  type NativeSessionWorkArtifact,
  type NativeSessionWorkArtifactRef,
  type NativeSessionWorkAsk,
  type NativeSessionWorkDetail,
  type NativeSessionWorkGit,
  type NativeSessionWorkProof,
  type NativeSessionWorkReadParams,
  type NativeSessionWorkReadResult,
  type NativeSessionWorkRun,
  type NativeSessionWorkStepDetail,
} from '@farmslot/protocol';

import {
  COMMAND_CAPTURE_FORMAT,
  type CommandCaptureManifest,
  questionRevision,
  readCapturedBlob,
  readCommandCapture,
  unitEvidenceStore,
  type WorkSnapshot,
} from '../observable-work/index.js';

import { WorktreeGitCache } from './session-work-git.js';
import {
  displayBlock,
  displayText,
  type ShownUnit,
  type WorktreeUnits,
} from './session-work-unit.js';

/** Larger files are named, not read. */
const MAX_PREVIEW_READ = 8 * 1024 * 1024;
const LOG_NAME = 'Output';

const gitCache = new WorktreeGitCache();
const lines = (values: readonly string[], max: number) =>
  values.map((value) => displayText(value, max)).filter(Boolean);

function stepDetails({ steps }: WorkSnapshot, { summary }: ShownUnit) {
  return (steps ?? []).map((step, index): NativeSessionWorkStepDetail => {
    const { id, status, note, startedAt, finishedAt, evidence, files } = step;
    return {
      id,
      status,
      title: summary.steps?.[index]?.title ?? `Step ${index + 1}`,
      ...(note ? { note: displayText(note, 512) } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(finishedAt ? { finishedAt } : {}),
      ...(evidence ? { evidence: lines(evidence, 200) } : {}),
      ...(files ? { files: lines(files, 200) } : {}),
    };
  });
}

/** The unit's questions. One an older writer opened is in `ask` alone. */
function askDetails({ ask, asks = [], at, seq }: WorkSnapshot): NativeSessionWorkAsk[] {
  const open = ask && asks.every(({ status }) => status !== 'open');
  const records = open
    ? [
        ...asks,
        {
          id: `q${questionRevision({ ask, seq })}`,
          status: 'open' as const,
          prompt: ask.text,
          options: ask.choices,
          at: new Date(at).toISOString(),
        },
      ]
    : asks;
  return records.map(({ options, prompt, ...record }) => ({
    ...record,
    prompt: displayText(prompt, 512),
    options: Object.entries(options).map(([key, label]) => ({
      key,
      label: displayText(label, 120),
    })),
    ...(record.status === 'open' && ask?.reply ? { reply: ask.reply } : {}),
  }));
}

function runDetail({
  subject,
  command,
  result,
  log,
  attachments,
}: CommandCaptureManifest): NativeSessionWorkRun {
  return {
    command: displayText(command.argv.join(' '), 400),
    exitCode: result.exitCode,
    ...(result.signal ? { signal: result.signal } : {}),
    headSha: subject.revision,
    dirty: subject.dirty,
    log: { name: LOG_NAME, sha256: log.sha256, bytes: log.bytes },
    attachments: attachments.map(({ name, sha256, bytes }) => ({
      name: displayText(name, 120),
      sha256,
      bytes,
    })),
  };
}

function proofDetail(
  { proof }: WorkSnapshot,
  { report }: ShownUnit,
  capture: CommandCaptureManifest | undefined,
): NativeSessionWorkProof | undefined {
  if (!proof) return undefined;
  const { digest, headSha, checks, breakPaths, reviewVerdict } = proof;
  return {
    digest,
    ...(headSha ? { headSha } : {}),
    byteIntegrity: report?.byteIntegrity ?? 'unresolved',
    targetMatch: report?.targetMatch ?? 'unknown',
    executionOutcome: report?.executionOutcome ?? 'unverified',
    reasons: lines(report?.reasons ?? [], 200),
    ...(capture ? { run: runDetail(capture) } : {}),
    ...(checks
      ? {
          checks: checks.map(({ name, status, detail }) => ({
            name: displayText(name, 120),
            status,
            ...(detail ? { detail: displayText(detail, 200) } : {}),
          })),
        }
      : {}),
    ...(breakPaths ? { breakPaths } : {}),
    ...(reviewVerdict ? { reviewVerdict } : {}),
  };
}

/** Told by its first bytes, never by its name. SVG is text and stays text. */
function imageType(bytes: Buffer): string | undefined {
  const head = bytes.toString('latin1', 0, 12);
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (/^GIF8[79]a/.test(head)) return 'image/gif';
  return /^RIFF[^]{4}WEBP/.test(head) ? 'image/webp' : undefined;
}

function preview(
  store: string,
  { name, sha256, bytes: size }: NativeSessionWorkArtifactRef,
  isLog: boolean,
): NativeSessionWorkArtifact {
  const named = { sha256, name };
  const bytes =
    size <= MAX_PREVIEW_READ ? readCapturedBlob(store, { sha256, bytes: size }) : undefined;
  if (!bytes) return { ...named, kind: 'binary' };
  const mediaType = imageType(bytes);
  if (mediaType && size <= NATIVE_SESSION_WORK_ARTIFACT_IMAGE_BYTES)
    return { ...named, kind: 'image', mediaType, base64: bytes.toString('base64') };
  if (mediaType || bytes.includes(0)) return { ...named, kind: 'binary' };
  // Scrubbed before it is cut, so a cut never leaves half a credential the scrubber cannot see.
  const text = displayBlock(bytes.toString('utf8'));
  const max = NATIVE_SESSION_WORK_ARTIFACT_TEXT_BYTES;
  // A log ends with its result; any other file starts with its point.
  return {
    ...named,
    kind: 'text',
    text: isLog ? text.slice(-max) : text.slice(0, max),
    truncated: text.length > max,
  };
}

/** The worktree's HEAD is no longer the one the proof was checked against. */
const movedSince = ({ summary }: ShownUnit, git: NativeSessionWorkGit | undefined): boolean =>
  Boolean(git && summary.headSha && !git.headSha.startsWith(summary.headSha));

export type WorkReadRequest = Pick<NativeSessionWorkReadParams, 'revision' | 'artifact' | 'unitId'>;

export async function readWorkDetail(
  units: WorktreeUnits,
  since: number,
  recheckTarget: () => Promise<void>,
  { revision = '', artifact, unitId }: WorkReadRequest = {},
): Promise<NativeSessionWorkReadResult> {
  const { root, git: tree } = units.identity;
  const probe = async ({ summary }: ShownUnit) =>
    tree && gitCache.read(tree.topLevel, summary.headSha ?? '', revision);
  const open = async () => (unitId ? units.opened(unitId, since) : units.shown(since));
  let shown = await open();
  if (!shown) {
    const history = units.history(since);
    return { work: null, ...(history.length ? { history } : {}) };
  }
  let git = await probe(shown);
  if (movedSince(shown, git)) {
    // The branch is ahead of the check: judge the proof again before saying anything about it.
    await recheckTarget();
    shown = await open();
    if (!shown) return { work: null };
    git = await probe(shown);
    // It moved once more. The row's next change brings a reading that agrees.
    if (movedSince(shown, git)) git = undefined;
  }
  const { snapshot, summary } = shown;
  const store = unitEvidenceStore(root, snapshot.id);
  const capture =
    snapshot.proof?.format === COMMAND_CAPTURE_FORMAT
      ? readCommandCapture(store, snapshot.proof.digest)
      : undefined;
  const proof = proofDetail(snapshot, shown, capture);
  const work: NativeSessionWorkDetail = {
    summary,
    ...(snapshot.note ? { note: displayText(snapshot.note, 512) } : {}),
    steps: stepDetails(snapshot, shown),
    asks: askDetails(snapshot),
    ...(proof ? { proof } : {}),
    ...(git ? { git } : {}),
  };
  // Only what the current proof names can be read, never a path or another unit's file.
  const refs = proof?.run ? [proof.run.log, ...proof.run.attachments] : [];
  const wanted =
    artifact === undefined ? undefined : refs.find(({ sha256 }) => sha256 === artifact);
  return {
    work,
    history: units.history(since),
    ...(wanted ? { artifact: preview(store, wanted, wanted === refs[0]) } : {}),
  };
}
