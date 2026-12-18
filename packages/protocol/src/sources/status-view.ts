import type { SourcesStatusParams, SourcesStatusResult } from '../rpc/sources.js';

import { sourceStatusParamsForTarget } from './client.js';
import type {
  RunSourceStatus,
  SourceDeclaration,
  SourceLock,
  SourceLockEntry,
  SourcePin,
  SourceResolution,
} from './contracts.js';
import {
  type SourceEffectiveSelection,
  type SourcePinTarget,
  type SourceSelection,
  sourceSelectionLabel,
  validateSourceSelection,
  validateSourceSelections,
} from './pins.js';

export type SourceViewAction = 'sync' | 'pin' | 'unpin';

/** Display the age of a retained observation without requesting newer facts. */
export function sourceObservationAge(observedAt: number | undefined, now = Date.now()): string {
  if (observedAt === undefined) return 'age unknown';
  const seconds = Math.floor(Math.max(0, now - observedAt) / 1000);
  if (seconds < 60) return `${seconds}s old`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m old`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h old` : `${Math.floor(hours / 24)}d old`;
}
export const SOURCE_VIEW_ACTION_LABELS: Record<SourceViewAction, string> = {
  sync: 'Sync',
  pin: 'Pin branch',
  unpin: 'Return to main',
};

/** Callers select presentation and actions; the gateway remains the mutation authority. */
export interface SourceStatusViewContext {
  /** Opaque authenticated transport identity supplied by existing host connection authority. */
  connectionKey?: string;
  params?: SourcesStatusParams;
  target?: SourcePinTarget;
  actions: readonly SourceViewAction[];
  selections?: readonly SourceSelection[];
}

export interface SourceStatusRowView {
  /** This source's part of the view's one line. */
  line: string;
  summary: string;
  details: string[];
  declaration: SourceDeclaration;
  effective?: SourceEffectiveSelection;
  resolution?: SourceResolution;
  recordedLocks: Array<{ digest: string; context: SourceLock['context']; entry: SourceLockEntry }>;
  materializations: Array<{
    nodeId: string;
    lockDigest: string;
    commit: string;
    treeDigest?: string;
    patchSha256?: string;
    verifiedAt?: string;
    drift: string[];
  }>;
  selection?: SourceSelection;
  selectionErrors: string[];
  canPin: boolean;
  /** What the run or draft asked for next to what the gateway and nodes actually resolved. */
  comparison: SourceIntendedResolvedView;
}

/** Intended selection versus resolved lock and node receipts for one source. */
export interface SourceIntendedResolvedView {
  /** `main` | branch | `commit:<sha:8>` | `local-patch:<patchSha256:12>@<baseCommit:8>`. */
  intended: string;
  intendedCommit?: string;
  intendedPatchSha256?: string;
  resolved?: {
    commit: string;
    treeDigest?: string;
    lockDigest?: string;
    baseCommit?: string;
    patchSha256?: string;
  };
  containsLocalPatch: boolean;
  /** `pending` until a lock or resolution exists; `drift` whenever any fact disagrees. */
  state: 'pending' | 'match' | 'drift';
  /**
   * `verified` once a clean receipt from the execution node attests the resolved lock. The
   * gateway's own planning receipt never counts: it proves nothing about the execution node.
   */
  execution: 'pending' | 'verified';
  drift: string[];
}

const shortDigest = (value?: string) => (value ?? 'none').slice(0, 12);

/** The node ID of the gateway's planning materializations in `sources.status`. */
const GATEWAY_SOURCE_NODE_ID = 'gateway';

function executionVerified(
  resolved: SourceIntendedResolvedView['resolved'],
  receipts: SourceStatusRowView['materializations'],
  executionNodeId: string | undefined,
): boolean {
  return receipts.some(
    (receipt) =>
      !!resolved?.lockDigest &&
      receipt.lockDigest === resolved.lockDigest &&
      receipt.nodeId !== GATEWAY_SOURCE_NODE_ID &&
      (!executionNodeId || receipt.nodeId === executionNodeId) &&
      !receipt.drift.length,
  );
}

/** Node receipts for the resolved lock must attest its exact commit, tree and patch. */
function receiptDrift(
  resolved: SourceIntendedResolvedView['resolved'],
  receipts: SourceStatusRowView['materializations'],
): string[] {
  const drift: string[] = [];
  for (const receipt of receipts) {
    if (!resolved?.lockDigest || receipt.lockDigest !== resolved.lockDigest) continue;
    if (receipt.commit !== resolved.commit)
      drift.push(`${receipt.nodeId} materialized ${shortDigest(receipt.commit)}`);
    if (receipt.treeDigest && resolved.treeDigest && receipt.treeDigest !== resolved.treeDigest)
      drift.push(`${receipt.nodeId} tree ${shortDigest(receipt.treeDigest)} differs from the lock`);
    if (receipt.patchSha256 !== resolved.patchSha256)
      drift.push(
        `${receipt.nodeId} patch ${shortDigest(receipt.patchSha256)} differs from the lock`,
      );
    drift.push(...receipt.drift.map((reason) => `${receipt.nodeId}: ${reason}`));
  }
  return drift;
}

type SourceIntent = Pick<SourceSelection, 'selection' | 'ref' | 'baseCommit' | 'patchSha256'>;

/** Compare one intent against the recorded lock entry (or a draft's resolution) and receipts. */
export function deriveSourceIntendedResolved(
  intent: SourceIntent,
  resolved: SourceIntendedResolvedView['resolved'],
  receipts: SourceStatusRowView['materializations'] = [],
  executionNodeId?: string,
): SourceIntendedResolvedView {
  const short = shortDigest;
  const drift: string[] = [];
  const intendedCommit =
    intent.selection === 'commit'
      ? intent.ref
      : intent.selection === 'local-patch'
        ? intent.baseCommit
        : undefined;
  if (resolved) {
    const base = resolved.baseCommit ?? resolved.commit;
    if (intendedCommit && base !== intendedCommit)
      drift.push(`Intended commit ${short(intendedCommit)} resolved as ${short(base)}`);
    if (intent.selection === 'local-patch' && resolved.patchSha256 !== intent.patchSha256)
      drift.push(
        `Intended patch ${short(intent.patchSha256)} resolved as ${short(resolved.patchSha256)}`,
      );
    if (intent.selection !== 'local-patch' && resolved.patchSha256)
      drift.push(
        `Resolved input carries an unrequested local patch ${short(resolved.patchSha256)}`,
      );
  }
  drift.push(...receiptDrift(resolved, receipts));
  return {
    intended: sourceSelectionLabel(intent),
    ...(intendedCommit ? { intendedCommit } : {}),
    ...(intent.patchSha256 ? { intendedPatchSha256: intent.patchSha256 } : {}),
    ...(resolved ? { resolved } : {}),
    containsLocalPatch: Boolean(resolved?.patchSha256 ?? intent.patchSha256),
    state: drift.length ? 'drift' : resolved ? 'match' : 'pending',
    execution:
      !drift.length && executionVerified(resolved, receipts, executionNodeId)
        ? 'verified'
        : 'pending',
    drift,
  };
}

export interface SourceStatusViewModel {
  configured: boolean;
  /** Render nothing: no declared sources, pins or recorded run inputs in this context. */
  hidden: boolean;
  /** One line naming each source's effective ref, with branch and scope for pins. */
  line: string;
  declarationRevision?: number;
  pinRevision?: number;
  target?: SourcePinTarget;
  actions: SourceViewAction[];
  editable: boolean;
  draft: boolean;
  runSource: SourcesStatusResult['runSource'];
  rows: SourceStatusRowView[];
  selectionErrors: string[];
  errors: SourcesStatusResult['errors'];
}

/** Project reported facts only. Retained generations are never inferred to be drift. */
export function deriveSourceStatusView(
  status: SourcesStatusResult,
  context: SourceStatusViewContext,
): SourceStatusViewModel {
  const params = context.params ?? sourceStatusParamsForTarget(undefined, context.target);
  const canSelect =
    context.target?.scope !== 'run' ||
    (status.runSource?.runId === context.target.targetId &&
      status.runSource.canSelectSources === true);
  const declared = new Map(status.declarations.map((source) => [source.id, source]));
  if (params.runId)
    for (const lock of status.locks) {
      if (lock.context.runId !== params.runId) continue;
      for (const entry of lock.entries)
        if (!declared.has(entry.sourceId))
          declared.set(entry.sourceId, {
            id: entry.sourceId,
            kind: entry.kind,
            repo: entry.repo,
            ref: entry.declaredRef,
          });
    }
  const declarations = [...declared.values()].filter(
    (source) => !params.sourceId || source.id === params.sourceId,
  );
  const hasRevisions =
    Number.isInteger(status.declarationRevision) && Number.isInteger(status.pinRevision);
  const draft = context.selections !== undefined && context.target === undefined;
  const view: SourceStatusViewModel = structuredClone({
    configured: status.configured,
    hidden: false,
    line: '',
    declarationRevision: status.declarationRevision,
    pinRevision: status.pinRevision,
    target: context.target,
    actions: context.actions.filter(
      (action) =>
        status.configured &&
        canSelect &&
        !(action === 'sync' && context.target?.scope === 'run') &&
        (action === 'sync'
          ? Number.isInteger(status.declarationRevision)
          : hasRevisions && Boolean(context.target)),
    ),
    editable:
      status.configured &&
      hasRevisions &&
      canSelect &&
      (context.selections !== undefined || context.actions.includes('pin')),
    draft,
    runSource: status.runSource,
    selectionErrors: validateSourceSelections(context.selections ?? [], status.declarations),
    rows: declarations.map((declaration) => {
      const effective = status.effectiveSelections?.find(
        (selected) => selected.sourceId === declaration.id,
      );
      const selection = context.selections?.find(
        (selected) => selected.sourceId === declaration.id,
      );
      const selectionErrors = selection
        ? validateSourceSelection(selection, status.declarations)
        : [];
      // An empty branch input is not a selection yet.
      const draftRef = draftSelectionRef(draft, selection);
      const draftResolution = draftRef
        ? status.resolutions.find(
            (resolution) =>
              resolution.sourceId === declaration.id &&
              resolution.ref === draftRef &&
              resolution.declarationRevision === status.declarationRevision,
          )
        : undefined;
      const mainResolution = status.resolutions.find(
        (resolution) =>
          resolution.sourceId === declaration.id &&
          resolution.ref === 'main' &&
          resolution.declarationRevision === status.declarationRevision,
      );
      const row: SourceStatusRowFacts = {
        declaration,
        effective,
        resolution: effective
          ? status.resolutions.find(
              (resolution) =>
                resolution.sourceId === declaration.id &&
                resolution.ref === effective.effectiveRef &&
                resolution.declarationRevision === status.declarationRevision,
            )
          : undefined,
        recordedLocks: status.locks
          .filter((lock) => !params.runId || lock.context.runId === params.runId)
          .filter((lock) => !params.nodeId || lock.context.nodeId === params.nodeId)
          .flatMap((lock) =>
            lock.entries
              .filter((entry) => entry.sourceId === declaration.id)
              .map((entry) => ({ digest: lock.digest, context: lock.context, entry })),
          ),
        materializations: rowMaterializations(status, params.nodeId, declaration.id),
        selection,
        selectionErrors,
        canPin: selection?.selection === 'branch' && selectionErrors.length === 0,
      };
      const locked = status.runSource?.state === 'locked';
      const recorded = locked ? row.recordedLocks[0]?.entry : undefined;
      const visiblePin = locked ? recorded?.pin : row.effective?.pin;
      const ref =
        recorded?.effectiveRef ?? row.effective?.effectiveRef ?? declaration.ref ?? 'main';
      const pinSummary = visiblePin
        ? `; ${pinSummaryLabel(visiblePin)} ${visiblePin.scope}, base main ${visiblePin.baseMainCommit}`
        : '';
      const comparison = rowComparison(row, {
        draftSelection: draft ? selection : undefined,
        pin: visiblePin,
        ref,
        runState: status.runSource?.state,
        resolution: draftRef !== undefined ? draftResolution : row.resolution,
      });
      const summary =
        draftRef !== undefined
          ? `${declaration.id} run selection ${draftRef} ${draftResolution?.commit ?? 'unresolved'} ${draftResolution?.status ?? 'unknown'}, reported main base ${mainResolution?.commit ?? 'unresolved'}`
          : recorded
            ? `${declaration.id} run input ${recorded.effectiveRef} ${recorded.commit}${pinSummary}`
            : `${declaration.id} reported ${ref} ${row.resolution?.commit ?? 'unresolved'} ${row.resolution?.status ?? 'unknown'}${pinSummary}`;
      return {
        ...row,
        comparison,
        // A draft names the run selection being prepared, not the farm's current ref.
        line:
          draftRef !== undefined
            ? `${declaration.id} ${selection ? sourceSelectionLabel(selection) : draftRef} (run selection)`
            : !visiblePin
              ? `${declaration.id} ${ref}`
              : visiblePin.selection === 'main'
                ? `${declaration.id} main (${visiblePin.scope} override)`
                : `${declaration.id} ${sourceSelectionLabel(visiblePin)} (${visiblePin.scope} pin)`,
        summary,
        details: [
          ...(draftRef !== undefined
            ? [
                `Draft main base ${mainResolution?.commit ?? 'unresolved'}; creation resolves and captures the selected branch and main again.`,
              ]
            : []),
          ...sourceRowFacts(row),
        ],
      };
    }),
    errors: status.errors,
  });
  view.hidden = view.rows.length === 0 && !status.pins?.length;
  view.line = view.rows.map((row) => row.line).join(' · ');
  return view;
}

/** The resolution a draft selection names: main, the exact commit, branch or patch base. */
function draftSelectionRef(draft: boolean, selection?: SourceSelection): string | undefined {
  if (!draft || !selection) return undefined;
  if (selection.selection === 'main') return 'main';
  return (
    (selection.selection === 'local-patch' ? selection.baseCommit : selection.ref) || undefined
  );
}

function pinSummaryLabel(pin: SourcePin): string {
  if (pin.selection === 'main') return 'main override';
  return pin.selection === 'branch' ? 'pinned' : `pinned ${sourceSelectionLabel(pin)}`;
}

/** Intent: a draft selection, else the visible pin, else the effective ref. */
function rowComparison(
  row: SourceStatusRowFacts,
  facts: {
    draftSelection?: SourceSelection;
    pin?: SourcePin;
    ref: string;
    runState?: RunSourceStatus['state'];
    resolution?: SourceResolution;
  },
): SourceIntendedResolvedView {
  // A planned run already has its reported lock; until a receipt arrives, execution is pending.
  const recorded =
    facts.runState === 'locked' || facts.runState === 'planned' ? row.recordedLocks[0] : undefined;
  const intent = facts.draftSelection ??
    facts.pin ??
    recorded?.entry.pin ?? { selection: facts.ref === 'main' ? 'main' : 'branch', ref: facts.ref };
  return deriveSourceIntendedResolved(
    intent,
    resolvedSourceFacts(recorded, facts.resolution),
    row.materializations,
    recorded?.context.nodeId,
  );
}

/** A recorded run lock wins; otherwise the current (or draft) resolution, when resolved. */
function resolvedSourceFacts(
  recorded: SourceStatusRowView['recordedLocks'][number] | undefined,
  resolution: SourceResolution | undefined,
): SourceIntendedResolvedView['resolved'] {
  if (recorded)
    return {
      commit: recorded.entry.commit,
      treeDigest: recorded.entry.treeDigest,
      lockDigest: recorded.digest,
      ...(recorded.entry.baseCommit ? { baseCommit: recorded.entry.baseCommit } : {}),
      ...(recorded.entry.patchSha256 ? { patchSha256: recorded.entry.patchSha256 } : {}),
    };
  return resolution?.commit
    ? { commit: resolution.commit, treeDigest: resolution.treeDigest }
    : undefined;
}

function rowMaterializations(
  status: SourcesStatusResult,
  nodeId: string | undefined,
  sourceId: string,
): SourceStatusRowView['materializations'] {
  return status.nodes
    .filter((node) => !nodeId || node.nodeId === nodeId)
    .flatMap((node) =>
      node.materializations.flatMap((materialization) =>
        materialization.sources
          .filter((source) => source.sourceId === sourceId)
          .map((source) => ({
            nodeId: node.nodeId,
            lockDigest: materialization.lockDigest,
            commit: source.commit,
            treeDigest: source.treeDigest,
            ...(source.patchSha256 ? { patchSha256: source.patchSha256 } : {}),
            verifiedAt: materialization.verifiedAt,
            drift: materialization.drift,
          })),
      ),
    );
}

type SourceStatusRowFacts = Omit<
  SourceStatusRowView,
  'line' | 'summary' | 'details' | 'comparison'
>;

/** All renderers describe the same reported locks, pin audit and receipt facts. */
function sourceRowFacts(row: SourceStatusRowFacts): string[] {
  const lines: string[] = [];
  if (row.resolution?.resolvedAt) lines.push(`Ref resolved at ${row.resolution.resolvedAt}`);
  if (row.effective?.pin)
    lines.push(
      `Reported pin ${row.effective.pin.scope} ${row.effective.pin.targetId} ${row.effective.pin.selection}, base main ${row.effective.pin.baseMainCommit}, by ${row.effective.pin.actor} at ${row.effective.pin.createdAt}`,
    );
  for (const pin of row.effective?.shadowedPins ?? [])
    lines.push(`Shadowed ${pin.scope} ${pin.targetId} ${pin.ref}, base main ${pin.baseMainCommit}`);
  for (const recorded of row.recordedLocks)
    lines.push(
      `Recorded lock ${recorded.context.runId ?? recorded.context.nodeId ?? 'farm'} ${recorded.entry.effectiveRef} ${recorded.entry.commit}${recorded.entry.patchSha256 ? ` + local patch ${recorded.entry.patchSha256}` : ''}, tree ${recorded.entry.treeDigest}, scope ${recorded.entry.scope}${recorded.entry.pin ? `, base main ${recorded.entry.pin.baseMainCommit}, by ${recorded.entry.pin.actor} at ${recorded.entry.pin.createdAt}` : ''}, ${recorded.digest}`,
    );
  for (const materialization of row.materializations)
    lines.push(
      `Node receipt ${materialization.nodeId} ${materialization.commit} ${materialization.lockDigest}: ${materialization.drift.length ? materialization.drift.join('; ') : materialization.verifiedAt ? `verified ${materialization.verifiedAt}` : 'unverified'}`,
    );
  return lines;
}
