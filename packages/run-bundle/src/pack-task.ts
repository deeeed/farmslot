// ADR-039 Amendment 14: pack a finished skill-only task directory as a `.farmrun`, offline.
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  ACCEPTANCE_PROOF_MODES,
  ACCEPTANCE_VERDICTS,
  canonicalRecipeJson,
  isRecord,
  isRunBundleManifest,
  isSkillOnlyOrigin,
  RECIPE_EVIDENCE_CLASSES,
  type Run,
  RUN_BUNDLE_VERSION,
  type RunBundleEntryMeta,
  type RunBundleManifest,
  type RunBundleRunEntry,
  type RunBundleTranscript,
  type SkillOnlyOrigin,
  validateAcceptanceStatusLedger,
} from '@farmslot/protocol';

import { readTaskGit, type TaskGit } from './pack-task/task-git.js';
import {
  CONFIDENCES,
  DISPOSITIONS,
  OUTCOMES,
  readHandoff,
  readSignal,
  type TaskHandoff,
  taskPrNumber,
  type TaskRecordText,
  taskRecordText,
  type TaskSignal,
} from './pack-task/task-record.js';
import { readTaskTree, type TaskTreeFile } from './pack-task/task-tree.js';
import { readTranscript } from './pack-task/transcript.js';
import { decodeText, isPrivateName, type PackTaskScrubber, refusePack } from './pack-task/types.js';
import { packFarmrunDirectory, writeBundleManifest } from './archive.js';
import { isRunBundleMedia } from './copy-tree.js';
import { uuidFromText } from './deterministic-id.js';
import { sha256File, sha256Text } from './hashing.js';
import { inferArtifactPurpose, outputManifestDigest } from './output-inventory.js';

export type { PackTaskScrubber } from './pack-task/types.js';

/** `manifest.source.farmslotRoot` of a pack: there is no gateway checkout to name. */
const SKILL_ONLY_SOURCE = 'skill-only';
const REQUIRED_FILES = ['TASK.md', 'CHECKLIST.md', 'SIGNAL.json', 'inputs/handoff.json'] as const;
const OPTIONAL_FILES = [
  'artifacts/acceptance-status.json',
  'artifacts/live-cost.json',
  'artifacts/pr-description.md',
  'artifacts/learnings.md',
  'artifacts/review.html',
];

export interface PackTaskRequest {
  taskDir: string;
  /** Default: `<task-dir-name>.farmrun` in the current directory. */
  outputPath?: string;
  /** One runner session file to include. Nothing looks for one. */
  transcriptPath?: string;
  project?: string;
  repo?: string;
  scrubber: PackTaskScrubber;
}

export interface PackTaskResult {
  manifest: RunBundleManifest;
  outputPath: string;
  runId: string;
  missingData: string[];
  /** Images, video and audio copied without a scan. Look at them before sharing the file. */
  unscannedMedia: number;
}

interface PackContext {
  bundleDir: string;
  taskKey: string;
  scrubber: PackTaskScrubber;
  replacePaths: (text: string) => string;
  renamed: readonly { from: string; to: string }[];
  entries: Record<string, RunBundleEntryMeta>;
  missingData: string[];
}

/** Replaces the task directory and the checkout root, in every spelling this machine uses. */
function pathReplacer(taskDirs: readonly string[], repoRoots: readonly string[]) {
  const names = new Map<string, string>();
  const add = (paths: readonly string[], marker: string) => {
    for (const file of paths) {
      names.set(file, marker);
      // macOS reaches /private/tmp and /private/var without the prefix too.
      if (file.startsWith('/private/')) names.set(file.slice('/private'.length), marker);
    }
  };
  add(repoRoots, '<repo>');
  add(taskDirs, '<task>');
  const longestFirst = [...names].sort(([a], [b]) => b.length - a.length);
  const patterns = longestFirst.map(([file, marker]) => ({
    marker,
    // Not a prefix of a longer name: /dev/app is not inside /dev/app-2.
    pattern: new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g'),
  }));
  return (text: string) =>
    patterns.reduce((out, { pattern, marker }) => out.replace(pattern, marker), text);
}

/**
 * A scrubbed text and a scrubbed file name hold different markers, so a path in a text would no
 * longer name its file. Gives each renamed file or directory as the texts spell it, and its name.
 */
function renamedNames(files: readonly TaskTreeFile[], scrubber: PackTaskScrubber) {
  const names = new Map<string, string>();
  for (const { original, relative } of files) {
    const packed = relative.split('/');
    for (const [index, name] of original.split('/').entries()) {
      const to = packed[index]!;
      const from = name === to ? to : scrubber.text(name, 'text').text;
      if (from && from !== to) names.set(from, to);
    }
  }
  return [...names]
    .map(([from, to]) => ({ from, to }))
    .sort((a, b) => b.from.length - a.from.length);
}

function writeEntry({ bundleDir, entries }: PackContext, key: string, content: string): void {
  const target = path.join(bundleDir, key);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
  entries[key] = { sha256: sha256Text(content), bytes: Buffer.byteLength(content), path: key };
}

function scrubText(
  context: PackContext,
  content: string,
  kind: 'json' | 'jsonl' | 'text',
  label: string,
): string {
  const { text, refused } = context.scrubber.text(context.replacePaths(content), kind);
  if (refused === 'duplicate-json-key')
    refusePack(`${label} repeats a key inside one JSON object.`);
  if (refused) refusePack(`${label} matches ${refused}.`);
  return context.renamed.reduce((out, { from, to }) => out.replaceAll(from, to), text);
}

const textKind = (file: string) =>
  file.endsWith('.jsonl') ? 'jsonl' : file.endsWith('.json') ? 'json' : 'text';

/** Writes the scrubbed task tree and returns how many media files were copied as they are. */
function stageTaskFiles(context: PackContext, files: readonly TaskTreeFile[]): number {
  let media = 0;
  for (const { source, relative } of files) {
    const key = `tasks/${context.taskKey}/${relative}`;
    if (isRunBundleMedia(relative)) {
      const target = path.join(context.bundleDir, key);
      mkdirSync(path.dirname(target), { recursive: true });
      cpSync(source, target);
      context.entries[key] = {
        sha256: sha256File(target),
        bytes: statSync(target).size,
        path: key,
      };
      media += 1;
      continue;
    }
    const raw = decodeText(readFileSync(source));
    if (raw === undefined) {
      context.missingData.push(`binary:${relative}`);
      continue;
    }
    const scrubbed = scrubText(context, raw, textKind(relative), relative);
    if (scrubbed !== raw) context.missingData.push(`scrubbed:${relative}`);
    writeEntry(context, key, scrubbed);
  }
  return media;
}

interface TaskInputs {
  handoff: TaskHandoff;
  signal: TaskSignal;
  read(file: string): string | undefined;
}

function readTaskInputs(files: readonly TaskTreeFile[], missingData: string[]): TaskInputs {
  const byPath = new Map(files.map((file) => [file.original, file.source]));
  const read = (file: string) => {
    const source = byPath.get(file);
    if (source === undefined) return undefined;
    return decodeText(readFileSync(source)) ?? refusePack(`${file} is not UTF-8 text.`);
  };
  const required = (file: (typeof REQUIRED_FILES)[number]) => {
    const content = read(file);
    if (!content?.trim()) refusePack(`${file} is missing or empty.`);
    return content;
  };
  for (const file of REQUIRED_FILES) required(file);
  for (const file of OPTIONAL_FILES) if (!byPath.has(file)) missingData.push(`missing:${file}`);
  if (!files.some(({ original }) => original.startsWith('artifacts/recipe-runs/')))
    missingData.push('missing:artifacts/recipe-runs/');
  return {
    handoff: readHandoff(required('inputs/handoff.json')),
    signal: readSignal(required('SIGNAL.json')),
    read,
  };
}

/**
 * Words of the run format, by field. The mapping accepted only these, so a name on this machine
 * that equals one, such as a user called `manual`, must not change them.
 */
const FORMAT_WORDS: Record<string, readonly string[]> = {
  source: ['manual'],
  outcome: OUTCOMES,
  disposition: DISPOSITIONS,
  confidence: CONFIDENCES,
  verdict: ACCEPTANCE_VERDICTS,
  proofMode: ACCEPTANCE_PROOF_MODES,
  evidenceClass: RECIPE_EVIDENCE_CLASSES,
  kind: ['acceptance', 'qa-case', 'qa-check'],
};

/** Scrubs every text value. The keys are the run format's own, so they stay as they are. */
function scrubRecordFields(context: PackContext, fields: TaskRecordText): TaskRecordText {
  const scrubbed: TaskRecordText = JSON.parse(JSON.stringify(fields), (key, value: unknown) =>
    typeof value === 'string' && !FORMAT_WORDS[key]?.includes(value)
      ? scrubText(context, value, 'text', 'the run record')
      : value,
  );
  // The ledger has more format words, such as its recording status.
  if (
    fields.completionAcceptance &&
    validateAcceptanceStatusLedger(scrubbed.completionAcceptance).length
  )
    refusePack('a name on this machine matches a word the acceptance ledger needs.');
  return scrubbed;
}

/** The report the worker named, when it was packed, else the PR description. */
function reportPath(signal: TaskSignal, files: readonly TaskTreeFile[]): string | undefined {
  const evidence = isRecord(signal.raw.evidence) ? signal.raw.evidence : undefined;
  const packed = (original: unknown) => files.find((file) => file.original === original)?.relative;
  return packed(evidence?.reportPath) ?? packed('artifacts/pr-description.md');
}

function buildRun(
  context: PackContext,
  inputs: TaskInputs,
  files: readonly TaskTreeFile[],
  project: string,
  git: TaskGit,
): Run {
  const { handoff, signal, read } = inputs;
  const fields = scrubRecordFields(
    context,
    taskRecordText({
      handoff,
      signal,
      taskMarkdown: read('TASK.md')!,
      liveCost: read('artifacts/live-cost.json'),
      acceptance: read('artifacts/acceptance-status.json'),
      branch: git.branch,
    }),
  );
  const prefix = `tasks/${context.taskKey}/`;
  const artifactManifest = Object.values(context.entries).map((entry) => {
    const file = entry.path.slice(prefix.length);
    const purpose = inferArtifactPurpose(file.replace(/^artifacts\//, ''));
    return { path: file, purpose, sha256: entry.sha256, sizeBytes: entry.bytes };
  });
  const report = reportPath(signal, files);
  const prNumber = taskPrNumber(signal);
  return {
    id: context.taskKey,
    familyId: context.taskKey,
    lane: 'production',
    flowType: handoff.flow,
    status: signal.status,
    project,
    slotId: null,
    taskFile: null,
    steps: [],
    decisions: [],
    ...fields,
    ...(prNumber === undefined ? {} : { prNumber }),
    // Commits join after the scrub, so a name on this machine cannot change them.
    startRef: git.baseSha ? { requestedRef: git.baseSha, resolvedSha: git.baseSha } : null,
    ...(git.headSha ? { finalHead: git.headSha } : {}),
    output: {
      capturedAt: signal.timestamp,
      workerFinished: true,
      artifactManifest,
      manifestDigest: outputManifestDigest(artifactManifest),
      ...(report ? { reportPath: report } : {}),
    },
    createdAt: handoff.startedAt,
    startedAt: handoff.startedAt,
    updatedAt: signal.timestamp,
    completedAt: signal.timestamp,
  };
}

function stageTranscript(context: PackContext, file: string): RunBundleTranscript {
  const transcript = readTranscript(file, context.scrubber, context.replacePaths);
  const key = `transcripts/${context.taskKey}/${transcript.sessionKey}.jsonl`;
  writeEntry(context, key, transcript.text);
  return { path: key, runner: transcript.runner, sessionKey: transcript.sessionKey };
}

function projectName(request: PackTaskRequest, handoff: TaskHandoff): string {
  const project = request.project ?? handoff.project;
  if (!project) refusePack('the handoff names no project. Pass --project <name>.');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(project)) refusePack('the project name is not valid.');
  if (isPrivateName(request.scrubber, project))
    refusePack('the project name holds a private name of this machine. Pass --project <name>.');
  return project;
}

function skillOnlyOrigin(
  request: PackTaskRequest,
  handoff: TaskHandoff,
  git: TaskGit,
): SkillOnlyOrigin {
  const { attemptId } = handoff;
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(attemptId) || isPrivateName(request.scrubber, attemptId))
    refusePack('inputs/handoff.json has no valid attemptId.');
  const origin: SkillOnlyOrigin = {
    kind: 'skill-only',
    attemptId,
    repo: request.repo ?? handoff.repo ?? null,
    baseSha: git.baseSha,
    headSha: git.headSha,
  };
  if (!isSkillOnlyOrigin(origin) || (origin.repo && request.scrubber.name(origin.repo).refused))
    refusePack('the repository must be <owner/repo>.');
  return origin;
}

function outputFile(request: PackTaskRequest, taskDir: string): string {
  const output = path.resolve(request.outputPath ?? `${path.basename(taskDir)}.farmrun`);
  mkdirSync(path.dirname(output), { recursive: true });
  const file = path.join(realpathSync(path.dirname(output)), path.basename(output));
  // The archive would become an input of the next pack.
  if (file.startsWith(`${taskDir}${path.sep}`))
    refusePack('the output path is inside the task directory. Pass -o <path> outside it.');
  return file;
}

/** The archive appears under its own name only once it is complete. */
function writeArchive(bundleDir: string, output: string): void {
  const partial = `${output}.partial-${randomUUID().slice(0, 8)}`;
  try {
    packFarmrunDirectory(bundleDir, partial, { anonymous: true });
    renameSync(partial, output);
  } finally {
    rmSync(partial, { force: true });
  }
}

/** The id covers every packed byte and the run entry, not the pack time. */
function skillOnlyBundleId(
  entries: Record<string, RunBundleEntryMeta>,
  entry: RunBundleRunEntry,
): string {
  const hashes = Object.values(entries)
    .map(({ path: file, sha256 }) => [file, sha256])
    .sort(([a], [b]) => (a! < b! ? -1 : 1));
  return uuidFromText(`${JSON.stringify(hashes)}\n${canonicalRecipeJson(entry)}`);
}

/** Node's own message quotes the full path, so a failed read or write names only its role. */
function fileSystemRefusal(error: unknown, request: PackTaskRequest): string | undefined {
  if (!(error instanceof Error) || !('syscall' in error) || !('code' in error)) return undefined;
  const file = 'path' in error && typeof error.path === 'string' ? error.path : '';
  const inTask = [path.resolve(request.taskDir), realpathOrSelf(request.taskDir)]
    .map((root) => path.relative(root, file))
    .find((relative) => relative && !relative.startsWith('..') && !path.isAbsolute(relative));
  const role = inTask
    ? inTask
        .split(path.sep)
        .map((name) => request.scrubber.name(name))
        .map(({ text, refused }) => (refused ? '<name>' : text))
        .join('/')
    : request.transcriptPath && path.resolve(request.transcriptPath) === path.resolve(file)
      ? 'the transcript'
      : 'the output or a temporary file';
  return `${String(error.syscall)} failed with ${String(error.code)} on ${role}.`;
}

function realpathOrSelf(directory: string): string {
  return existsSync(directory) ? realpathSync(directory) : path.resolve(directory);
}

export function packTask(request: PackTaskRequest): PackTaskResult {
  try {
    return packTaskDirectory(request);
  } catch (error) {
    const refusal = fileSystemRefusal(error, request);
    if (refusal) refusePack(refusal);
    throw error;
  }
}

function packTaskDirectory(request: PackTaskRequest): PackTaskResult {
  if (!statSync(request.taskDir, { throwIfNoEntry: false })?.isDirectory())
    refusePack('the task directory does not exist.');
  const taskDir = realpathSync(request.taskDir);
  const output = outputFile(request, taskDir);
  const missingData: string[] = [];
  const files = readTaskTree(taskDir, request.scrubber, missingData);
  const inputs = readTaskInputs(files, missingData);
  const { handoff, signal } = inputs;
  const project = projectName(request, handoff);
  const git = readTaskGit(taskDir, signal.timestamp);
  const origin = skillOnlyOrigin(request, handoff, git);
  missingData.push(...git.missingData, ...(origin.repo ? [] : ['repo']));

  const runId = uuidFromText(`skill-only:${handoff.attemptId}`);
  const bundleDir = mkdtempSync(path.join(tmpdir(), 'farmrun-task-'));
  const context: PackContext = {
    bundleDir,
    taskKey: runId,
    scrubber: request.scrubber,
    replacePaths: pathReplacer(
      [taskDir, path.resolve(request.taskDir)],
      git.root ? [git.root] : [],
    ),
    renamed: renamedNames(files, request.scrubber),
    entries: {},
    missingData,
  };
  try {
    const unscannedMedia = stageTaskFiles(context, files);
    const run = buildRun(context, inputs, files, project, git);
    const transcripts = request.transcriptPath
      ? [stageTranscript(context, request.transcriptPath)]
      : undefined;
    const runPath = `runs/${runId}.json`;
    writeEntry(context, runPath, JSON.stringify(run, null, 2));
    const entry: RunBundleRunEntry = {
      originalRunId: runId,
      runPath,
      taskKey: runId,
      origin,
      ...(transcripts ? { transcripts } : {}),
      ...(missingData.length ? { missingData: [...missingData].sort() } : {}),
    };
    const manifest: RunBundleManifest = {
      version: RUN_BUNDLE_VERSION,
      profile: 'reference',
      exportedAt: new Date().toISOString(),
      bundleId: skillOnlyBundleId(context.entries, entry),
      source: { farmslotRoot: SKILL_ONLY_SOURCE, runIds: [runId] },
      remapPolicy: 'remap-ids',
      runs: [entry],
      entries: context.entries,
    };
    if (!isRunBundleManifest(manifest)) throw new Error('Refusing to write an invalid manifest.');
    writeBundleManifest(bundleDir, `${JSON.stringify(manifest, null, 2)}\n`);
    writeArchive(bundleDir, output);
    return {
      manifest,
      outputPath: output,
      runId,
      missingData: entry.missingData ?? [],
      unscannedMedia,
    };
  } finally {
    rmSync(bundleDir, { recursive: true, force: true });
  }
}
