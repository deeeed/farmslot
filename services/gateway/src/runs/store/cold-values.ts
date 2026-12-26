// runs/store/cold-values.ts — finished runs keep their large values compressed until read
import { deflateRawSync, inflateRawSync } from 'node:zlib';

import { isTerminalRunStatus, type Run } from '@farmslot/protocol';

/** JSON length above which a finished run's value is held compressed, outside the V8 heap. */
const COLD_VALUE_MIN_CHARS = 2048;
/** Values decoded by the peek in progress, by their compressed bytes; undefined outside one. */
let peeked: Map<Uint8Array, unknown> | undefined;

/**
 * Run a synchronous read that keeps no reference it will change: cold values it touches are
 * decoded for it alone and stay cold. Any other read puts the value back for good, so that a
 * caller changing it in place changes the run.
 */
export function peekColdValues<T>(read: () => T): T {
  if (peeked) return read();
  peeked = new Map();
  try {
    return read();
  } finally {
    peeked = undefined;
  }
}

function coolValue(owner: object, key: string, value: unknown): void {
  if (typeof value !== 'object' && typeof value !== 'string') return;
  const json = JSON.stringify(value);
  if (json.length <= COLD_VALUE_MIN_CHARS) return;
  // zlib returns a slice of its 16 KiB work buffer; an exact copy lets that buffer go.
  const packed = new Uint8Array(deflateRawSync(json, { level: 1 }));
  const settle = (settled: unknown): void => {
    Object.defineProperty(owner, key, {
      value: settled,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  };
  Object.defineProperty(owner, key, {
    enumerable: true,
    configurable: true,
    get: () => {
      if (peeked?.has(packed)) return peeked.get(packed);
      const decoded: unknown = JSON.parse(inflateRawSync(packed).toString());
      if (peeked) peeked.set(packed, decoded);
      else settle(decoded);
      return decoded;
    },
    set: settle,
  });
}

function coolValues(owner: object | null | undefined): void {
  if (owner) for (const [key, value] of Object.entries(owner)) coolValue(owner, key, value);
}

/**
 * Hold a finished run's large values compressed. Only for a record just parsed from its JSON
 * that nothing else references yet: a value someone already holds would no longer be the run's.
 */
export function coolFinishedRun(run: Run): void {
  if (!isTerminalRunStatus(run.status)) return;
  // Lists of steps, decisions and contexts stay, as do the objects a run holds: every scan of the
  // store reads those. Only the large values inside them are cold.
  for (const [key, value] of Object.entries(run)) {
    if (key === 'steps' || key === 'decisions' || key === 'agentContexts') continue;
    if (typeof value === 'object' && !Array.isArray(value)) coolValues(value);
    else coolValue(run, key, value);
  }
  for (const context of run.agentContexts ?? []) coolValues(context);
  for (const step of run.steps ?? []) coolValues(step.outputs);
  for (const decision of run.decisions ?? []) coolValues(decision.payload);
}
