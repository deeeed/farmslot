import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

import { containsCredentialLiteral, isRecord, type Run } from '@farmslot/protocol';
import { isRunBundleMedia, shouldSkipBundleFilesystemEntry } from '@farmslot/run-bundle';

import { candidateBundleRefs } from '../run-completion/prior-family-proof.js';
import { readRetainedBundleFor } from '../run-completion/retained-artifacts.js';

const names = new Set([
  'qa-scope.json',
  'qa-proof.json',
  'qa-result.json',
  'recipe.json',
  'recipe-coverage.md',
  'learnings.md',
  'report-data.json',
  'qa-suite/suite-scope.json',
  'qa-suite/suite-result.json',
]);
const maxBytes = 2 * 1024 * 1024;
const maxTotal = 16 * 1024 * 1024;

function safeActionPart(part: string): boolean {
  return (
    /^[a-z0-9_@-][a-z0-9_@.+-]*$/i.test(part) &&
    !shouldSkipBundleFilesystemEntry(part.toLowerCase(), true) &&
    !shouldSkipBundleFilesystemEntry(part, false) &&
    !isRunBundleMedia(part) &&
    !/(^|[._-])(inputs?|traces?|logs?|screenshots?|videos?|passwords?|auth|private|id_rsa|id_ed25519|env)([._-]|$)/i.test(
      part,
    )
  );
}

function allowed(name: string): boolean {
  if (names.has(name)) return true;
  return (
    name.startsWith('task-actions/') &&
    name.split('/').every(safeActionPart) &&
    /\.(?:[cm]?[jt]sx?|json|md|sh|bash|py|rb|ya?ml|txt|swift|kt|java|go|rs)$/i.test(name)
  );
}

async function existing(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    // Failed runs often have only a scope.
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return;
    throw error;
  }
}

async function* actionFiles(root: string, relative = 'task-actions'): AsyncGenerator<string> {
  const dir = path.join(root, relative);
  if (!(await existing(dir))?.isDirectory() || (await realpath(dir)) !== dir) return;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!safeActionPart(entry.name)) continue;
    const name = relative + '/' + entry.name;
    if (entry.isDirectory()) yield* actionFiles(root, name);
    else if (entry.isFile() && allowed(name)) yield name;
  }
}

export async function readRegularDraft(root: string, name: string): Promise<string | undefined> {
  const file = path.join(root, name);
  const stat = await existing(file);
  if (
    !stat?.isFile() ||
    stat.nlink !== 1 ||
    stat.size > maxBytes ||
    (await realpath(file)) !== file
  )
    return;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) return;
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(data);
    if (bytesRead === stat.size) return data.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

function documentOf(files: Map<string, string>, name: string) {
  const text = files.get(name);
  if (!text) return;
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch (error) {
    // A partial result from a stopped worker cannot supply metadata.
    if (error instanceof SyntaxError) return;
    throw error;
  }
}

/** Declared suite cases start `not_executed`; a suite result overlays its resolutions. */
function caseOutcomes(files: Map<string, string>) {
  const outcomes = new Map<string, string>();
  const cases = documentOf(files, 'qa-suite/suite-scope.json')?.cases;
  if (Array.isArray(cases))
    for (const row of cases)
      if (isRecord(row) && typeof row.id === 'string') outcomes.set(row.id, 'not_executed');
  const resolutions = documentOf(files, 'qa-suite/suite-result.json')?.resolutions;
  if (Array.isArray(resolutions))
    for (const row of resolutions) {
      if (!isRecord(row) || typeof row.id !== 'string') continue;
      if (row.kind === 'not_executed') outcomes.set(row.id, 'not_executed');
      else if (row.kind === 'verdict' && (row.status === 'pass' || row.status === 'fail'))
        outcomes.set(row.id, row.status);
    }
  return Object.fromEntries(outcomes);
}

/** Layer 1 stage-prior-qa.mjs parity: the digest of the exact qa-proof.json bytes. */
export function proofTextDigest(text: string): string {
  return 'sha256:' + createHash('sha256').update(text).digest('hex');
}

function describe(run: Run, files: Map<string, string>) {
  const scope = documentOf(files, 'qa-scope.json');
  if (!scope) return;
  const headSha = scope.headSha ?? run.qaSource?.headSha;
  const baseSha = scope.baseSha ?? run.qaSource?.baseSha;
  if (
    typeof headSha !== 'string' ||
    typeof baseSha !== 'string' ||
    !(/^[a-f0-9]{40}$/i.test(headSha) && /^[a-f0-9]{40}$/i.test(baseSha)) ||
    (run.qaSource && run.qaSource.headSha !== headSha)
  )
    return;
  const proofText = files.get('qa-proof.json');
  const digest = documentOf(files, 'qa-result.json')?.proofDigest;
  const proofDigest = proofText
    ? proofTextDigest(proofText)
    : typeof digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(digest)
      ? digest
      : undefined;
  const canonical = JSON.stringify([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return {
    headSha,
    baseSha,
    ...(proofDigest ? { proofDigest } : {}),
    draftsDigest: 'sha256:' + createHash('sha256').update(canonical).digest('hex'),
    files,
    priorCaseOutcomes: caseOutcomes(files),
  };
}

async function collect(
  run: Run,
  paths: Iterable<string> | AsyncIterable<string>,
  read: (name: string) => Promise<string | undefined>,
) {
  const files = new Map<string, string>();
  let total = 0;
  for await (const name of paths) {
    if (!allowed(name)) continue;
    const text = await read(name);
    if (
      text === undefined ||
      text.includes('\0') ||
      text.includes('\ufffd') ||
      containsCredentialLiteral(text)
    )
      continue;
    total += Buffer.byteLength(text);
    if (total > maxTotal || files.size >= 512) return;
    files.set(name, text);
  }
  return describe(run, files);
}

export interface UnreadablePriorArtifacts {
  unreadable: { stage: 'open-bundle' | 'read-file'; bundleDigest: string; cause: string };
}

export async function priorArtifacts(run: Run) {
  const refs = candidateBundleRefs(run);
  for (const ref of refs) {
    let stage: UnreadablePriorArtifacts['unreadable']['stage'] = 'open-bundle';
    try {
      // The same snapshot as retainedRunTaskDirectory, with per-file digest verification.
      const bundle = await readRetainedBundleFor(ref, run.id);
      stage = 'read-file';
      const prefix = 'tasks/' + ref.taskKey + '/artifacts/';
      const paths = Object.entries(bundle.manifest.entries)
        .filter(([key, meta]) => key.startsWith(prefix) && meta.bytes <= maxBytes)
        .map(([key]) => key.slice(prefix.length));
      const data = await collect(run, paths, (name) => bundle.readText('artifacts/' + name));
      if (data) return data;
    } catch (error) {
      // Typed refusal, not a missing scope: callers must never fall back to older or live drafts.
      const cause = error instanceof Error ? error.message : String(error);
      const unreadable: UnreadablePriorArtifacts = {
        unreadable: { stage, bundleDigest: ref.bundleDigest, cause },
      };
      return unreadable;
    }
  }
  if (refs.length || !run.taskFile) return;
  const task = path.dirname(run.taskFile);
  if (!(await existing(task))?.isDirectory()) return;
  const root = path.join(await realpath(task), 'artifacts');
  if (!(await existing(root))?.isDirectory()) return;
  async function* paths() {
    yield* names;
    yield* actionFiles(root);
  }
  return collect(run, paths(), (name) => readRegularDraft(root, name));
}
