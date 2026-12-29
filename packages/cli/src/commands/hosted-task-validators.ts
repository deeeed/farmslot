// Shape checks for the hosted task request; the grammar itself is in hosted-task-init.ts.
import { isRecord, type WorkerTerminalContractDocument } from '@farmslot/protocol';

export const string = (value: unknown): value is string => typeof value === 'string';
const flag = (value: unknown): value is boolean => typeof value === 'boolean';
export const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(string);
export const optional = (value: unknown, check: (entry: unknown) => boolean) =>
  value === undefined || check(value);
export const stringFields = (value: Record<string, unknown>, keys: readonly string[]) =>
  keys.every((key) => optional(value[key], string));

/** A replay whose run recorded no base declares none; a present base must still be a string. */
export function artifactOnlyReplay(value: unknown): boolean {
  return (
    isRecord(value) &&
    optional(value.base, string) &&
    optional(value.ignoredPaths, strings) &&
    optional(value.uncommittedOutput, flag)
  );
}

export function terminalContract(value: unknown): value is WorkerTerminalContractDocument {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    !string(value.flowType) ||
    typeof value.requireSignal !== 'boolean' ||
    !string(value.resolvedAt) ||
    !['builtin', 'project'].includes(String(value.source)) ||
    !isRecord(value.commands) ||
    !Array.isArray(value.whenPresent) ||
    ![value.unattendedCompletion, value.uncommittedOutput].every((stamp) => optional(stamp, flag))
  )
    return false;
  const commands = value.commands;
  return (
    ['complete', 'no-change', 'blocked'].every((key) => {
      const command = commands[key];
      return isRecord(command) && optional(command.report, string) && strings(command.artifacts);
    }) &&
    value.whenPresent.every(
      (entry) => isRecord(entry) && string(entry.path) && strings(entry.alsoRequire),
    ) &&
    optional(
      value.acceptance,
      (entry) =>
        isRecord(entry) &&
        ['require', 'allowWeak'].every((key) =>
          optional(entry[key], (v) => typeof v === 'boolean'),
        ),
    ) &&
    stringFields(value, ['mode']) &&
    ['claimReviewGate', 'publicationReview'].every((key) =>
      optional(value[key], (entry) => typeof entry === 'boolean'),
    ) &&
    optional(value.acceptanceContractVersion, (entry) => entry === 1) &&
    optional(value.recordedEvidenceContractVersion, (entry) => Number.isInteger(entry)) &&
    optional(
      value.deterministicChecks,
      (entries) =>
        Array.isArray(entries) &&
        entries.every(
          (entry) =>
            isRecord(entry) &&
            string(entry.checklist) &&
            Number.isInteger(entry.stepNumber) &&
            string(entry.reference) &&
            string(entry.command),
        ),
    )
  );
}

export interface SelectedTaskLibraries {
  names: string[];
  /** RECIPE_LIBRARY_PATH entries of the selected libraries the project declares only there. */
  path: string;
}

export function selectedTaskLibraries(value: unknown): value is SelectedTaskLibraries {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => key === 'names' || key === 'path') &&
    strings(value.names) &&
    typeof value.path === 'string'
  );
}

/** Task-document parts a blind review leaves out: the pack addendum and the diff-scope rule. */
export function packDocumentFields(task: Record<string, unknown>): boolean {
  return (
    optional(task.addendum, (entry) => entry === null || string(entry)) &&
    optional(task.diffScopeRule, (entry) => entry === false)
  );
}
