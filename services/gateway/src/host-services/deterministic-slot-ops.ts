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

export interface ParentCiProbe {
  /** The shared agent-runtime answer: is the base ref still in HEAD's history. */
  ancestor: boolean;
  checks: DeterministicChecklistCheck[];
}

/**
 * One slot exec: the agent-runtime ancestry helper the worker uses, plus the
 * parent checklist's receipts. Throws with the slot's exit and stderr when it
 * could not answer, so the gate names the real failure.
 */
export async function probeParentCiOnSlot(
  vars: SlotVars,
  taskDir: string,
  ref: string,
  checklist: string,
): Promise<ParentCiProbe> {
  const checker = await agentRuntimeScriptForSlot(vars, 'worker-terminal-contract.cjs');
  const probe = [
    'const path=require("node:path");',
    'const {deterministicChecks}=require(process.argv[1]);',
    'const base=require(path.join(path.dirname(process.argv[1]),"deterministic-ci-base.cjs"));',
    'const ancestor=base.baseRefIsAncestor(process.argv[2],process.argv[3]);',
    'const {checks}=deterministicChecks.evaluate(process.argv[2],process.argv[4]);',
    'process.stdout.write(JSON.stringify({ancestor,checks}));',
  ].join('');
  const result = await execOnSlot(
    vars,
    ['node', '-e', probe, checker, taskDir, ref, checklist].map(shellQuote).join(' '),
    { timeout: 60_000, maxBuffer: 256 * 1024 },
  );
  const failure = (detail: string, cause?: unknown) =>
    new Error(`Deterministic CI gate blocked: parent CI probe failed on the slot (${detail})`, {
      cause,
    });
  if (result.exitCode !== 0)
    throw failure(`exit ${result.exitCode}: ${result.stderr.trim().slice(0, 500) || 'no stderr'}`);
  let parsed: Partial<ParentCiProbe>;
  try {
    parsed = JSON.parse(result.stdout) as Partial<ParentCiProbe>;
  } catch (error) {
    throw failure('malformed result', error);
  }
  if (typeof parsed.ancestor !== 'boolean' || !Array.isArray(parsed.checks))
    throw failure('malformed result');
  return { ancestor: parsed.ancestor, checks: parsed.checks };
}
