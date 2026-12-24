// Typed host-service boundary for the pre-dispatch execution readiness gate.
import type { SlotVars } from '../core/config.js';

const PROBE_TIMEOUT_MS = 60_000;

/** The last line the command printed: the target commit, or undefined when none resolved. */
export async function readReadinessTargetCommit(
  vars: SlotVars,
  command: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const { execOnSlot } = await import('../core/exec.js');
  const result = await execOnSlot(vars, command, { signal });
  return result.stdout.trim().split('\n').at(-1) || undefined;
}

/** Runs one readiness probe; a probe that did not complete is a failure, never an empty report. */
export async function runReadinessProbe(
  vars: SlotVars,
  command: string,
  signal?: AbortSignal,
): Promise<{ stdout: string } | { failure: string }> {
  const { EXEC_TIMEOUT_EXIT_CODE, execOnSlot } = await import('../core/exec.js');
  const result = await execOnSlot(vars, command, {
    signal,
    timeout: PROBE_TIMEOUT_MS,
    selectNodeSupport: false,
  });
  if (result.exitCode === 0) return { stdout: result.stdout };
  return {
    failure:
      result.exitCode === EXEC_TIMEOUT_EXIT_CODE
        ? `The readiness check did not answer within ${PROBE_TIMEOUT_MS / 1000}s.`
        : `The readiness check could not run (exit ${result.exitCode}): ${result.stderr.trim().slice(-300)}`,
  };
}

/** Runs one Node install; its own time limit is shorter, so it can say which step ran out. */
export async function runNodeProvision(
  vars: SlotVars,
  command: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ stdout: string } | { failure: string }> {
  const { EXEC_TIMEOUT_EXIT_CODE, execOnSlot } = await import('../core/exec.js');
  const result = await execOnSlot(vars, command, {
    signal,
    timeout: timeoutMs,
    noRetry: true,
    selectNodeSupport: false,
  });
  if (result.exitCode === 0) return { stdout: result.stdout };
  return {
    failure:
      result.exitCode === EXEC_TIMEOUT_EXIT_CODE
        ? `it did not finish within ${timeoutMs / 1000}s`
        : `exit ${result.exitCode}: ${(result.stderr || result.stdout).trim().slice(-300)}`,
  };
}
