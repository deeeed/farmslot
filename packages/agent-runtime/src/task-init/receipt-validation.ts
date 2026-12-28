// Shape checks for a task's recorded execution receipt and recipe binding.
import {
  isRecord,
  type RecipeConformanceSource,
  type RecipeLibraryRevision,
} from '@farmslot/protocol';

import type {
  TaskExecutionProvenance,
  TaskRecipeBindingIdentity,
  TaskRetainedInput,
} from './execution-provenance.js';

function isRetainedInput(value: unknown): value is TaskRetainedInput {
  return (
    isRecord(value) &&
    typeof value.source === 'string' &&
    typeof value.path === 'string' &&
    typeof value.sha256 === 'string'
  );
}

function isSource(value: unknown): value is RecipeConformanceSource {
  return (
    isRecord(value) &&
    (value.head === null || typeof value.head === 'string') &&
    typeof value.status === 'string' &&
    typeof value.sourceFingerprint === 'string' &&
    (value.dirtyDigest === undefined ||
      value.dirtyDigest === null ||
      typeof value.dirtyDigest === 'string')
  );
}

export function isBindingIdentity(value: unknown): value is TaskRecipeBindingIdentity | null {
  if (value === null) return true;
  return (
    isRecord(value) &&
    typeof value.project === 'string' &&
    typeof value.adapter === 'string' &&
    typeof value.target === 'string' &&
    (value.app === null || typeof value.app === 'string') &&
    (value.domain === null || typeof value.domain === 'string') &&
    isSource(value.provider) &&
    (value.implementation === undefined ||
      (Array.isArray(value.implementation) &&
        value.implementation.every(
          (entry) => isRecord(entry) && typeof entry.name === 'string' && isSource(entry),
        ))) &&
    Array.isArray(value.libraries) &&
    value.libraries.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.name === 'string' &&
        (entry.path === undefined || typeof entry.path === 'string') &&
        isSource(entry),
    ) &&
    Array.isArray(value.configuration) &&
    value.configuration.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.path === 'string' &&
        typeof entry.sourceFingerprint === 'string',
    )
  );
}

function isLibrarySource(value: unknown): value is RecipeLibraryRevision {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.revision === 'string' &&
    typeof value.dirty === 'boolean'
  );
}

export function isReceipt(value: unknown): value is TaskExecutionProvenance {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    typeof value.pin === 'string' &&
    isRecord(value.package) &&
    typeof value.package.name === 'string' &&
    typeof value.package.version === 'string' &&
    isRecord(value.source) &&
    typeof value.source.kind === 'string' &&
    typeof value.source.packageRoot === 'string' &&
    typeof value.resolvedExecutable === 'string' &&
    typeof value.entrySha256 === 'string' &&
    typeof value.packageTreeSha256 === 'string' &&
    typeof value.recordedAt === 'string' &&
    isBindingIdentity(value.bindingIdentity) &&
    (value.librarySources === undefined ||
      (Array.isArray(value.librarySources) && value.librarySources.every(isLibrarySource))) &&
    Array.isArray(value.retainedInputs) &&
    value.retainedInputs.length > 0 &&
    value.retainedInputs.every(isRetainedInput)
  );
}
