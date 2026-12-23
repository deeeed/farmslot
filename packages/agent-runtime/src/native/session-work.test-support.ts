import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { createWorkUnit, resolveWorkRoot } from '../observable-work/index.js';

import { SessionWorkObserver } from './session-work.js';

export type Row = Pick<
  NativeSessionInfo,
  'id' | 'cwd' | 'state' | 'startedAt' | 'workerManaged' | 'observableWorkStore'
>;

export function git(cwd: string, ...args: string[]): void {
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.org', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe' },
  );
}

/** Far above a notice's normal 0.2 s, for a loaded machine. */
const NOTICE_MS = 10_000;

/** A real worktree whose state directory is this test's own. */
export function worktree(t: TestContext) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'session-work-')));
  // An inherited explicit root would win over the state directory and receive these units.
  const { XDG_STATE_HOME, OBSERVABLE_WORK_ROOT } = process.env;
  process.env.XDG_STATE_HOME = path.join(base, 'state');
  delete process.env.OBSERVABLE_WORK_ROOT;
  const observer = new SessionWorkObserver();
  const waiting = new Map<() => void, NodeJS.Timeout>();
  const release = () => {
    for (const deadline of waiting.values()) clearTimeout(deadline);
    const resolves = [...waiting.keys()];
    waiting.clear();
    return resolves;
  };
  observer.onChange(() => release().forEach((resolve) => resolve()));
  /**
   * Resolves with the next change notice; the file watch is what delivers it. The observer never
   * keeps a process alive, so the deadline is also what holds the event loop open meanwhile.
   */
  const nextChange = () =>
    new Promise<void>((resolve, reject) => {
      const expire = () => reject(new Error(`No change notice within ${NOTICE_MS} ms`));
      waiting.set(resolve, setTimeout(expire, NOTICE_MS));
    });
  t.after(() => {
    observer.close();
    release();
    if (XDG_STATE_HOME === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = XDG_STATE_HOME;
    if (OBSERVABLE_WORK_ROOT === undefined) delete process.env.OBSERVABLE_WORK_ROOT;
    else process.env.OBSERVABLE_WORK_ROOT = OBSERVABLE_WORK_ROOT;
    rmSync(base, { recursive: true, force: true });
  });
  const cwd = path.join(base, 'repo');
  mkdirSync(cwd);
  git(cwd, 'init', '-q');
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'first');
  const { path: root } = resolveWorkRoot({ cwd });
  assert.ok(root.startsWith(path.join(base, 'state')));
  const row: Row = { id: randomUUID(), cwd, state: 'idle' };
  const read = async (extra: Partial<Row> = {}) =>
    (await observer.list([{ ...row, ...extra }], 'me'))[0]?.observableWork;
  /** Reads again on each notice: one change can take several, as a proof writes several files. */
  const until = async (reached: (unit: Awaited<ReturnType<typeof read>>) => boolean) => {
    for (;;) {
      const changed = nextChange();
      const unit = await read();
      if (reached(unit)) return unit;
      await changed;
    }
  };
  return { base, cwd, root, observer, row, read, nextChange, until };
}

/** Past the read that follows each new watch: from here on only the watch itself can report. */
export const settled = () => new Promise((resolve) => setTimeout(resolve, 500));

export const start = (root: string, extra = {}) =>
  createWorkUnit(
    { producer: 'org.example.agent', title: 'Ship it', state: 'running', ...extra },
    { root },
  );

export function treeDigest(directory: string): string {
  const hash = createHash('sha256');
  for (const name of readdirSync(directory, { recursive: true, encoding: 'utf8' }).sort()) {
    const file = path.join(directory, name);
    const stats = statSync(file);
    hash.update(`${name}:${stats.mtimeMs}:${stats.ino}`);
    if (stats.isFile()) hash.update(readFileSync(file));
  }
  return hash.digest('hex');
}
