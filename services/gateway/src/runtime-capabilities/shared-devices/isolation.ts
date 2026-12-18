import { createHash } from 'node:crypto';

import {
  ISOLATION_BINDING_FIELDS,
  type IsolationBinding,
  type IsolationCheckResult,
  type IsolationIncomingCheck,
  type IsolationOutgoingStep,
  type IsolationPostcondition,
  type IsolationReceiptV1,
  type RuntimeCapabilityIsolationPolicy,
} from '@farmslot/protocol';

import { stableJson } from '../parameters.js';

/**
 * ADR-080 B5.1 receipt rules. The gateway computes the exact check keys a leg
 * owes from the policy; a receipt is accepted only when every binding field
 * equals the computed binding, the keys are exactly that set and every value
 * is `pass`.
 */

export function isolationPolicyDigest(policy: RuntimeCapabilityIsolationPolicy): string {
  return createHash('sha256').update(stableJson(policy)).digest('hex');
}

export type IsolationItem =
  | { key: string; kind: 'step'; step: IsolationOutgoingStep }
  | { key: string; kind: 'check'; check: IsolationPostcondition | IsolationIncomingCheck };

function stepKey(step: IsolationOutgoingStep): string {
  return 'bundleIds' in step ? `${step.step}:${step.bundleIds.join(',')}` : step.step;
}

function checkKey(check: IsolationPostcondition | IsolationIncomingCheck): string {
  if ('bundleIds' in check) return `${check.check}:${check.bundleIds.join(',')}`;
  if ('actionId' in check) return `${check.check}:${check.actionId}`;
  return check.check;
}

/** Outgoing: every cleanup step, then every postcondition. Order is the policy's. */
export function outgoingItems(policy: RuntimeCapabilityIsolationPolicy): IsolationItem[] {
  return [
    ...policy.outgoing.map((step) => ({ key: stepKey(step), kind: 'step' as const, step })),
    ...policy.postconditions.map((check) => ({
      key: checkKey(check),
      kind: 'check' as const,
      check,
    })),
  ];
}

/** Checks that must pass BEFORE the borrower's provider may install anything. */
const PRE_INSTALL = new Set(['trusted-preflight', 'marker-absent']);

export function incomingItems(
  policy: RuntimeCapabilityIsolationPolicy,
  phase: 'pre-install' | 'post-install',
): IsolationItem[] {
  return policy.incoming
    .filter((check) => PRE_INSTALL.has(check.check) === (phase === 'pre-install'))
    .map((check) => ({ key: checkKey(check), kind: 'check' as const, check }));
}

export function expectedReceiptKeys(
  policy: RuntimeCapabilityIsolationPolicy,
  leg: 'outgoing' | 'incoming',
): string[] {
  const items =
    leg === 'outgoing'
      ? outgoingItems(policy)
      : [...incomingItems(policy, 'pre-install'), ...incomingItems(policy, 'post-install')];
  return items.map((item) => item.key).sort();
}

export type ReceiptVerdict =
  | { accepted: true; receipt: IsolationReceiptV1 }
  | { accepted: false; quarantine: boolean; reason: string };

/**
 * Accept only `isolation-receipt-v1` with every binding field equal, exactly
 * the expected keys and all values `pass`. A `fail` or `inconclusive` value
 * quarantines; malformed, stale or mis-bound evidence is refused and also
 * quarantines, because nothing proves the device clean.
 */
export function acceptIsolationReceipt(
  raw: unknown,
  binding: IsolationBinding,
  expectedKeys: readonly string[],
): ReceiptVerdict {
  const refuse = (reason: string): ReceiptVerdict => ({
    accepted: false,
    quarantine: true,
    reason,
  });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return refuse('receipt is not an object');
  const receipt = raw as Partial<IsolationReceiptV1>;
  if (receipt.version !== 1) return refuse('receipt is not isolation-receipt-v1');
  for (const field of ISOLATION_BINDING_FIELDS) {
    if (receipt[field] !== binding[field]) return refuse(`receipt binding ${field} does not match`);
  }
  const checks = receipt.checks;
  if (!checks || typeof checks !== 'object' || Array.isArray(checks)) {
    return refuse('receipt has no checks');
  }
  const keys = Object.keys(checks).sort();
  const wanted = [...new Set(expectedKeys)].sort();
  if (keys.length !== wanted.length || keys.some((key, index) => key !== wanted[index])) {
    return refuse(`receipt checks [${keys.join(', ')}] are not exactly [${wanted.join(', ')}]`);
  }
  const failed = keys.filter((key) => (checks[key] as IsolationCheckResult) !== 'pass');
  if (failed.length) return refuse(`receipt checks did not pass: ${failed.join(', ')}`);
  return { accepted: true, receipt: receipt as IsolationReceiptV1 };
}

/** Parse a slot-action's stdout as a typed receipt; anything else is not a receipt. */
export function parseReceiptOutput(stdout: string): unknown {
  try {
    return JSON.parse(stdout.trim());
  } catch {
    // Untyped output (a log line, an "ok") is exactly what the typed receipt
    // rule refuses, so it becomes a non-receipt rather than an error.
    return null;
  }
}
