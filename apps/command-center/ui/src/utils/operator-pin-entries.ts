import type { OperatorPin } from '@farmslot/protocol';

import type { StoredPin } from './pinned-slots.js';

/** The synced form: the same on every browser, so without this browser's workspace scope. */
export function pinEntry(pin: StoredPin): unknown {
  const label = 'label' in pin ? pin.label : undefined;
  const createdAt = Number.isNaN(Date.parse(pin.createdAt)) ? new Date(0).toJSON() : pin.createdAt;
  const fields = { createdAt, ...(label ? { label } : {}) };
  if ('copilot' in pin) return { kind: 'copilot', pinned: pin.pinned, ...fields };
  if ('slotId' in pin) return { kind: 'slot', slotId: pin.slotId, ...fields };
  if ('runId' in pin) return { kind: 'run', runId: pin.runId, ...fields };
  const { nativeSessionId, executionNodeId } = pin;
  return { kind: 'native', nativeSessionId, executionNodeId, ...fields };
}

export function storedPin(pin: OperatorPin): StoredPin {
  const { kind: _kind, ...fields } = pin;
  const stored = { ...fields, updatedAt: fields.createdAt };
  if ('pinned' in stored) return { ...stored, copilot: true };
  return stored;
}
