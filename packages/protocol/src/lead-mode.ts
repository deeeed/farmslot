/**
 * Who answers a plain message typed in the Command Bar. Only the operator's own Lead Mode control
 * sets it: no card may propose one, since it decides which session reads what the operator types.
 */
export type LeadMode =
  | {
      /** The built-in Co-Pilot. It stays idle, at no cost, until a message wakes it. */
      mode: 'copilot';
    }
  | {
      /** One chat session the operator already runs. */
      mode: 'pinned';
      executionNodeId: string;
      sessionId: string;
      /** Its name when it was pinned, shown while the session list loads. */
      label?: string;
    }
  | {
      /** No lead: a plain message starts a new chat. */
      mode: 'off';
    };

export const DEFAULT_LEAD_MODE: LeadMode = { mode: 'copilot' };

export const MAX_LEAD_LABEL_LENGTH = 120;

const SESSION_REF = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

function isSessionRef(value: unknown): value is string {
  return typeof value === 'string' && SESSION_REF.test(value);
}

function isLeadLabel(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === 'string' &&
      value.length <= MAX_LEAD_LABEL_LENGTH &&
      !/[\u0000-\u001f]/.test(value))
  );
}

/** Strict: a known mode with exactly the fields that mode has. */
export function isLeadMode(value: unknown): value is LeadMode {
  if (typeof value !== 'object' || value === null || !('mode' in value)) return false;
  const keys = Object.keys(value);
  if (value.mode === 'copilot' || value.mode === 'off') return keys.length === 1;
  return (
    value.mode === 'pinned' &&
    'executionNodeId' in value &&
    'sessionId' in value &&
    isSessionRef(value.executionNodeId) &&
    isSessionRef(value.sessionId) &&
    (!('label' in value) || isLeadLabel(value.label)) &&
    keys.every((key) => ['mode', 'executionNodeId', 'sessionId', 'label'].includes(key))
  );
}
