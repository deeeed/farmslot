import type { NativeAttachmentKind, NativeProcessExitEvidence } from '@farmslot/protocol';

import { JsonLineProcess, NativeRequestRefused } from './process.js';
import type { NativeAdapterOptions } from './types.js';

export type PiRecord = Record<string, unknown>;

export function piOptionalRecord(value: unknown): PiRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as PiRecord)
    : undefined;
}

/**
 * Derive Pi's declared attachment kinds strictly from Pi's reported model metadata.
 * Fails closed on vision/audio when `state.model.input` does not explicitly include them
 * (e.g. local text-only models or older Pi builds that omit `input`).
 */
export function piDeclaredAttachments(stateModel: PiRecord): NativeAttachmentKind[] {
  const inputs = Array.isArray(stateModel.input)
    ? stateModel.input.filter((item): item is string => typeof item === 'string')
    : [];
  const kinds: NativeAttachmentKind[] = [];
  if (inputs.includes('image')) kinds.push('image');
  if (inputs.includes('audio')) kinds.push('audio');
  kinds.push('document');
  return kinds;
}

export function piSessionStartedData(
  state: PiRecord,
  stateModel: PiRecord,
  requestedModel?: string,
): PiRecord {
  const confirmedModel =
    requestedModel ?? (typeof stateModel.id === 'string' ? stateModel.id : undefined);
  return {
    identityConfirmed: true,
    sessionPath: typeof state.sessionFile === 'string' ? state.sessionFile : undefined,
    ...(confirmedModel ? { model: confirmedModel } : {}),
  };
}

export function validatePiRequestedModel(
  requestedModel: string | undefined,
  stateModel: PiRecord,
  thinkingPattern: RegExp,
): void {
  if (!requestedModel) return;
  const requested = requestedModel.replace(thinkingPattern, '');
  const selected = requested.includes('/')
    ? `${String(stateModel.provider)}/${String(stateModel.id)}`
    : stateModel.id;
  if (selected !== requested) throw new Error(`Pi model is unavailable: ${requestedModel}`);
}

/**
 * Pi's JSONL RPC (`pi --mode rpc`): a command carries a string `id`, and Pi answers it with one
 * `response` record. Every other record goes to `onRecord`.
 */
export class PiRpc {
  private process: JsonLineProcess;
  private nextId = 0;
  private pending = new Map<
    string,
    { resolve(value: unknown): void; reject(error: Error): void; timer?: NodeJS.Timeout }
  >();
  // A reply that arrives after its request timed out is dropped, not a protocol failure.
  private expired = new Set<string>();

  constructor(
    options: Pick<
      NativeAdapterOptions,
      'cwd' | 'env' | 'onSpawn' | 'onProcessSnapshot' | 'signal' | 'processSandbox'
    > & { executable: string },
    args: string[],
    onRecord: (record: PiRecord) => void,
    onExit: (
      error: Error | undefined,
      stopped: boolean,
      evidence: NativeProcessExitEvidence,
    ) => void,
  ) {
    this.process = new JsonLineProcess(
      options.executable,
      args,
      options,
      (message) => {
        if (message.type !== 'response') {
          onRecord(message);
          return;
        }
        const id = typeof message.id === 'string' ? message.id : undefined;
        if (id !== undefined && this.expired.delete(id)) return;
        const request = id === undefined ? undefined : this.pending.get(id);
        // A response without a known ID (such as a parse failure) breaks correlation.
        if (!request) throw new Error(`Pi sent an unmatched ${String(message.command)} response`);
        this.pending.delete(id!);
        clearTimeout(request.timer);
        if (message.success === true) request.resolve(message.data);
        else
          request.reject(
            new NativeRequestRefused(
              `Pi ${String(message.command)} failed: ${String(message.error)}`,
            ),
          );
      },
      (error, stopped, evidence) => {
        for (const request of this.pending.values()) {
          clearTimeout(request.timer);
          request.reject(error ?? new Error('Pi process closed'));
        }
        this.pending.clear();
        onExit(error, stopped, evidence);
      },
    );
  }

  /** `timeoutMs` null waits for the reply, as AcpRpc's does. */
  request(record: PiRecord, timeoutMs: number | null = 30_000): Promise<unknown> {
    const id = `farmslot-pi-${++this.nextId}`;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              this.pending.delete(id);
              this.expired.add(id);
              reject(new Error(`Pi ${String(record.type)} timed out; acceptance is unknown`));
            }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.process.write({ id, ...record });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  write(record: PiRecord): void {
    this.process.write(record);
  }
  close(): Promise<void> {
    return this.process.close();
  }
}
