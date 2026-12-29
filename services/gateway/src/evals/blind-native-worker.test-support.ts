// A real blind capsule on a synthetic HOME for blind-native-worker.live.ts. The test process plays
// the native host: its own environment carries the operator secrets a worker must never receive.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { NativeSessionManager, type NativeWorkerLaunch } from '@farmslot/agent-runtime/native';
import { decodeNativeWorkerLaunch } from '@farmslot/agent-runtime/native/worker-launch';
import type { SafetyTier } from '@farmslot/protocol';

import { makeVars } from '../runners/test-fixtures.js';

import {
  type BlindGitSpec,
  type BlindTrialWorkerBoundary,
  buildBlindGitCommand,
} from './blind-git.js';
import { blindNativeLaunch } from './blind-native-worker.js';

export const darwin = { skip: process.platform !== 'darwin' };
export const realHome = os.homedir();
export const originalEnvironment = { ...process.env };
export const home = realpathSync(mkdtempSync(path.join(realHome, '.blind-native-home-')));
export const temporaryRoots = new Set<string>();
export const SECRETS = {
  GH_TOKEN: 'operator-gh-token',
  GITHUB_TOKEN: 'operator-github-token',
  SSH_AUTH_SOCK: path.join(home, 'agent.sock'),
  ANTHROPIC_API_KEY: 'operator-anthropic-key',
  FARMSLOT_GATEWAY_TOKEN: 'operator-gateway-token',
  UNRELATED_SECRET: 'operator-unrelated-secret',
};
for (const name of Object.keys(process.env))
  if (/^(CODEX|CLAUDE|PI_|FARMSLOT|GIT_|GEMINI|OPENAI|XDG_)/.test(name)) delete process.env[name];
Object.assign(process.env, SECRETS, {
  HOME: home,
  OPENAI_API_KEY: 'trial-model-key',
  CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
  CODEX_HOME: path.join(home, '.codex'),
  PYTHONDONTWRITEBYTECODE: '1',
});
after(() => {
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, originalEnvironment);
  for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

/** A Codex app-server stand-in: each turn is a shell command, its output the agent's message. */
const workerRunner = `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('fixture 1'); process.exit(0); }
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const thread = 'blind-thread';
let turn = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ id: m.id, result: {} });
  if (m.method === 'thread/start' || m.method === 'thread/resume')
    send({ id: m.id, result: { thread: { id: thread } } });
  if (m.method !== 'turn/start') return;
  const id = 'turn-' + ++turn;
  send({ id: m.id, result: { turn: { id } } });
  send({ method: 'turn/started', params: { threadId: thread, turn: { id } } });
  const run = require('node:child_process').spawnSync('/bin/sh', ['-c', m.params.input[0].text], { encoding: 'utf8' });
  const delta = JSON.stringify({ exit: run.status, out: run.stdout, err: run.stderr });
  send({ method: 'item/agentMessage/delta', params: { threadId: thread, itemId: 'text-' + turn, delta } });
  send({ method: 'turn/completed', params: { threadId: thread, turn: { id, status: 'completed' } } });
});
`;

export function write(file: string, text: string, mode = 0o600): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, { mode });
  return file;
}

export function blindGit(action: Parameters<typeof buildBlindGitCommand>[0], spec: BlindGitSpec) {
  const result = spawnSync('/bin/sh', ['-c', buildBlindGitCommand(action, spec)], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: os.tmpdir(),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
  assert.equal(result.status, 0, `${action}: ${result.stderr}`);
  return JSON.parse(result.stdout.trim().split('\n').at(-1)!) as Record<string, unknown>;
}

/** A slot checkout whose origin holds the reference answer, isolated exactly as preparation does. */
export function trial(
  t: TestContext,
  { noRecipes, noSkills }: Pick<BlindTrialWorkerBoundary, 'noRecipes' | 'noSkills'> = {},
) {
  const root = mkdtempSync(path.join(home, 'work-'));
  const repo = path.join(root, 'slot');
  const upstream = path.join(root, 'upstream.git');
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], {
      env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', upstream]);
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [
    ['user.name', 'Fixture'],
    ['user.email', 'fixture@example.invalid'],
    ['commit.gpgsign', 'false'],
  ])
    git('config', key!, value!);
  write(path.join(repo, 'value.txt'), 'base\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  write(path.join(repo, 'value.txt'), 'reference answer\n');
  git('commit', '-qam', 'reference');
  const reference = git('rev-parse', 'HEAD');
  git('remote', 'add', 'origin', upstream);
  git('push', '-q', 'origin', 'main');
  const runId = `run-${randomUUID().slice(0, 8)}`;
  const spec: BlindGitSpec = {
    slotId: 'slot',
    slotEpoch: 1,
    repo,
    capsule: path.join(root, '.farmslot-blind-evals/slot', runId),
    runId,
    branch: `eval/${runId}`,
    baseSha,
    referenceCommits: [reference],
    hostDeniedRoots: [path.join(root, 'farm/.runs')],
    ...(noRecipes ? { noRecipes } : {}),
  };
  blindGit('isolate', spec);
  const prepared = blindGit('boundary', spec);
  const temporary = realpathSync(path.join(spec.capsule, 'boundary/tmp'));
  temporaryRoots.add(temporary);
  const runner = write(path.join(home, 'runners/codex'), workerRunner, 0o755);
  const state = path.join(home, '.farmslot/native', runId);
  const codexHome = path.join(root, '.farmslot-runtime/slot/.agent/native-workers/w/codex-home');
  mkdirSync(codexHome, { recursive: true });
  const manager = new NativeSessionManager(state);
  const launch = (
    overrides: {
      runner?: string;
      model?: string;
      safetyTier?: SafetyTier;
      executable?: string;
      set?: Record<string, string>;
    } = {},
  ): NativeWorkerLaunch =>
    // As over the node's IPC: JSON through the strict decoder.
    decodeNativeWorkerLaunch(
      JSON.parse(
        JSON.stringify({
          leaseId: randomUUID(),
          executable: overrides.executable ?? runner,
          safetyTier: overrides.safetyTier ?? 'dangerous',
          ...blindNativeLaunch({
            boundary: {
              capsule: spec.capsule,
              baseSha,
              browserCdpPort: Number(prepared.browserCdpPort) || undefined,
              ...(noRecipes ? { noRecipes } : {}),
              ...(noSkills ? { noSkills } : {}),
            },
            vars: { ...makeVars(), remoteRepo: repo, machineEnv: {} },
            runner: overrides.runner ?? 'codex',
            model: overrides.model ?? 'gpt-6.1-sol',
            environment: {
              set: {
                GH_TOKEN: 'pool-gh-token',
                FARMSLOT_TASK_DIR: path.join(repo, '.task'),
                // Where prepareNativeWorkerLaunch builds a blind Codex worker's home.
                ...(overrides.runner === 'codex' ? { CODEX_HOME: codexHome } : {}),
                ...overrides.set,
              },
              unset: [],
            },
          }),
        }),
      ),
    );
  const open = new Set<() => Promise<unknown>>();
  t.after(async () => {
    for (const close of open) await close();
  });
  const start = async (workerLaunch: NativeWorkerLaunch, runnerId = 'codex', model?: string) => {
    const session = await manager.ensure(
      'owner',
      { sessionId: randomUUID(), runner: runnerId, cwd: repo, ...(model ? { model } : {}) },
      workerLaunch,
    );
    const close = async () => {
      open.delete(close);
      return manager.closeWorker('owner', session.id, session.generation, workerLaunch.leaseId);
    };
    open.add(close);
    return { session, close };
  };
  /** One native turn: the command runs as a tool of the worker would. */
  const turn = async (sessionId: string, command: string) => {
    const commandId = randomUUID();
    await manager.send('owner', sessionId, commandId, command);
    const deadline = Date.now() + 30_000;
    let text = '';
    for (let cursor = 0; ; ) {
      const page = manager.read('owner', sessionId, cursor, 500);
      cursor = page.cursor;
      for (const event of page.events.filter((item) => item.commandId === commandId)) {
        if (event.type === 'text.delta') text += event.text ?? '';
        if (event.type === 'turn.completed')
          return JSON.parse(text) as { exit: number; out: string; err: string };
      }
      if (Date.now() > deadline) throw new Error(`Native turn timed out: ${command}`);
      if (!page.hasMore) await delay(20);
    }
  };
  return {
    root,
    repo,
    upstream,
    spec,
    temporary,
    runner,
    state,
    manager,
    launch,
    start,
    turn,
    git,
    reference,
  };
}
