import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { defaultDrainLog } from './host-drain-rehydrate.js';
import type { HostIdentity } from './ipc.js';
import { alive, readJson, type RecordedProcess, recordedProcessAlive } from './storage.js';

const CHECK_MS = 15_000;
const FIRST_RETRY_MS = 30_000;
const LONGEST_RETRY_MS = 10 * 60_000;
/** After this long without an attempt, the waits start over from the shortest. */
const SETTLED_MS = 3 * LONGEST_RETRY_MS;

function readIfPresent<T>(file: string): T | undefined {
  try {
    return readJson<T>(file);
  } catch (error) {
    // A stopping or starting supervisor removes and writes these files: absence is a state here.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Whether the host this home had is gone, whatever stopped it. False for a home that never had
 * one, and while a supervisor still owns the home: it is starting its host, or stopping it.
 */
export function nativeHostGone(root: string): boolean {
  // The first supervisor start creates the log, and nothing removes it.
  if (!existsSync(join(root, 'host.log'))) return false;
  const host = readIfPresent<HostIdentity>(join(root, 'host.json'));
  if (host && alive(host.pid) && existsSync(join(root, 'ready.json')) && existsSync(host.socket))
    return false;
  const owner = readIfPresent<RecordedProcess>(join(root, 'lock', 'owner.json'));
  return !owner || !recordedProcessAlive(owner);
}

export interface NativeHostKeeperOptions {
  checkMs?: number;
  now?: () => number;
  onLog?: (level: 'info' | 'warn', message: string) => void;
}

/**
 * Starts a native host again after it went away. Reads never start one, so without this a lost
 * host stays away, its sessions unreadable, until something launches.
 *
 * It checks on a timer because a killed supervisor leaves its files as they were, so no file
 * event reports it. A check of a running host reads one small file and starts no process.
 */
export class NativeHostKeeper {
  private readonly checkMs: number;
  private readonly now: () => number;
  private readonly log: (level: 'info' | 'warn', message: string) => void;
  private timer?: ReturnType<typeof setInterval>;
  private checking?: Promise<void>;
  private attempts = 0;
  private lastAttemptAt = Number.NEGATIVE_INFINITY;
  private nextAttemptAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly client: { readonly root: string; warm(): Promise<void> },
    options: NativeHostKeeperOptions = {},
  ) {
    this.checkMs = options.checkMs ?? CHECK_MS;
    this.now = options.now ?? Date.now;
    this.log = options.onLog ?? defaultDrainLog;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), this.checkMs);
    this.timer.unref();
    void this.check();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One check; a caller during it shares it. Never rejects. */
  check(): Promise<void> {
    this.checking ??= this.restore().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  private async restore(): Promise<void> {
    const started = this.now();
    if (started < this.nextAttemptAt) return;
    try {
      if (!nativeHostGone(this.client.root)) return;
      await this.client.warm();
      this.log('info', '[native] the native host was gone; started it again');
    } catch (error) {
      // A later check tries again, and a launch still starts a host itself.
      const reason = error instanceof Error ? error.message : String(error);
      this.log('warn', `[native] could not bring the native host back: ${reason}`);
    }
    // A host that dies right after each start waits longer every time, like a failed start.
    this.attempts = started - this.lastAttemptAt >= SETTLED_MS ? 1 : this.attempts + 1;
    this.lastAttemptAt = started;
    this.nextAttemptAt =
      this.now() + Math.min(FIRST_RETRY_MS * 2 ** (this.attempts - 1), LONGEST_RETRY_MS);
  }
}
