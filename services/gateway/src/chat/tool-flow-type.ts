import type { FlowType } from '@farmslot/protocol';

/** Flow types a co-pilot tool may name. */
const FLOW_TYPES = [
  'fix-bug',
  'review-pr',
  'dev',
  'pr-complete',
  'update-branch',
] as const satisfies readonly FlowType[];

export function parseFlowType(value: unknown): FlowType | undefined {
  if (typeof value !== 'string') return undefined;
  return FLOW_TYPES.find((flowType) => flowType === value);
}
