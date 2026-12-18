import type { SourceDeclaration, SourceLock, SourcePin, SourceSelectionKind } from './contracts.js';
import { isSourceCommitId } from './validation.js';

/**
 * `branch`/`main` select a pushed ref. `commit` selects an exact upstream commit by `ref`.
 * `local-patch` selects `baseCommit` plus a patch identified by `patchSha256`; `patchContent`
 * travels only on run-creation ingress and is stripped before any durable record.
 */
export interface SourceSelection {
  sourceId: string;
  selection: SourceSelectionKind;
  ref?: string;
  baseCommit?: string;
  patchSha256?: string;
  patchContent?: string;
  label?: string;
}

/** Exact commits and local patches never escape one run. */
export function sourceSelectionRequiresRunScope(selection: Pick<SourceSelection, 'selection'>) {
  return selection.selection === 'commit' || selection.selection === 'local-patch';
}

/** Compact operator label shared by dispatch, run and CLI views. */
export function sourceSelectionLabel(
  selection: Pick<SourceSelection, 'selection' | 'ref' | 'baseCommit' | 'patchSha256'>,
): string {
  if (selection.selection === 'main') return 'main';
  if (selection.selection === 'commit') return `commit:${(selection.ref ?? '').slice(0, 8)}`;
  if (selection.selection === 'local-patch')
    return `local-patch:${(selection.patchSha256 ?? '').slice(0, 12)}@${(selection.baseCommit ?? '').slice(0, 8)}`;
  return selection.ref?.replace(/^refs\/heads\//, '') ?? 'branch';
}

/** Durable form: patch content never enters a pin, lock, queue item or run record. */
export function stripSourcePatchContent<T extends SourceSelection>(
  selection: T,
): Omit<T, 'patchContent'> {
  const { patchContent: _content, ...durable } = selection;
  return durable;
}

export interface SourcePinTarget {
  scope: SourcePin['scope'];
  targetId: string;
}

export interface SourceEffectiveSelection {
  sourceId: string;
  declaredRef: string;
  effectiveRef: string;
  scope: SourcePin['scope'];
  pin?: SourcePin;
  shadowedPins: SourcePin[];
}

/** Branch syntax is portable; the gateway must also verify it exists upstream. */
export function isSourceBranchRef(ref: string): boolean {
  const branch = ref.replace(/^refs\/heads\//, '');
  return (
    /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(branch) &&
    !/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(branch) &&
    !branch.includes('..') &&
    !branch.includes('//') &&
    !branch.endsWith('/') &&
    !branch.endsWith('.') &&
    !branch.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock')) &&
    !ref.startsWith('refs/tags/')
  );
}

const SELECTION_FIELDS: Record<SourceSelectionKind, string[]> = {
  branch: ['ref'],
  main: ['ref'],
  commit: ['ref'],
  'local-patch': ['baseCommit', 'patchSha256', 'patchContent', 'label'],
};

/** Exact commit and local patch identities; patch content is checked only when present. */
function exactSelectionErrors(selected: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const commit = (value: unknown) => typeof value === 'string' && isSourceCommitId(value);
  if (selected.selection === 'commit' && !commit(selected.ref))
    errors.push('Select a full 40- or 64-character hex commit.');
  if (selected.selection !== 'local-patch') return errors;
  if (!commit(selected.baseCommit))
    errors.push('A local patch requires a full 40- or 64-character hex base commit.');
  if (typeof selected.patchSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(selected.patchSha256))
    errors.push('A local patch requires its lowercase hex SHA-256 digest.');
  if (
    selected.label !== undefined &&
    (typeof selected.label !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(selected.label))
  )
    errors.push('A local patch label is a short name, not a path.');
  // Bytes are validated with their digest by `validateSourcePatch` at run-creation ingress.
  if (selected.patchContent !== undefined && typeof selected.patchContent !== 'string')
    errors.push('A local patch requires unified diff text.');
  return errors;
}

/**
 * Where a selection is accepted. `scope` is the pin scope it would create (run creation is `run`).
 * Local patches are refused unless the caller is direct run creation or the authority's seal
 * ingress, so queues and other persisted requests can never hold patch bytes.
 */
export interface SourceSelectionPolicy {
  scope?: SourcePin['scope'];
  allowLocalPatch?: boolean;
}

function selectionPolicyErrors(
  kind: SourceSelectionKind,
  { scope = 'run', allowLocalPatch = false }: SourceSelectionPolicy,
): string[] {
  if (!Object.hasOwn(SELECTION_FIELDS, String(kind)))
    return ['Selection must be a pushed branch, main, an exact commit or a local patch.'];
  if (sourceSelectionRequiresRunScope({ selection: kind }) && scope !== 'run')
    return ['Exact commits and local patches can only be selected for one run.'];
  if (kind === 'local-patch' && !allowLocalPatch)
    return ['Local patches are accepted only by direct run creation, never by queued requests.'];
  return [];
}

/**
 * Patch content is optional so durable (stripped) selections validate too. Its bytes, digest and
 * per-run total are checked at run-creation ingress (`validateSourcePatch` and
 * `validateSourcePatchAggregate`), which keeps patch parsing out of client bundles.
 */
export function validateSourceSelection(
  value: unknown,
  declarations?: readonly Pick<SourceDeclaration, 'id'>[],
  policy: SourceSelectionPolicy = {},
): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return ['Select a declared source and a pushed branch or main.'];
  const selected = value as Record<string, unknown>;
  const errors: string[] = [];
  if (
    typeof selected.sourceId !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(selected.sourceId)
  )
    errors.push('Select a valid source ID.');
  if (declarations && !declarations.some((source) => source.id === selected.sourceId))
    errors.push('The source is not declared in this farm.');
  const kind = selected.selection as SourceSelectionKind;
  errors.push(...selectionPolicyErrors(kind, policy));
  errors.push(...exactSelectionErrors(selected));
  if (
    selected.selection === 'branch' &&
    (typeof selected.ref !== 'string' || !isSourceBranchRef(selected.ref))
  )
    errors.push('Select a pushed branch, without local paths, tags or commit-only refs.');
  if (selected.selection === 'main' && selected.ref !== undefined && selected.ref !== 'main')
    errors.push('Returning to main cannot select another ref.');
  const fields = ['sourceId', 'selection', ...(SELECTION_FIELDS[kind] ?? ['ref'])];
  if (Object.keys(selected).some((key) => !fields.includes(key)))
    errors.push('Source selections contain unsupported fields.');
  return errors;
}

export function validateSourceSelections(
  value: unknown,
  declarations?: readonly Pick<SourceDeclaration, 'id'>[],
  policy: SourceSelectionPolicy = {},
): string[] {
  if (!Array.isArray(value)) return ['Source selections must be an array.'];
  const errors = value.flatMap((selection) =>
    validateSourceSelection(selection, declarations, policy),
  );
  const ids = value.map((selection) => selection?.sourceId);
  if (new Set(ids).size !== ids.length) errors.push('Select each declared source once.');
  return errors;
}

/** One precedence calculation serves authority locks and all client projections. */
export function selectEffectiveSource(
  source: SourceDeclaration,
  pins: readonly SourcePin[],
  context: Pick<SourceLock['context'], 'runId' | 'nodeId'> = {},
): SourceEffectiveSelection {
  const rank = (pin: SourcePin): number =>
    pin.scope === 'run' && pin.targetId === context.runId
      ? 3
      : pin.scope === 'node' && pin.targetId === context.nodeId
        ? 2
        : pin.scope === 'farm'
          ? 1
          : 0;
  const applicable = pins
    .filter((pin) => pin.sourceId === source.id && rank(pin) > 0)
    .sort((a, b) => rank(b) - rank(a));
  const pin = applicable[0];
  return {
    sourceId: source.id,
    declaredRef: source.ref ?? 'main',
    effectiveRef: pin?.ref ?? source.ref ?? 'main',
    scope: pin?.scope ?? 'farm',
    ...(pin ? { pin: structuredClone(pin) } : {}),
    shadowedPins: structuredClone(applicable.slice(1)),
  };
}
