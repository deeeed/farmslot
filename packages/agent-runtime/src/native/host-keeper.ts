import { existsSync, type FSWatcher, watch } from 'node:fs';
import { join } from 'node:path';

import { defaultDrainLog } from './host-drain-rehydrate.js';
import type { HostIdentity } from './ipc.js';
import { alive, readJson, type RecordedProcess, recordedProcessAlive } from './storage.js';

const CHECK_MS = 15_000;
/** How long a read waits for a host that is coming back; its caller's own timeout is longer. */
const READ_WAIT_MS = 20_000;
/** Shorter than READ_WAIT_MS, so a read outlasts the first waits. */
const FIRST_RETRY_MS = 10_000;
const LONGEST_RETRY_MS = 10 * 60_000;
/** A host that ran this long after its start isn't dying at each one: the waits start over. */
const SETTLED_MS = 60_000;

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
 * What a home's files say about its host. `none` for a home that never had one; `changing` while
 * a supervisor that still owns the home starts its host, or stops it; `gone` once no supervisor
 * does, whatever stopped it.
 */
export function nativeHostPresence(root: string): 'none' | 'running' | 'changing' | 'gone' {
  // The first supervisor start creates the log, and nothing removes it.
  if (!existsSync(join(root, 'host.log'))) return 'none';
  const host = readIfPresent<HostIdentity>(join(root, 'host.json'));
  if (host && alive(host.pid) && existsSync(join(root, 'ready.json')) && existsSync(host.socket))
    return 'running';
  const owner = readIfPresent<RecordedProcess>(join(root, 'lock', 'owner.json'));
  return owner && recordedProcessAlive(owner) ? 'changing' : 'gone';
}

export interface NativeHostKeeperOptions {
  checkMs?: number;
  now?: () => number;
  onLog?: (level: 'info' | 'warn', message: string) => void;
}

export interface KeptNativeHostClient {
  readonly root: string;
  warm(): Promise<void>;
  whenRestored?: () => Promise<void>;
}

/**
 * Starts a native host again after it went away, whether a refresh retired it, a signal stopped
 * it or it crashed. The service does this, not the stopped supervisor: that one only knows the
 * runtime and login environment it started with, which are what a refresh replaces.
 *
 * A clean stop removes files, so a watch reports it at once. A killed supervisor leaves its files
 * as they were, so a timer looks for that. A check of a running host reads one small file and
 * starts no process. While it runs, reads wait for a host that is coming back.
 */
export class NativeHostKeeper {
  private readonly checkMs: number;
  private readonly now: () => number;
  private readonly log: (level: 'info' | 'warn', message: string) => void;
  private timer?: ReturnType<typeof setInterval>;
  private watcher?: FSWatcher;
  private checking?: Promise<void>;
  private attempts = 0;
  /** When the host was first seen running, and first seen gone after that. */
  private upSince?: number;
  private lostAt?: number;
  private nextAttemptAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly client: KeptNativeHostClient,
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
    this.client.whenRestored = () => this.restored();
    void this.check();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.watcher?.close();
    this.watcher = undefined;
    this.client.whenRestored = undefined;
  }

  /** Resolves when the host runs, or when there is none to wait for: the caller then looks. */
  private async restored(): Promise<void> {
    const deadline = Date.now() + READ_WAIT_MS;
    while (this.timer && Date.now() < deadline) {
      await this.check();
      const presence = nativeHostPresence(this.client.root);
      if (presence === 'running' || presence === 'none') return;
      if (presence === 'gone' && this.nextAttemptAt - this.now() > deadline - Date.now()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Watches the home's own entries, once it exists; the timer covers a watch that fails. */
  private watchHome(): void {
    if (!this.timer || this.watcher || !existsSync(this.client.root)) return;
    const watcher = watch(this.client.root, { persistent: false }, () => void this.check());
    this.watcher = watcher;
    watcher.on('error', (error) => {
      this.log('warn', `[native] watching the native host failed: ${error.message}`);
      watcher.close();
      if (this.watcher === watcher) this.watcher = undefined;
    });
  }

  /** One check; a caller during it shares it. Never rejects. */
  check(): Promise<void> {
    this.checking ??= this.restore().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  private async restore(): Promise<void> {
    let started = false;
    try {
      this.watchHome();
      const presence = nativeHostPresence(this.client.root);
      const now = this.now();
      if (presence === 'running') {
        // Something else, such as a launch, brought a lost host back.
        if (this.lostAt !== undefined) this.upSince = this.lostAt = undefined;
        this.upSince ??= now;
      }
      if (presence !== 'gone') return;
      this.lostAt ??= now;
      if (now < this.nextAttemptAt) return;
      if (this.upSince !== undefined && this.lostAt - this.upSince >= SETTLED_MS) this.attempts = 0;
      await this.client.warm();
      started = true;
      this.log('info', '[native] the native host was gone; started it again');
    } catch (error) {
      // A later check tries again, and a launch still starts a host itself.
      const reason = error instanceof Error ? error.message : String(error);
      this.log('warn', `[native] could not bring the native host back: ${reason}`);
    }
    this.attempts += 1;
    this.lostAt = undefined;
    const now = this.now();
    this.upSince = started ? now : undefined;
    // The first loss of a started host is made good at once. One that dies soon after each
    // start, or doesn't start, waits longer every time.
    const waits = started ? this.attempts - 1 : this.attempts;
    this.nextAttemptAt = waits
      ? now + Math.min(FIRST_RETRY_MS * 2 ** (waits - 1), LONGEST_RETRY_MS)
      : now;
  }
}
