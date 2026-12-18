import type { ExecResult, IsolationCheckResult } from '@farmslot/protocol';

import type { SharedDeviceHostContext } from './handoff.js';

/**
 * The trusted host adapter for Lean V1 device classes (ADR-080 B5.1 table).
 *
 * Simulators are inspected on the host through CoreSimulator's own data path
 * (`simctl list -j` `dataPath`): container metadata names every installed app
 * and data container, booted or not, without launching anything. Android is
 * inspected with `adb`. Identities and bundle ids reach these command lines
 * only after config-load charset validation; they are still single-quoted.
 */
export type HostExec = (slotId: string, command: string, timeoutMs: number) => Promise<ExecResult>;

export const TIMEOUT_MS = 60_000;
export const MARKER = '.farmslot-isolation-marker';
export const ANDROID_MARKER = `/data/local/tmp/${MARKER}`;

export const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function policyBundles(context: SharedDeviceHostContext): string[] {
  return [
    ...new Set(
      context.policy.outgoing.flatMap((step) => ('bundleIds' in step ? step.bundleIds : [])),
    ),
  ];
}

export function verdict(ok: boolean): IsolationCheckResult {
  return ok ? 'pass' : 'fail';
}
