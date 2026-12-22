import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { invalid, ObservableWorkError } from './errors.js';
import { ensureDirectory, publishFile, readRegularFile } from './files.js';
import type { GitSubject } from './git-subject.js';
import {
  isJsonObject,
  type JsonObject,
  MAX_SNAPSHOT_BYTES,
  parseStrictJsonObject,
  textIssue,
} from './json.js';
import type { ExecutionOutcome, ProofChecks, ProofResolver, ProofTarget } from './proof.js';

// A proof format for one command a tool ran and captured itself: the evidence is the command, its
// exit status, its output and named files, bound to the commit it ran against. The run result is
// the capturing tool's own record. It says so (`source`), and is never presented as an
// independent verifier's verdict.

export const COMMAND_CAPTURE_FORMAT = 'org.observable-work.command-capture.v1';
/** The unit's own evidence folder: `R/<id>/evidence`, never a path taken from a snapshot. */
export const UNIT_EVIDENCE_DIR = 'evidence';
export const MAX_CAPTURE_BYTES = 40 * 1024 * 1024;
export const MAX_LOG_BYTES = 8 * 1024 * 1024;
export const MAX_ATTACHMENTS = 64;
// The manifest is read by the strict parser, within the same §2.3 limits as a snapshot.
const MAX_MANIFEST_BYTES = MAX_SNAPSHOT_BYTES;
const RUN_RESULT_FILE = 'run-result.json';
const HEX = /^[0-9a-f]{64}$/;
const FULL_REVISION = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const OUTCOME_SOURCES: readonly string[] = ['cli-command-capture', 'external-run-result'];

/** Who established the outcome: the tool that ran the command, or a result the reader named. */
export type CommandOutcomeSource = 'cli-command-capture' | 'external-run-result';

export interface CapturedBlob {
  sha256: string;
  bytes: number;
}

export interface CommandCaptureManifest {
  schema: typeof COMMAND_CAPTURE_FORMAT;
  subject: GitSubject;
  command: { argv: string[] };
  result: { exitCode: number | null; signal: string | null };
  log: CapturedBlob & { truncatedBytes: number };
  attachments: (CapturedBlob & { name: string })[];
  provenance: { source: 'cli-command-capture'; recorder: string };
}

/** Bound to one manifest and subject. `passed` only for exit code 0. */
export interface CommandRunResult {
  digest: string;
  repo: string;
  revision: string;
  exitCode: number | null;
  passed: boolean;
  source: CommandOutcomeSource;
}

export interface CommandCapture {
  subject: GitSubject;
  argv: string[];
  exitCode: number | null;
  signal: string | null;
  log: Buffer;
  truncatedBytes: number;
  attachments: { name: string; bytes: Buffer }[];
  recorder: string;
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Sorted keys at every depth, no whitespace: equal content, equal bytes. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isJsonObject(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

/** The strict reader (json.ts) refuses control characters, so they are refused before writing. */
function checkText(values: readonly string[], what: string): void {
  for (const value of values) {
    const issue = textIssue(value);
    if (issue) throw invalid(`${what} ${JSON.stringify(value)} ${issue}; put it in a script file`);
  }
}

/** What can be refused before the command runs: the command line and the attachment names. */
export function assertCapturable(argv: readonly string[], attachments: readonly string[]): void {
  if (!argv.length || argv[0] === '') throw invalid('name the command to run after --');
  // The manifest holds the command line and the names, so a line too long for it is refused now,
  // before the command can act. The margin covers every other manifest field.
  const names = attachments.map((file) => path.basename(file));
  if (Buffer.byteLength(JSON.stringify([argv, names])) > MAX_MANIFEST_BYTES - 4096)
    throw invalid('the command line and attachment names are too long; put them in a script file');
  if (attachments.length > MAX_ATTACHMENTS) throw invalid(`at most ${MAX_ATTACHMENTS} attachments`);
  checkText(argv, 'the command argument');
  checkText(names, 'the attachment name');
}

export const unitEvidenceStore = (root: string, id: string) =>
  path.join(root, id, UNIT_EVIDENCE_DIR);

function storeBlob(store: string, bytes: Buffer): CapturedBlob {
  const hex = sha256(bytes);
  const directory = path.join(store, 'blobs', 'sha256');
  ensureDirectory(directory);
  // Content-addressed: an existing object with this name already holds these bytes, or verify
  // reports the mismatch. Rewriting it would hide that.
  if (!existsSync(path.join(directory, hex))) publishFile(directory, hex, bytes);
  return { sha256: hex, bytes: bytes.byteLength };
}

/** Blobs first, then the manifest, then the run result. Returns `sha256:<manifest hex>`. */
export function storeCommandCapture(store: string, capture: CommandCapture): string {
  const total = capture.attachments.reduce((sum, file) => sum + file.bytes.byteLength, 0);
  if (capture.attachments.length > MAX_ATTACHMENTS)
    throw invalid(`at most ${MAX_ATTACHMENTS} attachments`);
  if (total + capture.log.byteLength > MAX_CAPTURE_BYTES)
    throw invalid(`the evidence exceeds ${MAX_CAPTURE_BYTES} bytes`);
  checkText(capture.argv, 'the command argument');
  checkText(
    capture.attachments.map((file) => file.name),
    'the attachment name',
  );
  const manifest: CommandCaptureManifest = {
    schema: COMMAND_CAPTURE_FORMAT,
    subject: capture.subject,
    command: { argv: capture.argv },
    result: { exitCode: capture.exitCode, signal: capture.signal },
    log: { ...storeBlob(store, capture.log), truncatedBytes: capture.truncatedBytes },
    attachments: capture.attachments.map((file) => ({
      name: file.name,
      ...storeBlob(store, file.bytes),
    })),
    provenance: { source: 'cli-command-capture', recorder: capture.recorder },
  };
  const bytes = Buffer.from(canonicalJson(manifest));
  if (bytes.byteLength > MAX_MANIFEST_BYTES)
    throw invalid(`the command and attachment names exceed ${MAX_MANIFEST_BYTES} bytes`);
  const hex = sha256(bytes);
  const bundle = path.join(store, 'bundles', hex);
  ensureDirectory(bundle);
  publishFile(bundle, 'bundle.json', bytes);
  const result: CommandRunResult = {
    digest: `sha256:${hex}`,
    repo: capture.subject.repo,
    revision: capture.subject.revision,
    exitCode: capture.exitCode,
    passed: capture.exitCode === 0,
    source: 'cli-command-capture',
  };
  publishFile(bundle, RUN_RESULT_FILE, Buffer.from(canonicalJson(result)));
  return result.digest;
}

/** The bytes, or why there are none. Reasons name the file, never a local path. */
function readStored(directory: string, name: string, limit: number, label: string) {
  try {
    return readRegularFile(directory, name, limit, label) ?? `${label} is missing`;
  } catch (error) {
    // Unreadable or oversized evidence is an unverified result, not a failed command.
    if (error instanceof ObservableWorkError) return error.message;
    throw error;
  }
}

const hasKeys = (value: JsonObject, keys: readonly string[]) =>
  Object.keys(value).sort().join() === [...keys].sort().join();

const isCount = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;

/** A blob reference with exactly `keys`: a digest, a size that is never negative, and `extra`. */
const isBlob = (
  value: unknown,
  extra: readonly string[] = [],
): value is JsonObject & CapturedBlob =>
  isJsonObject(value) &&
  hasKeys(value, ['sha256', 'bytes', ...extra]) &&
  typeof value.sha256 === 'string' &&
  HEX.test(value.sha256) &&
  isCount(value.bytes);

/** Exactly one exit: a code without a signal, or a signal without a code. */
const isExit = (value: unknown) =>
  isJsonObject(value) &&
  hasKeys(value, ['exitCode', 'signal']) &&
  ((Number.isSafeInteger(value.exitCode) && value.signal === null) ||
    (value.exitCode === null && typeof value.signal === 'string' && value.signal !== ''));

function isManifest(value: JsonObject): value is JsonObject & CommandCaptureManifest {
  const { subject, command, result, log, attachments, provenance } = value;
  return (
    hasKeys(value, [
      'schema',
      'subject',
      'command',
      'result',
      'log',
      'attachments',
      'provenance',
    ]) &&
    value.schema === COMMAND_CAPTURE_FORMAT &&
    isJsonObject(subject) &&
    hasKeys(subject, ['repo', 'revision', 'dirty']) &&
    typeof subject.repo === 'string' &&
    subject.repo !== '' &&
    typeof subject.revision === 'string' &&
    FULL_REVISION.test(subject.revision) &&
    typeof subject.dirty === 'boolean' &&
    isJsonObject(command) &&
    hasKeys(command, ['argv']) &&
    Array.isArray(command.argv) &&
    command.argv.length > 0 &&
    command.argv.every((arg) => typeof arg === 'string') &&
    command.argv[0] !== '' &&
    isExit(result) &&
    isBlob(log, ['truncatedBytes']) &&
    isCount(log.truncatedBytes) &&
    Array.isArray(attachments) &&
    attachments.length <= MAX_ATTACHMENTS &&
    attachments.every(
      (file) => isBlob(file, ['name']) && typeof file.name === 'string' && file.name !== '',
    ) &&
    isJsonObject(provenance) &&
    hasKeys(provenance, ['source', 'recorder']) &&
    provenance.source === 'cli-command-capture' &&
    typeof provenance.recorder === 'string'
  );
}

interface Loaded {
  manifest?: CommandCaptureManifest;
  byteIntegrity: ProofChecks['byteIntegrity'];
  reason?: string;
}

function loadManifest(store: string, hex: string): Loaded {
  const bytes = readStored(
    path.join(store, 'bundles', hex),
    'bundle.json',
    MAX_MANIFEST_BYTES,
    'bundle.json',
  );
  if (typeof bytes === 'string') return { byteIntegrity: 'unresolved', reason: bytes };
  if (sha256(bytes) !== hex)
    return { byteIntegrity: 'mismatch', reason: 'bundle.json does not match its digest' };
  let manifest: JsonObject;
  try {
    manifest = parseStrictJsonObject(bytes);
  } catch (error) {
    // The digest matched, so these are the producer's bytes; they are simply not this format.
    if (error instanceof ObservableWorkError)
      return { byteIntegrity: 'unresolved', reason: 'bundle.json is not valid JSON' };
    throw error;
  }
  if (!isManifest(manifest))
    return { byteIntegrity: 'unresolved', reason: `bundle.json is not ${COMMAND_CAPTURE_FORMAT}` };
  // Only canonical bytes are the manifest's identity.
  if (canonicalJson(manifest) !== bytes.toString('utf8'))
    return { byteIntegrity: 'unresolved', reason: 'bundle.json is not canonical' };
  return { byteIntegrity: 'verified', manifest };
}

function checkBlobs(store: string, manifest: CommandCaptureManifest): Loaded {
  const refs = [manifest.log, ...manifest.attachments];
  if (refs.reduce((sum, ref) => sum + ref.bytes, 0) > MAX_CAPTURE_BYTES)
    return { byteIntegrity: 'unresolved', reason: 'the evidence exceeds its budget', manifest };
  const directory = path.join(store, 'blobs', 'sha256');
  for (const ref of refs) {
    const bytes = readStored(directory, ref.sha256, ref.bytes, `blob ${ref.sha256}`);
    if (typeof bytes === 'string') return { byteIntegrity: 'unresolved', reason: bytes, manifest };
    if (bytes.byteLength !== ref.bytes || sha256(bytes) !== ref.sha256)
      return {
        byteIntegrity: 'mismatch',
        reason: `blob ${ref.sha256} does not match its digest`,
        manifest,
      };
  }
  return { byteIntegrity: 'verified', manifest };
}

function compareTarget(manifest: CommandCaptureManifest | undefined, target?: ProofTarget) {
  if (!manifest) return { targetMatch: 'unknown' as const };
  if (!target) return { targetMatch: 'unknown' as const, reason: 'no target was selected' };
  const { subject } = manifest;
  if (subject.repo !== target.repo || subject.revision !== target.revision)
    return {
      targetMatch: 'mismatch' as const,
      reason: `the evidence is for ${subject.repo}@${subject.revision}`,
    };
  if (subject.dirty)
    return {
      targetMatch: 'unknown' as const,
      reason: 'the command ran on uncommitted changes; commit, then prove again',
    };
  return { targetMatch: 'match' as const };
}

const isRunResult = (value: unknown): value is CommandRunResult =>
  isJsonObject(value) &&
  hasKeys(value, ['digest', 'repo', 'revision', 'exitCode', 'passed', 'source']) &&
  ['digest', 'repo', 'revision'].every((key) => typeof value[key] === 'string') &&
  (value.exitCode === null || Number.isSafeInteger(value.exitCode)) &&
  typeof value.passed === 'boolean' &&
  typeof value.source === 'string' &&
  OUTCOME_SOURCES.includes(value.source);

function readOutcome(
  manifest: CommandCaptureManifest | undefined,
  digest: string,
  result: unknown,
  supplied: boolean,
): { executionOutcome: ExecutionOutcome; reason?: string; source?: CommandOutcomeSource } {
  const unverified = (reason: string) => ({ executionOutcome: 'unverified' as const, reason });
  if (result === undefined) return unverified('no run result was recorded');
  if (!isRunResult(result)) return unverified('the run result is not valid');
  // The record names who wrote it. One found beside the bundle can only be the capture's own.
  const { source } = result;
  if (!supplied && source !== 'cli-command-capture')
    return unverified('the stored run result claims another recorder');
  if (!manifest || result.digest !== digest)
    return unverified('the run result is for other evidence');
  if (
    result.repo !== manifest.subject.repo ||
    result.revision !== manifest.subject.revision ||
    result.exitCode !== manifest.result.exitCode
  )
    return unverified('the run result does not match the captured run');
  if (!result.passed || result.exitCode !== 0) {
    const how = manifest.result.signal ?? `exit code ${String(manifest.result.exitCode)}`;
    return { executionOutcome: 'failed', reason: `the command failed (${how})`, source };
  }
  return { executionOutcome: 'passed', source };
}

function storedRunResult(store: string, hex: string): unknown {
  const bytes = readStored(
    path.join(store, 'bundles', hex),
    RUN_RESULT_FILE,
    MAX_MANIFEST_BYTES,
    RUN_RESULT_FILE,
  );
  if (typeof bytes === 'string') return undefined;
  try {
    return parseStrictJsonObject(bytes);
  } catch (error) {
    // An unreadable record is reported as an invalid run result, which keeps the outcome unverified.
    if (error instanceof ObservableWorkError) return null;
    throw error;
  }
}

/** The captured run behind a digest, or undefined when its manifest does not check out. */
export function readCommandCapture(
  store: string,
  digest: string,
): CommandCaptureManifest | undefined {
  return loadManifest(store, digest.slice('sha256:'.length)).manifest;
}

/** One captured file whose bytes match their digest, or undefined. */
export function readCapturedBlob(store: string, ref: CapturedBlob): Buffer | undefined {
  const directory = path.join(store, 'blobs', 'sha256');
  const bytes = readStored(directory, ref.sha256, ref.bytes, `blob ${ref.sha256}`);
  return typeof bytes !== 'string' && sha256(bytes) === ref.sha256 ? bytes : undefined;
}

export interface CommandProofResolverOptions {
  /** Holds `bundles/<hex>/` and `blobs/sha256/<hex>`. */
  store: string;
  /** A run result the reader trusts more than the capturing tool's own record. */
  runResult?: unknown;
}

export function commandCaptureResolver(options: CommandProofResolverOptions): ProofResolver {
  return (digest, target) => {
    const hex = digest.slice('sha256:'.length);
    const loaded = loadManifest(options.store, hex);
    const bytes = loaded.manifest ? checkBlobs(options.store, loaded.manifest) : loaded;
    const subject = compareTarget(loaded.manifest, target);
    const supplied = options.runResult !== undefined;
    const result = supplied ? options.runResult : storedRunResult(options.store, hex);
    const outcome = readOutcome(loaded.manifest, digest, result, supplied);
    return {
      byteIntegrity: bytes.byteIntegrity,
      targetMatch: subject.targetMatch,
      executionOutcome: outcome.executionOutcome,
      ...(outcome.source ? { outcomeSource: outcome.source } : {}),
      reasons: [bytes.reason, subject.reason, outcome.reason].filter(
        (reason) => reason !== undefined,
      ),
    };
  };
}
