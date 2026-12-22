// Observable Work Spec v1 (docs/specs/observable-work-v1.md): the vendor-neutral runtime.
// Farmslot's own mappings live in ./farmslot.ts, behind a separate export.

export {
  canonicalJson,
  COMMAND_CAPTURE_FORMAT,
  type CommandCaptureManifest,
  commandCaptureResolver,
  type CommandOutcomeSource,
  type CommandRunResult,
  readCapturedBlob,
  readCommandCapture,
  unitEvidenceStore,
} from './command-proof.js';
export * from './decisions.js';
export { applyEdit, createSnapshot } from './edits.js';
export * from './errors.js';
export { type PublishIo, readNamedFile } from './files.js';
export * from './git-subject.js';
export * from './json.js';
export { DEFAULT_LOCK_TIMEOUT_MS, type LockStrategy } from './lock.js';
export * from './proof.js';
export * from './prove.js';
export * from './reader.js';
export * from './root.js';
export * from './schema.js';
export { detailFields, type WorkDetail } from './steps.js';
// mutateWorkUnit stays internal: it publishes any valid successor, without the §4 and §9 rules.
export {
  createWorkUnit,
  findWorkUnit,
  newWorkId,
  OWNER_LOCK_FILE,
  putWorkUnit,
  readWorkCollection,
  readWorkUnit,
  replyToWorkUnit,
  resolveWorkUnit,
  SNAPSHOT_FILE,
  type WorkChanges,
  type WorkCollectionEntry,
  type WorkStoreOptions,
  type WorkUnit,
} from './store.js';
export * from './wait.js';
