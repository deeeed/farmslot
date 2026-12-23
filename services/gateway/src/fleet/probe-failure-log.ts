import { stripVTControlCharacters } from 'node:util';

import {
  containsCredentialLiteral,
  type ExecResult,
  redactCommandCredentials,
} from '@farmslot/protocol';

import type { SlotProbeBatch, SlotProbeOutcome } from '../methods/slot-probe-batch.js';
import { redactLogContent } from '../observability/log-redaction.js';

/**
 * Why each slot's probe batches last did not run. A refresh logs a reason once, not on every
 * refresh while it lasts. A slot's two batches fail and recover separately: one that runs does not
 * clear the other's reason, and a reason both share is logged once.
 */
const lastReasons = new Map<string, Map<SlotProbeBatch, string>>();

/** One batch's stdout, or undefined when it could not run: its probes then read as unavailable. */
export async function runLoggedProbeBatch(
  slotId: string,
  batch: SlotProbeBatch,
  run: () => Promise<ExecResult>,
): Promise<string | undefined> {
  const reasons = lastReasons.get(slotId) ?? new Map<SlotProbeBatch, string>();
  lastReasons.set(slotId, reasons);
  try {
    const { stdout, exitCode } = await run();
    // A batch that timed out, or still waits for its support bundle, has not recovered.
    if (exitCode === 0) reasons.delete(batch);
    return stdout;
  } catch (error) {
    // Transport failure is not evidence about any probe: each reads as unavailable, as when
    // its own exec failed before probes were batched.
    const reason = error instanceof Error ? error.message : String(error);
    const known = [...reasons.values()].includes(reason);
    reasons.set(batch, reason);
    if (!known) console.warn(`[fleet.refresh] ${slotId}: slot probes did not run`, reason);
    return undefined;
  }
}

const HEALTH_REASON_MAX_CHARS = 400;
const lastHealthReasons = new Map<string, string>();

/** A hook's or its setup's message on one line, with credentials replaced, or left out when one remains. */
export function loggableText(output: string): string {
  const plain = stripVTControlCharacters(output);
  const redacted = redactLogContent(redactCommandCredentials(plain).text);
  if (containsCredentialLiteral(redacted)) return 'output withheld: it holds a credential';
  return redacted.replace(/\s+/g, ' ').trim().slice(0, HEALTH_REASON_MAX_CHARS);
}

/** Says once per change why a slot's health hook reported nothing, which its row shows as OFF. */
export function logHealthProbe(slotId: string, result: SlotProbeOutcome): void {
  if (result?.stdout.trim()) {
    lastHealthReasons.delete(slotId);
    return;
  }
  const stderr = loggableText(result?.stderr ?? '');
  const reason = result
    ? `exit ${result.exitCode}: ${stderr || 'no output'}`
    : 'timed out or did not run';
  if (lastHealthReasons.get(slotId) === reason) return;
  lastHealthReasons.set(slotId, reason);
  console.warn(`[fleet.refresh] ${slotId}: health check reported nothing: ${reason}`);
}
