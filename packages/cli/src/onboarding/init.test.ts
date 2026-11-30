import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { type InitCheck, type InitIO, type InitOptions, InitUsageError, runInit } from './init.js';

const GREEN: InitCheck[] = [
  { name: 'node', status: 'green', detail: '22.15.0' },
  { name: 'git', status: 'green', detail: '2.44.0' },
  { name: 'agent CLI', status: 'green', detail: 'claude' },
];

function workspaceEnv(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'fs-init-'));
  const previous = process.env.FARMSLOT_WORKSPACE;
  process.env.FARMSLOT_WORKSPACE = root;
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_WORKSPACE;
    else process.env.FARMSLOT_WORKSPACE = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function harness(overrides: Partial<InitIO> = {}) {
  const calls: string[][] = [];
  const opened: string[] = [];
  const lines: string[] = [];
  const io: InitIO = {
    step: (title) => lines.push(title),
    line: (text) => lines.push(text),
    progress: { step: () => {}, info: () => {} },
    runCli: (args) => {
      calls.push(args);
      return { status: 0, output: '' };
    },
    platform: 'darwin',
    openUrl: (url) => opened.push(url),
    prerequisites: () => GREEN,
    probe: {
      env: {},
      homeDir: '/home/me',
      exists: () => false,
      toolVersion: async () => ({ found: false, output: '' }),
    },
    ...overrides,
  };
  return { io, calls, opened, lines };
}

const options = (overrides: Partial<InitOptions> = {}): InitOptions => ({
  interactive: false,
  packs: [],
  adopt: [],
  port: 7999,
  services: true,
  setup: false,
  open: true,
  ...overrides,
});

test('interactive init prompts for the service and packs and reports each pack result', async (t) => {
  const root = workspaceEnv(t);
  const answers = [join(root, 'no-such-pack'), ''];
  const asked: string[] = [];
  const { io, calls, opened } = harness({
    prompts: {
      confirm: async (message) => {
        asked.push(message);
        return !message.startsWith('Adopt');
      },
      text: async (message) => {
        asked.push(message);
        return answers.shift() ?? '';
      },
    },
  });
  const result = await runInit(options({ interactive: true }), io);
  assert.deepEqual(calls, [['gateway', 'install', '--port', '7999']]);
  assert.equal(result.services.status, 'green');
  assert.equal(result.localNode?.status, 'yellow');
  assert.match(result.localNode?.fix ?? '', /scripts\/deploy-node\.sh \S+ --home /);
  assert.deepEqual(opened, ['http://localhost:7999']);
  assert.equal(asked.filter((message) => message.startsWith('Project pack')).length, 2);
  assert.equal(result.packs.length, 1);
  assert.match(result.packs[0].failures[0], /pack source not found/);
  assert.equal(result.status, 'red');
  assert.equal(result.ok, false);
});

test('non-interactive init skips services off macOS and completes with no packs', async (t) => {
  workspaceEnv(t);
  const { io, calls, opened } = harness({ platform: 'linux' });
  const result = await runInit(options(), io);
  assert.deepEqual(calls, []);
  assert.deepEqual(opened, []);
  assert.equal(result.services.status, 'yellow');
  assert.equal(result.services.fix, 'farmslot up --port 7999');
  assert.equal(result.readiness.projects.length, 0);
  assert.equal(result.ok, true);
  assert.equal(result.url, 'http://localhost:7999');
});

test('init stops before services when node or git is missing, and scopes --adopt to one pack', async (t) => {
  workspaceEnv(t);
  const { io, calls } = harness({
    prerequisites: () => [
      { name: 'git', status: 'red', detail: 'not found on PATH', fix: 'brew install git' },
    ],
  });
  const result = await runInit(options(), io);
  assert.equal(result.ok, false);
  assert.equal(result.services.detail, 'not attempted');
  assert.deepEqual(calls, []);
  await assert.rejects(
    runInit(options({ packs: ['a', 'b'], adopt: ['/x'] }), harness().io),
    (error) => error instanceof InitUsageError && /exactly one --pack/.test(error.message),
  );
});
