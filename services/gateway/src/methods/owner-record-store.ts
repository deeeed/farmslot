// One personal file per exact principal generation (ADR-051).
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { isRecord, type Principal } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { GatewayMethodError } from '../core/method-error.js';
import { atomicWriteTextFile } from '../run-engine/diff-artifact-utils.js';
import { principalOwnerKey } from '../security/work-originator.js';

export interface RecordOwner {
  principalId: string;
  principalGeneration: number;
}

export function recordOwnerOf(principal: Principal): RecordOwner {
  return { principalId: principal.id, principalGeneration: principal.generation ?? 0 };
}

interface OwnerRecordOptions<T> {
  /** Folder under the farm configuration. */
  directory: string;
  /** What the file holds, in error messages. */
  label: string;
  /** The stored value, or undefined when the file is unreadable. */
  parse(stored: Record<string, unknown>): T | undefined;
  serialize(value: T): object;
  empty: T;
}

export class OwnerRecordStore<T> {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: OwnerRecordOptions<T>) {}

  /** Reads and read-modify-writes run one at a time, so concurrent clients never lose an update. */
  inOrder<R>(operation: () => Promise<R>): Promise<R> {
    const result = this.tail.then(operation, operation);
    this.tail = result;
    return result;
  }

  async read(owner: RecordOwner): Promise<T> {
    const { label, empty } = this.options;
    const file = this.path(owner);
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (error) {
      // Nothing saved yet.
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return empty;
      throw error;
    }
    const saved = this.parse(raw, owner);
    if (saved === undefined)
      throw new GatewayMethodError('INVALID_STATE', `The saved ${label} file is unreadable`, {
        userAction: `move ${file} aside, then choose your ${label} again`,
      });
    return saved;
  }

  async write(owner: RecordOwner, value: T): Promise<void> {
    const file = this.path(owner);
    await mkdir(path.dirname(file), { recursive: true });
    const stored = { version: 1, ...owner, ...this.options.serialize(value) };
    await atomicWriteTextFile(file, `${JSON.stringify(stored, null, 2)}\n`);
  }

  private path({ principalId, principalGeneration }: RecordOwner): string {
    const key = principalOwnerKey({ ownerId: principalId, ownerGeneration: principalGeneration });
    const name = createHash('sha256').update(key).digest('hex');
    return path.join(currentFarmPaths('gateway').config, this.options.directory, `${name}.json`);
  }

  private parse(raw: string, owner: RecordOwner): T | undefined {
    let stored: unknown;
    try {
      stored = JSON.parse(raw);
    } catch {
      // The caller reports an unreadable file; it is never replaced with an empty record.
      return undefined;
    }
    return isRecord(stored) &&
      stored.version === 1 &&
      stored.principalId === owner.principalId &&
      stored.principalGeneration === owner.principalGeneration
      ? this.options.parse(stored)
      : undefined;
  }
}
