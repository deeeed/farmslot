import {
  type IsolationIncomingCheck,
  type IsolationOutgoingStep,
  type IsolationPostcondition,
  type RuntimeCapabilityIsolationPolicy,
  type SharedDeviceClass,
  SharedDeviceRefusal,
} from '@farmslot/protocol';

/**
 * ADR-080 B5.1 isolation policy validation (Lean V1: dedicated simulators and
 * dedicated Android devices). A policy that could let a borrower inherit the
 * previous borrower's app, data or port mappings is refused at load.
 */

const OUTGOING_STEPS = new Set([
  'clear-app-data',
  'uninstall-app',
  'remove-port-mappings',
  'reset-keychain',
  'erase-device',
]);
const BUNDLE_STEPS = new Set(['clear-app-data', 'uninstall-app']);
const POSTCONDITIONS = new Set([
  'apps-absent',
  'stores-empty',
  'no-lease-port-mappings',
  'device-healthy',
  'slot-action',
]);
const INCOMING = new Set([
  'trusted-preflight',
  'marker-absent',
  'marker-written',
  'endpoint-bound',
]);

function refuse(policyId: string, message: string): never {
  throw new SharedDeviceRefusal(
    'invalid-isolation-policy',
    `isolation policy '${policyId}' ${message}`,
  );
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyList(policyId: string, field: string, value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length === 0) refuse(policyId, `needs a non-empty ${field}`);
  return value;
}

function bundleIds(policyId: string, where: string, value: unknown): string[] {
  const ids = nonEmptyList(policyId, `${where}.bundleIds`, value);
  if (ids.some((id) => typeof id !== 'string' || !/^[A-Za-z0-9._-]+$/.test(id))) {
    refuse(policyId, `${where}.bundleIds must be bundle or package identifiers`);
  }
  return [...new Set(ids as string[])];
}

function onlyKeys(policyId: string, where: string, item: Record<string, unknown>, keys: string[]) {
  const extra = Object.keys(item).filter((key) => !keys.includes(key));
  if (extra.length) refuse(policyId, `${where} has unsupported field(s): ${extra.join(', ')}`);
}

function parseOutgoing(policyId: string, raw: unknown): IsolationOutgoingStep[] {
  return nonEmptyList(policyId, 'outgoing', raw).map((value, index) => {
    const item = record(value);
    const step = item?.step;
    if (!item || typeof step !== 'string' || !OUTGOING_STEPS.has(step)) {
      return refuse(policyId, `outgoing[${index}] is not a supported step`);
    }
    if (BUNDLE_STEPS.has(step)) {
      onlyKeys(policyId, `outgoing[${index}]`, item, ['step', 'bundleIds']);
      return {
        step: step as 'clear-app-data' | 'uninstall-app',
        bundleIds: bundleIds(policyId, `outgoing[${index}]`, item.bundleIds),
      };
    }
    onlyKeys(policyId, `outgoing[${index}]`, item, ['step']);
    return { step } as IsolationOutgoingStep;
  });
}

function parsePostconditions(policyId: string, raw: unknown): IsolationPostcondition[] {
  return nonEmptyList(policyId, 'postconditions', raw).map((value, index) => {
    const item = record(value);
    const check = item?.check;
    if (!item || typeof check !== 'string' || !POSTCONDITIONS.has(check)) {
      return refuse(policyId, `postconditions[${index}] is not a supported check`);
    }
    if (check === 'apps-absent') {
      onlyKeys(policyId, `postconditions[${index}]`, item, ['check', 'bundleIds']);
      return { check, bundleIds: bundleIds(policyId, `postconditions[${index}]`, item.bundleIds) };
    }
    if (check === 'slot-action') {
      onlyKeys(policyId, `postconditions[${index}]`, item, ['check', 'actionId', 'verdict']);
      // A project action may only add evidence in the typed receipt format; an
      // untyped "exit 0" verdict could assert anything.
      if (item.verdict !== 'isolation-receipt-v1') {
        refuse(policyId, `postconditions[${index}] must declare verdict 'isolation-receipt-v1'`);
      }
      if (typeof item.actionId !== 'string' || !item.actionId) {
        refuse(policyId, `postconditions[${index}] needs an actionId`);
      }
      return { check, actionId: item.actionId, verdict: 'isolation-receipt-v1' };
    }
    onlyKeys(policyId, `postconditions[${index}]`, item, ['check']);
    return { check } as IsolationPostcondition;
  });
}

function parseIncoming(policyId: string, raw: unknown): IsolationIncomingCheck[] {
  return nonEmptyList(policyId, 'incoming', raw).map((value, index) => {
    const item = record(value);
    const check = item?.check;
    if (!item || typeof check !== 'string' || !INCOMING.has(check)) {
      return refuse(policyId, `incoming[${index}] is not a supported check`);
    }
    if (check === 'endpoint-bound') {
      onlyKeys(policyId, `incoming[${index}]`, item, ['check', 'expect']);
      if (item.expect !== 'borrower-metro-port') {
        refuse(policyId, `incoming[${index}] must expect 'borrower-metro-port'`);
      }
      return { check, expect: 'borrower-metro-port' };
    }
    onlyKeys(policyId, `incoming[${index}]`, item, ['check']);
    return { check } as IsolationIncomingCheck;
  });
}

/** Parse one policy; every list must be present, typed and non-empty. */
export function parseIsolationPolicy(
  policyId: string,
  raw: unknown,
): RuntimeCapabilityIsolationPolicy {
  const item = record(raw);
  if (!item) refuse(policyId, 'must be an object');
  onlyKeys(policyId, 'policy', item, [
    'requiresDedicated',
    'allowDeviceWipe',
    'outgoing',
    'postconditions',
    'incoming',
  ]);
  if (typeof item.requiresDedicated !== 'boolean') {
    refuse(policyId, 'must declare requiresDedicated');
  }
  if (item.allowDeviceWipe !== undefined && typeof item.allowDeviceWipe !== 'boolean') {
    refuse(policyId, 'allowDeviceWipe must be a boolean');
  }
  const policy: RuntimeCapabilityIsolationPolicy = {
    id: policyId,
    requiresDedicated: item.requiresDedicated,
    ...(item.allowDeviceWipe ? { allowDeviceWipe: true } : {}),
    outgoing: parseOutgoing(policyId, item.outgoing),
    postconditions: parsePostconditions(policyId, item.postconditions),
    incoming: parseIncoming(policyId, item.incoming),
  };
  const wipes = policy.outgoing.some(
    (step) => step.step === 'reset-keychain' || step.step === 'erase-device',
  );
  if (wipes && !(policy.requiresDedicated && policy.allowDeviceWipe)) {
    refuse(policyId, 'may only reset or erase a device with requiresDedicated and allowDeviceWipe');
  }
  return policy;
}

/** Validate a project's `isolation_policies` map. */
export function parseIsolationPolicies(
  raw: unknown,
  projectConfig: string,
): Record<string, RuntimeCapabilityIsolationPolicy> {
  if (raw === undefined) return {};
  const map = record(raw);
  if (!map) throw new Error(`${projectConfig}: isolation_policies must be an object`);
  return Object.fromEntries(
    Object.entries(map).map(([id, value]) => [id, parseIsolationPolicy(id, value)]),
  );
}

function has<T extends { check: string }>(list: readonly T[], check: string): boolean {
  return list.some((item) => item.check === check);
}

/**
 * The class floor (B5.1 table): every class cleans app data, uninstalls the
 * test apps and proves stores empty, the device healthy and no lease port
 * mapping left; every admission runs the trusted preflight and a marker
 * round-trip. Android also removes the lease's `adb reverse` mappings and
 * verifies the borrower's Metro endpoint.
 */
export function assertIsolationClassFloor(
  policy: RuntimeCapabilityIsolationPolicy,
  deviceClass: SharedDeviceClass,
): void {
  const steps = new Set(policy.outgoing.map((step) => step.step));
  const missing: string[] = [];
  for (const step of ['clear-app-data', 'uninstall-app'])
    if (!steps.has(step as never)) missing.push(`outgoing ${step}`);
  for (const check of ['apps-absent', 'stores-empty', 'no-lease-port-mappings', 'device-healthy'])
    if (!has(policy.postconditions, check)) missing.push(`postcondition ${check}`);
  for (const check of ['trusted-preflight', 'marker-absent', 'marker-written'])
    if (!has(policy.incoming, check)) missing.push(`incoming ${check}`);
  if (deviceClass !== 'ios-simulator') {
    if (!steps.has('remove-port-mappings')) missing.push('outgoing remove-port-mappings');
    if (!has(policy.incoming, 'endpoint-bound')) missing.push('incoming endpoint-bound');
  }
  const uninstalled = new Set(
    policy.outgoing.flatMap((step) => (step.step === 'uninstall-app' ? step.bundleIds : [])),
  );
  const proven = new Set(
    policy.postconditions.flatMap((check) =>
      check.check === 'apps-absent' ? check.bundleIds : [],
    ),
  );
  for (const id of uninstalled) if (!proven.has(id)) missing.push(`apps-absent ${id}`);
  if (missing.length) {
    refuse(policy.id, `is weaker than the ${deviceClass} floor: missing ${missing.join(', ')}`);
  }
}
