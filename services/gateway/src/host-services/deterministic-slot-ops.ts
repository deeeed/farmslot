// Typed host-service boundary for deterministic CI receipt checks on a slot checkout.
import type { DeterministicChecklistCheck } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { shellQuote } from '../core/tmux.js';
import { agentRuntimeScriptForSlot } from '../tasks/agent-runtime-script.js';

export type EvaluatedChecklists = Array<{
  checks: DeterministicChecklistCheck[];
  issues: string[];
  checklist?: string;
}>;

export interface SlotChecklistEvaluation {
  exitCode: number;
  stderr: string;
  stdout: string;
  /** Absent when the checker returned no parseable result. */
  evaluated?: EvaluatedChecklists;
}

/** Evaluate task-owned receipts with the slot's own checker, one entry per checklist. */
export async function evaluateChecklistsOnSlot(
  vars: SlotVars,
  taskDir: string,
  checklists: string[],
  options: { noChange?: true; baseSha?: string | null },
): Promise<SlotChecklistEvaluation> {
  const checker = await agentRuntimeScriptForSlot(vars, 'worker-terminal-contract.cjs');
  const evaluate = [
    'const {deterministicChecks}=require(process.argv[1]);',
    'const options=JSON.parse(process.argv[4]);',
    'const results=JSON.parse(process.argv[3]).map(c=>(',
    '{...deterministicChecks.evaluate(process.argv[2],c,options),checklist:c}));',
    'process.stdout.write(JSON.stringify(results));',
    'process.exitCode=results.some(r=>r.issues.length)?1:0;',
  ].join('');
  const result = await execOnSlot(
    vars,
    ['node', '-e', evaluate, checker, taskDir, JSON.stringify(checklists), JSON.stringify(options)]
      .map(shellQuote)
      .join(' '),
    { timeout: 60_000, maxBuffer: 256 * 1024 },
  );
  try {
    return { ...result, evaluated: JSON.parse(result.stdout) as EvaluatedChecklists };
  } catch (error) {
    if (result.exitCode === 0) throw error;
    return result;
  }
}

/** Exit 1 only when HEAD is readable and the ref is unknown or outside HEAD's history. */
export async function baseRefOrphanedOnSlot(
  vars: SlotVars,
  taskDir: string,
  ref: string,
): Promise<boolean> {
  const git = `git -C ${shellQuote(taskDir)}`;
  const result = await execOnSlot(
    vars,
    `${git} rev-parse --verify -q 'HEAD^{commit}' >/dev/null || exit 3; ` +
      `${git} rev-parse --verify -q ${shellQuote(`${ref}^{commit}`)} >/dev/null || exit $?; ` +
      `${git} merge-base --is-ancestor ${shellQuote(ref)} HEAD`,
    { timeout: 30_000, maxBuffer: 16 * 1024 },
  );
  return result.exitCode === 1;
}
