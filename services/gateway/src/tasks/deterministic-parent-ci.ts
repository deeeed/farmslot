import { createRequire } from 'node:module';

import {
  type DeterministicChecklistCheck,
  WORKER_TERMINAL_CONTRACT_INPUT,
  type WorkerTerminalContractDocument,
} from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import {
  probeParentCiOnSlot,
  type SlotChecklistEvaluation,
} from '../host-services/deterministic-slot-ops.js';

const require = createRequire(import.meta.url);
export const { ROLE_FIX_CHECKLISTS, splitCiBaseRef } =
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
  if (!declared) return null;
  const probe = await probeParentCiOnSlot(vars, taskDir, split.ref, declared.checklist);
  if (!probe || probe.ancestor) return null;
  const receipt = probe.checks.find(
    (candidate) =>
      candidate.stepNumber === declared.stepNumber &&
      candidate.reference === 'ci.local_check' &&
      candidate.command === split.command,
  );
  if (receipt?.status !== 'passed' || receipt.inputHash !== check.inputHash) return null;
  return {
    ...check,
    command: split.command,
    status: 'passed',
    exitCode: receipt.exitCode,
    logPath: receipt.logPath,
    message: `Satisfied by ${declared.checklist} step ${declared.stepNumber}: pre-rebase FARMSLOT_CI_BASE_REF=${split.ref} is no longer an ancestor of HEAD`,
  };
}

/** A returned check answers a declared one, also when it reports the unscoped command that ran. */
export function answersDeclaredCommand(command: string | null, declared: string | null): boolean {
  return (
    command === declared || (command !== null && command === splitCiBaseRef(declared)?.command)
  );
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
  // A failed or interrupted current run stays refused; only absent or outdated proof is replaced.
  const replaceable = (check: DeterministicChecklistCheck) =>
    (check.status === 'missing' || check.status === 'stale') && splitCiBaseRef(check.command);
  if (!owed.length || !owed.every(replaceable)) return evaluation;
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
