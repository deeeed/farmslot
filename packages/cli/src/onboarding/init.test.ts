import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

import {
  checkoutEnvHasNativeOwner,
  type InitCheck,
  type InitIO,
  type InitOptions,
  InitUsageError,
  localDeployMachine,
  parseCopilotPreset,
  runInit,
} from './init.js';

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
  const runs: string[][] = [];
  const opened: string[] = [];
  const lines: string[] = [];
  const waits: Array<[string, string, number]> = [];
  const io: InitIO = {
    step: (title) => lines.push(title),
    line: (text) => lines.push(text),
    progress: { step: () => {}, info: () => {} },
    runCli: (args) => {
      calls.push(args);
      return { status: 0, output: '' };
    },
    run: (command, args, env) => {
      runs.push([command, ...args, `GATEWAY_PORT=${env.GATEWAY_PORT}`]);
      return { status: 0, output: '' };
    },
    waitForNode: async (url, machine, timeoutMs) => {
      waits.push([url, machine, timeoutMs]);
      return machine === nodeMachine.value;
    },
    localMachine: 'physical-host',
    homeActivated: () => false,
    platform: 'darwin',
    openUrl: (url) => opened.push(url),
    prerequisites: () => GREEN,
    probe: {
      env: { gateway: {}, node: {} },
      envSource: 'test shell',
      homeDir: '/home/me',
      exists: () => false,
      toolVersion: async () => ({ status: 'missing', output: '' }),
    },
    ...overrides,
  };
  return { io, calls, runs, opened, lines, waits };
}

/** The machine whose node the fake gateway reports connected. */
const nodeMachine = { value: '' };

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
  const { io, calls, runs, opened, waits } = harness({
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
  // The pool machine (workspace state) can differ from the physical host deploy-node.sh
  // treats as local and the node registers under; init deploys and waits for the physical one.
  nodeMachine.value = 'physical-host';
  const result = await runInit(options({ interactive: true }), io);
  assert.deepEqual(calls, [['gateway', 'install', '--port', '7999']]);
  assert.deepEqual(waits, [['ws://localhost:7999', 'physical-host', 30_000]]);
  assert.equal(result.services.status, 'green');
  assert.deepEqual(runs, [
    [
      'bash',
      join(root, 'farmslot', 'scripts', 'deploy-node.sh'),
      nodeMachine.value,
      '127.0.0.1',
      '--home',
      resolve(farmslotHome()),
      '--no-node-token',
      'GATEWAY_PORT=7999',
    ],
  ]);
  assert.equal(result.localNode?.status, 'green');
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

test('the local deploy target is the name deploy-node.sh compares with hostname -s', () => {
  const short = spawnSync('hostname', ['-s'], { encoding: 'utf-8' });
  assert.equal(short.status, 0);
  assert.equal(localDeployMachine(), short.stdout.trim());
});

test('init reports the node credential step on an activated home and a node that never connects', async (t) => {
  workspaceEnv(t);
  nodeMachine.value = 'someone-else';
  const activated = harness({ homeActivated: () => true });
  const first = await runInit(options(), activated.io);
  assert.equal(first.localNode?.status, 'yellow');
  assert.match(
    first.localNode?.fix ?? '',
    /farmslot credential issue .*--subject node .*--node-token-file/,
  );
  assert.deepEqual(activated.runs, []);

  const silent = harness();
  const second = await runInit(options(), silent.io);
  assert.equal(second.localNode?.status, 'red');
  assert.match(second.localNode?.detail ?? '', /deployed but not connected after 30 s/);
  assert.equal(silent.waits.length, 1);
  assert.equal(second.ok, false);
});

test('init configures always-on Co-Pilot preset, checks native owner, and gives preset-accurate skipped recovery', async (t) => {
  workspaceEnv(t);
  nodeMachine.value = 'physical-host';
  const configured: Array<[string, unknown]> = [];
  const liveWithOwner = harness({
    gatewayNativeOwnerConfigured: () => true,
    configureCopilot: async (url, params) => {
      configured.push([url, params]);
      return {
        ok: true,
        detail: 'pi/localsparks/DeepSeek-V4.1-Flash-1017-s1234 · autostart (dangerous)',
      };
    },
  });
  const liveResult = await runInit(
    options({ copilotAutostart: true, copilotPreset: 'local-sparks-deepseek' }),
    liveWithOwner.io,
  );
  assert.equal(liveResult.ok, true);
  assert.equal(liveResult.copilot?.status, 'green');
  assert.match(liveResult.copilot?.detail ?? '', /DeepSeek-V4\.1-Flash-1017-s1234/);
  assert.deepEqual(configured, [
    [
      'ws://localhost:7999',
      {
        preset: 'local-sparks-deepseek',
        autostart: true,
        safetyTier: 'dangerous',
      },
    ],
  ]);

  // Without FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID configured, autostart must warn instead of false green.
  const liveMissingOwner = harness({
    gatewayNativeOwnerConfigured: () => false,
    configureCopilot: async () => ({
      ok: true,
      detail: 'pi/localsparks/DeepSeek-V4.1-Flash-1017-s1234 · autostart (dangerous)',
    }),
  });
  const missingOwnerResult = await runInit(
    options({ copilotAutostart: true, copilotPreset: 'local-sparks-deepseek' }),
    liveMissingOwner.io,
  );
  assert.equal(missingOwnerResult.ok, true);
  assert.equal(missingOwnerResult.copilot?.status, 'yellow');
  assert.match(missingOwnerResult.copilot?.detail ?? '', /FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID/);
  assert.match(missingOwnerResult.copilot?.fix ?? '', /FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID/);

  const skipped = harness({ platform: 'linux' });
  const skippedResult = await runInit(
    options({ services: false, copilotAutostart: true, copilotPreset: 'local-sparks-deepseek' }),
    skipped.io,
  );
  assert.equal(skippedResult.ok, true);
  assert.equal(skippedResult.copilot?.status, 'yellow');
  assert.match(skippedResult.copilot?.detail ?? '', /preset=local-sparks-deepseek/);
  assert.match(skippedResult.copilot?.detail ?? '', /autostart=on \(dangerous\)/);
  assert.match(
    skippedResult.copilot?.fix ?? '',
    /farmslot --url ws:\/\/localhost:7999 rpc copilot\.configure '\{"preset":"local-sparks-deepseek","autostart":true,"safetyTier":"dangerous"\}'/,
  );
  assert.doesNotMatch(skippedResult.copilot?.fix ?? '', /FARMSLOT_COPILOT_AUTOSTART|farmslot init/);

  // Preset-only skipped recovery must NOT suggest enabling dangerous autostart or Command Center preset.
  const skippedPresetOnly = harness({ platform: 'linux' });
  const presetOnlyResult = await runInit(
    options({ services: false, copilotPreset: 'local-sparks-deepseek' }),
    skippedPresetOnly.io,
  );
  assert.equal(presetOnlyResult.ok, true);
  assert.equal(presetOnlyResult.copilot?.status, 'yellow');
  assert.match(
    presetOnlyResult.copilot?.fix ?? '',
    /farmslot --url ws:\/\/localhost:7999 rpc copilot\.configure '\{"preset":"local-sparks-deepseek"\}'/,
  );
  assert.doesNotMatch(presetOnlyResult.copilot?.fix ?? '', /autostart|dangerous|Command Center/i);

  // Checkout .env detection honors FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID.
  const envDir = mkdtempSync(join(tmpdir(), 'fs-init-env-'));
  t.after(() => rmSync(envDir, { recursive: true, force: true }));
  assert.equal(checkoutEnvHasNativeOwner(envDir), false);
  writeFileSync(join(envDir, '.env'), 'FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID=operator-1\n');
  assert.equal(checkoutEnvHasNativeOwner(envDir), true);

  assert.equal(parseCopilotPreset('local-sparks-deepseek'), 'local-sparks-deepseek');
  assert.throws(() => parseCopilotPreset('unknown-preset'), InitUsageError);
});
