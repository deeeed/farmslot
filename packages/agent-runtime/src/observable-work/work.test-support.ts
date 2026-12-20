import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { JsonObject } from './json.js';

export function temporaryDirectory(t: TestContext, name = 'observable-work-'): string {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), name)));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

export const initial = (extra: JsonObject = {}): JsonObject => ({
  producer: 'org.example.agent',
  title: 'Check invoice rounding',
  state: 'running',
  ...extra,
});

export const question = {
  state: 'blocked',
  ask: { text: 'Keep the old rows?', choices: { keep: 'Keep them', skip: 'Skip them' } },
};

export interface WorkerCall {
  root: string;
  id: string;
  seq: number;
  verb: 'put' | 'reply' | 'resolve';
  value: string;
  strategy?: 'native' | 'helper';
  /** SIGKILL itself just before the rename, just after it, or after the sync. */
  dieAt?: 'before-rename' | 'after-rename' | 'before-acknowledgement';
}
export interface WorkerResult {
  signal: NodeJS.Signals | null;
  exitCode?: number;
  seq?: number;
}

const WORKER = fileURLToPath(new URL('./work-worker.test-support.ts', import.meta.url));

/** Start every call in its own process, hold them at a gate, then release them together. */
export async function raceWorkers(t: TestContext, calls: WorkerCall[]): Promise<WorkerResult[]> {
  const children: ChildProcess[] = [];
  t.after(() => children.forEach((child) => child.kill('SIGKILL')));
  const running = calls.map((call) => {
    const child = spawn(process.execPath, ['--import', 'tsx', WORKER, JSON.stringify(call)], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    children.push(child);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const exited = new Promise<NodeJS.Signals | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (_code, signal) => resolve(signal));
    });
    return { child, lines, exited };
  });
  for (const { lines } of running) {
    const { value } = await lines.next();
    if (value !== 'ready') throw new Error(`worker did not start: ${String(value)}`);
  }
  for (const { child } of running) child.stdin.end('go');
  return Promise.all(
    running.map(async ({ lines, exited }) => {
      const { value } = await lines.next();
      const signal = await exited;
      return { signal, ...(value ? (JSON.parse(value) as Omit<WorkerResult, 'signal'>) : {}) };
    }),
  );
}
