// One JSON sidecar per session outline under the farm home. The session's journal is never opened.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { isRecord, type NativeSessionOutline } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { writeAtomicJSON } from '../core/atomic-json.js';
import { isGatewayTestProcess, isolatedTestPath } from '../core/isolated-test-path.js';

export interface OutlineTarget {
  owner: string;
  executionNodeId: string;
  sessionId: string;
}

export interface StoredOutline {
  version: 1;
  /** Model chosen for this session only. */
  model?: string;
  outline?: NativeSessionOutline;
  error?: string;
  /** Model of the failed calls; another one starts without a pause. */
  failedModel?: string;
  failures?: number;
  retryAt?: string;
}

const EMPTY: StoredOutline = { version: 1 };

export function defaultOutlineDirectory(): string {
  return isGatewayTestProcess(process.env, process.argv)
    ? isolatedTestPath('farmslot-native-session-outlines')
    : path.join(currentFarmPaths('gateway').home, 'state', 'native-session-outlines');
}

function isStoredOutline(value: unknown): value is StoredOutline {
  if (!isRecord(value) || value.version !== 1) return false;
  const { outline } = value;
  return (
    outline === undefined ||
    (isRecord(outline) &&
      typeof outline.coveredThrough === 'number' &&
      Array.isArray(outline.chapters))
  );
}

export class OutlineStore {
  private readonly writes = new Map<string, Promise<StoredOutline>>();

  constructor(private readonly directory = defaultOutlineDirectory()) {}

  private file({ owner, executionNodeId, sessionId }: OutlineTarget): string {
    const name = createHash('sha256')
      .update(JSON.stringify([owner, executionNodeId, sessionId]))
      .digest('hex');
    return path.join(this.directory, `${name}.json`);
  }

  async read(target: OutlineTarget): Promise<StoredOutline> {
    let raw: string;
    try {
      raw = await readFile(this.file(target), 'utf8');
    } catch (error) {
      // No refresh ran and no model was chosen for this session yet.
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return EMPTY;
      throw error;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return isStoredOutline(parsed) ? parsed : EMPTY;
    } catch (error) {
      // Titles can be written again, so a damaged sidecar counts as none.
      if (error instanceof SyntaxError) return EMPTY;
      throw error;
    }
  }

  /** Changes what is stored now, one change at a time per session. */
  update(
    target: OutlineTarget,
    change: (stored: StoredOutline) => StoredOutline,
  ): Promise<StoredOutline> {
    const file = this.file(target);
    const write = async () => {
      const next = change(await this.read(target));
      await writeAtomicJSON(file, next);
      return next;
    };
    // A failed change was reported to whoever asked for it and does not hold up the next one.
    const result = (this.writes.get(file) ?? Promise.resolve()).then(write, write);
    this.writes.set(file, result);
    const done = () => {
      if (this.writes.get(file) === result) this.writes.delete(file);
    };
    void result.then(done, done);
    return result;
  }
}
