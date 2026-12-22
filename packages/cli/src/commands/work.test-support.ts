import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Command } from 'commander';

import type { WorkSnapshot } from '@farmslot/agent-runtime/observable-work';

import { OutputContext } from '../output.js';

import { registerWorkCommand } from './work.js';

const BIN = fileURLToPath(new URL('../../bin/farmslot.mjs', import.meta.url));

export interface Envelope {
  status: string;
  exitCode: number;
  data: {
    snapshot: WorkSnapshot;
    next: string;
    replyCommand?: string;
    units: WorkSnapshot[];
    verifiedPass: boolean;
    byteIntegrity: string;
    executionOutcome: string;
    summary: string;
    outcomeSource?: string;
    reasons: string[];
    outcome?: string;
    passed?: boolean;
    digest?: string;
    verifyCommand?: string;
    target?: { repo: string; revision: string; source: string } | null;
  };
  error: {
    code: string;
    message: string;
    userAction: string;
    details?: { id?: string; currentSeq?: number };
  };
}

interface CallOptions {
  cwd?: string;
  input?: string;
  /** Added to the call's environment; undefined removes a name. */
  extraEnv?: NodeJS.ProcessEnv;
}

export function setup(t: TestContext) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'farmslot-work-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const checkout = path.join(home, 'checkout');
  mkdirSync(checkout);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    FARMSLOT_HOME: path.join(home, 'farm'),
    XDG_STATE_HOME: path.join(home, 'state'),
  };
  delete env.OBSERVABLE_WORK_ROOT;
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: checkout, env: { PATH: process.env.PATH, HOME: home } });
  git('init', '-q');
  /** The real CLI as an agent's shell runs it: no terminal, JSON on stdout. */
  const work = (args: string[], { cwd = checkout, input, extraEnv = {} }: CallOptions = {}) =>
    new Promise<Envelope & { code: number | null }>((resolve, reject) => {
      const child = spawn(process.execPath, [BIN, 'work', ...args], {
        cwd,
        env: { ...env, ...extraEnv },
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', (chunk) => (stdout += String(chunk)));
      child.stderr!.on('data', (chunk) => (stderr += String(chunk)));
      child.on('error', reject);
      child.on('close', (code) => {
        try {
          resolve({ code, ...(JSON.parse(stdout) as Envelope) });
        } catch {
          reject(new Error(`exit ${code}, not one JSON document: ${stdout}\n${stderr}`));
        }
      });
      child.stdin?.end(input);
    });
  return { home, checkout, git, work };
}

/** The same command tree in this process, for the cases that need no real stdin or exit. */
export function inProcess(t: TestContext) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'farmslot-work-')));
  const { OBSERVABLE_WORK_ROOT: inherited } = process.env;
  process.env.OBSERVABLE_WORK_ROOT = path.join(home, 'root');
  t.after(() => {
    if (inherited === undefined) delete process.env.OBSERVABLE_WORK_ROOT;
    else process.env.OBSERVABLE_WORK_ROOT = inherited;
    rmSync(home, { recursive: true, force: true });
  });
  const work = async (args: string[]): Promise<Envelope & { code: number | undefined }> => {
    const program = new Command('farmslot').option('--json').exitOverride();
    registerWorkCommand(program);
    // The test runner reports over stdout, so the document is taken before it is written there.
    let printed: unknown;
    const write = t.mock.method(OutputContext.prototype, 'writeJson', (data: unknown) => {
      printed = data;
    });
    const before = process.exitCode;
    process.exitCode = 0;
    try {
      await program.parseAsync(['node', 'farmslot', 'work', ...args, '--json']);
      return { code: Number(process.exitCode), ...(printed as Envelope) };
    } finally {
      write.mock.restore();
      process.exitCode = before;
    }
  };
  return { home, work };
}
