// The task view's acceptance criteria: what the task registered and how far each is proven.
import path from 'node:path';

import { WORKER_TERMINAL_CONTRACT_INPUT } from '@farmslot/protocol';
import {
  ACCEPTANCE_STATUS_ARTIFACT,
  acceptanceCriteriaView,
  acceptanceCriterionId,
  type AcceptanceCriterionView,
  acceptanceProofSummaryPaths,
  type AcceptanceStatusLedger,
  qualifyAcceptanceProofSources,
  validateAcceptanceStatusLedger,
} from '@farmslot/protocol/contracts/acceptance';

import { readJsonObject } from './task-view-read.js';

/** Registered criteria with their verdicts; undefined when the task has neither. */
export function readTaskAcceptance(
  taskDir: string,
  task: Record<string, unknown> | undefined,
  headSha: string | undefined,
): AcceptanceCriterionView[] | undefined {
  const rawCriteria = task?.acceptanceCriteria;
  if (rawCriteria !== undefined && !Array.isArray(rawCriteria)) {
    throw new Error(
      `${path.join(taskDir, 'inputs', 'handoff.json')}: task.acceptanceCriteria must be an array.`,
    );
  }
  const criteria =
    (rawCriteria as unknown[] | undefined)
      ?.map((text, index) => ({
        id: acceptanceCriterionId(index),
        text: String(text),
      }))
      .filter((criterion) => criterion.text.trim().length > 0) ?? [];
  const rawLedger = readJsonObject(path.join(taskDir, ACCEPTANCE_STATUS_ARTIFACT));
  if (rawLedger) {
    const issues = validateAcceptanceStatusLedger(rawLedger);
    if (issues.length > 0) throw new Error(`${ACCEPTANCE_STATUS_ARTIFACT}: ${issues.join('; ')}`);
  }
  if (criteria.length === 0 && !rawLedger) return undefined;
  const ledger = rawLedger
    ? qualifyLedgerProofSource(taskDir, rawLedger as unknown as AcceptanceStatusLedger, headSha)
    : null;
  return acceptanceCriteriaView(criteria, ledger);
}

/** The recorded verdicts as they stand for the checkout's HEAD; the ledger file is not changed. */
function qualifyLedgerProofSource(
  taskDir: string,
  ledger: AcceptanceStatusLedger,
  headSha: string | undefined,
): AcceptanceStatusLedger {
  const summaries = new Map<string, unknown>();
  for (const row of ledger.criteria.filter(({ verdict }) => verdict === 'proven'))
    for (const file of acceptanceProofSummaryPaths(row)) {
      const summary = summaries.has(file) ? undefined : readJsonObject(path.join(taskDir, file));
      if (summary) summaries.set(file, summary);
    }
  if (!summaries.size) return ledger;
  const contract = readJsonObject(path.join(taskDir, WORKER_TERMINAL_CONTRACT_INPUT));
  return qualifyAcceptanceProofSources(ledger, summaries, {
    headSha,
    uncommittedOutput: contract?.uncommittedOutput === true,
  });
}
