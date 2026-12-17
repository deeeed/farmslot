import { createRequire } from 'node:module';

import {
  type DeterministicChecklistCheck,
  WORKER_TERMINAL_CONTRACT_INPUT,
  type WorkerTerminalContractDocument,
} from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import {
  baseRefOrphanedOnSlot,
  evaluateChecklistsOnSlot,
  type SlotChecklistEvaluation,
} from '../host-services/deterministic-slot-ops.js';

const require = createRequire(import.meta.url);
const { ROLE_FIX_CHECKLISTS, splitCiBaseRef } =
  require('@farmslot/agent-runtime/scripts/deterministic-ci-base.cjs') as {
    ROLE_FIX_CHECKLISTS: ReadonlySet<string>;
    splitCiBaseRef: (command: string | null) => { ref: string; command: string } | null;
  };

/**
 * A role-fix `ci.local_check` frozen with a pre-rebase FARMSLOT_CI_BASE_REF is
 * satisfied by the parent's passing unscoped receipt for the same command on the
 * same inputs, but only once a rebase has orphaned that ref. Anything else is
 * left for the caller to refuse.
 */
async function parentReceiptFor(
  vars: SlotVars,
  taskDir: string,
  check: DeterministicChecklistCheck,
  parent: WorkerTerminalContractDocument | null,
): Promise<DeterministicChecklistCheck | null> {
  const split = check.reference === 'ci.local_check' ? splitCiBaseRef(check.command) : null;
  if (!split) return null;
  const declared = (parent?.deterministicChecks ?? []).find(
    (step) =>
      step.reference === 'ci.local_check' &&
      step.command === split.command &&
      !ROLE_FIX_CHECKLISTS.has(step.checklist),
  );
  if (!declared || !(await baseRefOrphanedOnSlot(vars, taskDir, split.ref))) return null;
  const { evaluated } = await evaluateChecklistsOnSlot(vars, taskDir, [declared.checklist], {});
  const receipt = evaluated?.[0]?.checks.find(
    (candidate) =>
      candidate.stepNumber === declared.stepNumber &&
      candidate.reference === 'ci.local_check' &&
      candidate.command === split.command,
  );
  if (receipt?.status !== 'passed' || receipt.inputHash !== check.inputHash) return null;
  return {
    ...check,
    status: 'passed',
    exitCode: receipt.exitCode,
    logPath: receipt.logPath,
    message: `Satisfied by ${declared.checklist} step ${declared.stepNumber}: pre-rebase FARMSLOT_CI_BASE_REF=${split.ref} is no longer an ancestor of HEAD`,
  };
}

/** Apply the orphaned-base-ref parent fallback to a role-fix checklist evaluation. */
export async function withParentCiFallback(
  vars: SlotVars,
  taskDir: string,
  checklist: string | null,
  evaluation: SlotChecklistEvaluation,
  readTaskFile: (relative: string) => Promise<string | null>,
): Promise<SlotChecklistEvaluation> {
  const items = evaluation.evaluated;
  if (!checklist || !ROLE_FIX_CHECKLISTS.has(checklist) || !items) return evaluation;
  const owed = items.flatMap((item) => item.checks).filter((check) => check.status !== 'passed');
  if (!owed.length || owed.some((check) => !splitCiBaseRef(check.command))) return evaluation;
  const content = await readTaskFile(WORKER_TERMINAL_CONTRACT_INPUT);
  const parent = content ? (JSON.parse(content) as WorkerTerminalContractDocument) : null;
  const satisfied = new Map<DeterministicChecklistCheck, DeterministicChecklistCheck>();
  for (const check of owed) {
    const replacement = await parentReceiptFor(vars, taskDir, check, parent);
    if (!replacement) return evaluation;
    satisfied.set(check, replacement);
  }
  return {
    ...evaluation,
    exitCode: 0,
    evaluated: items.map((item) => ({
      ...item,
      checks: item.checks.map((check) => satisfied.get(check) ?? check),
      issues: [],
    })),
  };
}
