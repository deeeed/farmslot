import { isDeepStrictEqual } from 'node:util';

import type {
  BeforeAttemptAttestation,
  ClaimUntestableOverrideReceipt,
  RecipeVisualJudgmentReceipt,
  ReviewBudgetExtension,
  Run,
} from '@farmslot/protocol';

import { updateRun } from './mutations.js';
import { enqueueRunWrite, persistBody } from './persistence.js';
import { runs } from './state.js';
import type { RunEvidenceReceipt } from './types.js';

/** A budget grant is durable before admissions can observe its effective limit. */
export async function commitRunReviewBudgetExtension(
  id: string,
  receipt: ReviewBudgetExtension,
  assertCurrent: (run: Run) => void | Promise<void>,
): Promise<void> {
  await enqueueRunWrite(id, async () => {
    const run = runs.get(id);
    if (!run) throw new Error('Run is unavailable');
    await assertCurrent(run);
    const receipts = [...(run.reviewBudgetExtensions ?? []), receipt];
    await persistBody(run, { ...run, reviewBudgetExtensions: receipts }, true);
    try {
      await assertCurrent(run);
    } catch (error) {
      await persistBody(run);
      throw error;
    }
    updateRun(id, { reviewBudgetExtensions: receipts });
  });
}

function shouldKeepExistingReceipt(
  field: 'claimOverrideReceipts' | 'visualJudgmentReceipts' | 'beforeAttemptAttestations',
  existing: RunEvidenceReceipt,
  receipt: RunEvidenceReceipt,
): boolean {
  if (field !== 'visualJudgmentReceipts' || !('moments' in existing) || !('moments' in receipt))
    return true;
  const { settledReviewFindings: previous, ...original } = existing;
  const { settledReviewFindings: next, ...proposed } = receipt;
  if (!isDeepStrictEqual(original, proposed))
    throw new Error('A retained person judgment cannot be rewritten during settlement');
  if (isDeepStrictEqual(previous, next)) return true;
  if (
    (existing.kind ?? 'person-reviewed') !== 'person-reviewed' ||
    existing.verdict !== 'confirmed'
  )
    throw new Error('Only a person confirmation can settle review findings');
  if (previous?.some((entry) => !next?.some((candidate) => isDeepStrictEqual(entry, candidate))))
    throw new Error('A retained finding settlement cannot be removed');
  return false;
}

function withOutputReceiptIds(
  decisions: Run['decisions'],
  decisionId: string | undefined,
  outputField: 'claimOverrideReceiptIds' | 'visualJudgmentReceiptIds',
  ids: string[] | undefined,
): Run['decisions'] {
  return decisions.map((decision) =>
    decision.id === decisionId && !decision.resolvedAt && decision.payload?.kind === 'output-review'
      ? { ...decision, payload: { ...decision.payload, [outputField]: ids } }
      : decision,
  );
}

/** Commit the receipt before publishing its effective row. Shares the existing per-run write queue. */
async function commitRunEvidenceReceipt<R extends RunEvidenceReceipt>(
  id: string,
  field: 'claimOverrideReceipts' | 'visualJudgmentReceipts' | 'beforeAttemptAttestations',
  outputField: 'claimOverrideReceiptIds' | 'visualJudgmentReceiptIds' | undefined,
  build: (run: Run) => R,
  assertCurrent: (run: Run) => void | Promise<void>,
  outputReceiptIds?: (snapshot: Run) => string[],
): Promise<R> {
  let receipt: R | undefined;
  await enqueueRunWrite(id, async () => {
    const run = runs.get(id);
    if (!run) throw new Error('Run is unavailable');
    await assertCurrent(run);
    receipt = build(run);
    const prior: readonly RunEvidenceReceipt[] = run[field] ?? [];
    const existing = prior.find((entry) => entry.id === receipt!.id);
    if (existing && shouldKeepExistingReceipt(field, existing, receipt)) return;
    const receipts = existing
      ? prior.map((entry) => (entry.id === receipt!.id ? receipt! : entry))
      : [...prior, receipt];
    const snapshot: Run = { ...run, [field]: receipts };
    if (outputReceiptIds && outputField) {
      snapshot.decisions = withOutputReceiptIds(
        run.decisions,
        receipt.decisionId,
        outputField,
        outputReceiptIds(snapshot),
      );
    }
    await persistBody(run, snapshot, true);
    try {
      await assertCurrent(run);
    } catch (error) {
      // A stale person/source must not expose an accepted receipt after restart.
      await persistBody(run);
      throw error;
    }
    Object.assign(run, { [field]: receipts });
    if (outputReceiptIds && outputField) {
      const projected = snapshot.decisions.find(
        ({ id: decisionId }) => decisionId === receipt!.decisionId,
      )?.payload;
      if (projected?.kind === 'output-review') {
        run.decisions = withOutputReceiptIds(
          run.decisions,
          receipt.decisionId,
          outputField,
          projected[outputField],
        );
      }
    }
    updateRun(id, {});
  });
  return receipt!;
}

export function commitRunClaimOverride(
  id: string,
  build: (run: Run) => ClaimUntestableOverrideReceipt,
  assertCurrent: (run: Run) => void,
  outputReceiptIds?: (snapshot: Run) => string[],
): Promise<ClaimUntestableOverrideReceipt> {
  return commitRunEvidenceReceipt(
    id,
    'claimOverrideReceipts',
    'claimOverrideReceiptIds',
    build,
    assertCurrent,
    outputReceiptIds,
  );
}

export function commitRunVisualJudgment(
  id: string,
  build: (run: Run) => RecipeVisualJudgmentReceipt,
  assertCurrent: (run: Run) => void | Promise<void>,
  outputReceiptIds?: (snapshot: Run) => string[],
): Promise<RecipeVisualJudgmentReceipt> {
  return commitRunEvidenceReceipt(
    id,
    'visualJudgmentReceipts',
    'visualJudgmentReceiptIds',
    build,
    assertCurrent,
    outputReceiptIds,
  );
}

/** An attestation is durable before a package preparation can admit its attempt. */
export function commitRunBeforeAttemptAttestation(
  id: string,
  build: (run: Run) => BeforeAttemptAttestation,
  assertCurrent: (run: Run) => void,
): Promise<BeforeAttemptAttestation> {
  return commitRunEvidenceReceipt(id, 'beforeAttemptAttestations', undefined, build, assertCurrent);
}
