// project-child.ts: start `farmslot internal project-operation` detached, and read what it reports.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';

import type { ProjectChildEvent, ProjectChildRequest, ProjectOperation } from '@farmslot/protocol';

import { farmslotRoot } from '../projects/repo-root.js';

import {
  type GroupExit,
  type GuardTiming,
  packChildEnv,
  ProcessGroupGuard,
} from './process-guard.js';

export type ChildRequest = ProjectChildRequest extends infer T
  ? T extends unknown
    ? Omit<T, 'eventsFile'>
    : never
  : never;

const eventsFile = (dir: string) => path.join(dir, 'events.jsonl');

/** Start the child in `dir`, a private directory that outlives a gateway restart. */
export function startProjectChild(
  dir: string,
  request: ChildRequest,
  timeoutMs: number,
  onExit: (exit: GroupExit) => void,
  timing?: GuardTiming,
): ProcessGroupGuard {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const events = eventsFile(dir);
  fs.writeFileSync(events, '', { mode: 0o600 });
  const requestFile = path.join(dir, 'request.json');
  fs.writeFileSync(requestFile, JSON.stringify({ ...request, eventsFile: events }), {
    mode: 0o600,
  });
  const log = fs.openSync(path.join(dir, 'child.log'), 'a', 0o600);
  const script =
    'source "$1/scripts/lib/resolve-farmslot-cli.sh" && exec "$FARMSLOT_CLI" internal project-operation "$2"';
  try {
    const child = spawn(
      'bash',
      ['-c', script, 'farmslot-project-operation', farmslotRoot(), requestFile],
      {
        cwd: dir,
        env: packChildEnv(process.env),
        detached: true,
        stdio: ['ignore', 'ignore', log],
      },
    );
    const guard = new ProcessGroupGuard(child.pid ?? 0, onExit, timing);
    guard.follow(child, timeoutMs);
    return guard;
  } finally {
    fs.closeSync(log);
  }
}

export interface ChildProgress {
  steps: ProjectOperation['steps'];
  activity?: string;
  /** The last line of a child that finished. */
  outcome?: Exclude<ProjectChildEvent, { type: 'step' | 'info' }>;
}

const ACTIVITY_CHARS = 300;

/** Everything the child reported so far. A half-written last line waits for the next read. */
export function readChildProgress(dir: string): ChildProgress {
  const file = eventsFile(dir);
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
  const progress: ChildProgress = { steps: [] };
  for (const line of text.slice(0, text.lastIndexOf('\n') + 1).split('\n')) {
    if (!line) continue;
    const event = JSON.parse(line) as ProjectChildEvent;
    if (event.type === 'step') {
      const { label, detail } = event;
      progress.steps.push({ label, ...(detail ? { detail } : {}) });
      delete progress.activity;
    } else if (event.type === 'info') progress.activity = event.message.slice(0, ACTIVITY_CHARS);
    else progress.outcome = event;
  }
  return progress;
}

/**
 * Calls `changed` for what the child wrote so far and while it writes more. The exit of the child is
 * what ends an operation.
 */
export function watchChildProgress(dir: string, changed: () => void): fs.FSWatcher {
  let pending = false;
  const read = () => {
    if (pending) return;
    pending = true;
    // One read for a burst of lines.
    setTimeout(() => {
      pending = false;
      changed();
    }, 100).unref();
  };
  const watcher = fs.watch(eventsFile(dir), { persistent: false }, read);
  // The child may have written before the watch began, or while no gateway ran.
  read();
  return watcher;
}
