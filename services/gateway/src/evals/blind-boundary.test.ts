import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { makeRun } from '../run-engine/test-fixtures.js';

import { withBlindTrialBoundary } from './blind-git.js';

test('malformed gateway discovery fails closed without exposing credential bytes', (t) => {
  for (const input of [
    '{"secret":"synthetic-secret-do-not-print",',
    '{"gateways":{"bad":{"url":"ws://host:invalid","secret":"synthetic-secret-do-not-print"}}}',
  ]) {
    const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'blind-gateways-')));
    t.after(() => rmSync(home, { recursive: true }));
    mkdirSync(path.join(home, '.farmslot'));
    writeFileSync(path.join(home, '.farmslot/gateways.json'), input);
    const result = spawnSync(
      'python3',
      [
        '-c',
        "import runpy, sys; runpy.run_path(sys.argv[1], run_name='fixture')['gateway_network_ports']()",
        fileURLToPath(new URL('./blind-git.py', import.meta.url)),
      ],
      { encoding: 'utf8', timeout: 4500, env: { PATH: process.env.PATH, HOME: home } },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /(?:Cannot discover gateway endpoints|Invalid gateway endpoint)/u);
    assert.doesNotMatch(result.stderr, /synthetic-secret-do-not-print/u);
  }
});

test('blind browser allocation skips protected and assigned ports and stays stable', (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'blind-cdp-unit-')));
  t.after(() => rmSync(root, { recursive: true }));
  mkdirSync(path.join(root, 'home'));
  writeFileSync(path.join(root, 'state.json'), '{"originalIsDirectory":true}');
  const result = spawnSync(
    'python3',
    [
      '-c',
      `
import json, os, pathlib, runpy, sys
from unittest.mock import patch, Mock
blind = runpy.run_path(sys.argv[1], run_name='fixture')
root = pathlib.Path(sys.argv[2])
spec = {'repo': '/blind-cdp-fixture/checkout', 'slotResourcePorts': {'cdp_port': 19222},
        'launchDirs': [str(root / '.farmslot-runtime/repo/.agent/.launch')]}
temporary = root / 'temporary'
temporary.mkdir()
globals = blind['prepare_boundary'].__globals__
probe = Mock()
probe.__enter__ = Mock(return_value=probe)
probe.__exit__ = Mock(return_value=False)
probe.getsockname.side_effect = [('127.0.0.1', p) for p in [7777, 19222, 19444]]
with patch.dict(os.environ, {'HOME': str(root / 'home')}, clear=True), \
     patch.dict(globals, {'worker_temp': lambda capsule: temporary}), \
     patch('tempfile.mkdtemp', return_value=str(temporary)), \
     patch('socket.socket', return_value=probe) as sockets, \
     patch('subprocess.run', return_value=Mock(returncode=0)):
    assert blind['prepare_boundary'](spec, root) == 19444
    assert blind['prepare_boundary'](spec, root) == 19444
    assert sockets.call_count == 3
    spec['slotResourcePorts']['cdp_port'] = 19444
    try:
        blind['prepare_boundary'](spec, root)
    except RuntimeError as error:
        assert 'overlaps a protected endpoint' in str(error)
    else:
        raise AssertionError('retained endpoint collision must fail closed')
`,
      fileURLToPath(new URL('./blind-git.py', import.meta.url)),
      root,
    ],
    { encoding: 'utf8', timeout: 4500 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('blind boundary strips gateway credentials, routing, tmux and SSH agent variables, keeps tools and pane identity', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'blind-env-'));
  t.after(() => rmSync(root, { recursive: true }));
  mkdirSync(path.join(root, 'boundary'));
  const temporary = path.join(root, 'temporary');
  mkdirSync(temporary);
  symlinkSync(temporary, path.join(root, 'boundary/tmp'));
  const command = withBlindTrialBoundary(
    'env',
    {
      capsule: root,
      baseSha: 'a'.repeat(40),
      browserCdpPort: 19444,
    },
    ['OPENAI_API_KEY'],
  );
  const worker = spawnSync('/bin/sh', ['-c', command], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      FARMSLOT_BLIND_CDP_PORT: '19222',
      CDP_PORT: '19222',
      RECIPE_CDP_PORT: '19222',
      TMUX: '/fixture/socket,1,0',
      TMUX_TMPDIR: '/fixture',
      TMUX_PANE: '%42',
      SSH_AUTH_SOCK: '/fixture/agent.sock',
      SSH_AGENT_PID: '123',
      FARMSLOT_NODE_TOKEN: 'synthetic-node',
      FARMSLOT_GATEWAY_TOKEN: 'synthetic-admin',
      FARMSLOT_GATEWAY_PASSWORD: 'synthetic-password',
      GW_URL: 'ws://127.0.0.1:1',
      GATEWAY_URL: 'ws://127.0.0.1:1',
      FARMSLOT_GATEWAY: 'ws://127.0.0.1:1',
      FARMSLOT_GATEWAY_PROFILE: 'synthetic-profile',
      FARMSLOT_HOME: '/synthetic/tools-home',
      FARMSLOT_PROJECTS_DIR: '/synthetic/live-projects',
      FARMSLOT_POOL_DIR: '/synthetic/pool',
      FARMSLOT_TASK_DIR: '/synthetic/task',
      OPENAI_API_KEY: 'synthetic-provider',
      SDKROOT: undefined,
      ASDF_DATA_DIR: '/synthetic/asdf',
      ASDF_NODEJS_LEGACY_FILE_DYNAMIC_STRATEGY: 'latest_installed',
      ZDOTDIR: '/synthetic/operator-zdotdir',
      BASH_ENV: '/synthetic/operator-bashrc',
      ENV: '/synthetic/operator-profile',
      TMPPREFIX: '/tmp/zsh',
      // An ambient value would make the web adapter demand a Seatbelt that is absent.
      FARMSLOT_BLIND_SEATBELT: '1',
    },
    timeout: 4500,
  });
  assert.equal(worker.status, 0, worker.stderr);
  for (const name of ['TMPDIR', 'TMP', 'TEMP', 'MAC_CHROMIUM_TMPDIR', 'CLAUDE_CODE_TMPDIR'])
    assert.ok(worker.stdout.includes(`${name}=${temporary}\n`));
  assert.ok(worker.stdout.includes(`TMPPREFIX=${temporary}/zsh\n`));
  assert.ok(worker.stdout.includes(`FARMSLOT_BLIND_BROKER_DIR=${temporary}/broker\n`));
  assert.doesNotMatch(worker.stdout, /^TMUX(?:_TMPDIR)?=/mu);
  assert.doesNotMatch(worker.stdout, /^SSH_(?:AUTH_SOCK|AGENT_PID)=/mu);
  assert.doesNotMatch(
    worker.stdout,
    /^(?:FARMSLOT_(?:NODE_TOKEN|GATEWAY(?:_TOKEN|_PASSWORD|_PROFILE)?)|GW_URL|GATEWAY_URL)=/mu,
  );
  assert.doesNotMatch(worker.stdout, /^FARMSLOT_PROJECTS_DIR=/mu);
  assert.match(worker.stdout, /^FARMSLOT_POOL_DIR=\/synthetic\/pool$/mu);
  assert.match(worker.stdout, /^FARMSLOT_HOME=\/synthetic\/tools-home$/mu);
  assert.match(worker.stdout, /^FARMSLOT_TASK_DIR=\/synthetic\/task$/mu);
  assert.match(worker.stdout, /^OPENAI_API_KEY=synthetic-provider$/mu);
  assert.match(worker.stdout, /^TMUX_PANE=%42$/mu);
  assert.doesNotMatch(worker.stdout, /^FARMSLOT_BLIND_SEATBELT=/mu);
  assert.match(worker.stdout, /^RECIPE_CDP_PORT=19444$/mu);
  assert.match(worker.stdout, /^CDP_PORT=19444$/mu);
  assert.match(worker.stdout, /^FARMSLOT_BLIND_CDP_PORT=19444$/mu);
  assert.match(worker.stdout, /^FARMSLOT_CI_BASE_REF=a{40}$/mu);
  assert.match(worker.stdout, /^ASDF_DATA_DIR=\/synthetic\/asdf$/mu);
  assert.match(worker.stdout, /^ASDF_NODEJS_LEGACY_FILE_DYNAMIC_STRATEGY=latest_installed$/mu);
  assert.ok(worker.stdout.includes(`ZDOTDIR=${root}/boundary/shell\n`));
  assert.doesNotMatch(worker.stdout, /^(?:BASH_ENV|ENV)=/mu);
});

test('blind workers receive the core Node location and harness pin, and no unlisted pool entry', async () => {
  const { buildLaunchCommand } = await import('../runners/launch-command.js');
  const { makeVars } = await import('../runners/test-fixtures.js');
  const vars = makeVars({
    remoteRepo: '/work/product',
    machineEnv: {
      CORE_NODE_BIN: '/synthetic/node/bin',
      MM_HARNESS_BIN: '/synthetic/harness/bin/mm-harness',
      UNLISTED_POOL_SETTING: 'synthetic',
    },
  });
  const command = buildLaunchCommand(vars, 'pi', 'litellm/fixture', 'Task', {
    taskDir: '/work/product/task',
    blindTrialBoundary: { capsule: '/work/capsule', baseSha: 'a'.repeat(40) },
  });
  assert.match(command, /CORE_NODE_BIN=/u);
  assert.match(command, /MM_HARNESS_BIN=/u);
  assert.doesNotMatch(command, /UNLISTED_POOL_SETTING/u);
});

test('a relaunched fix worker stays inside its capsule trial boundary', async () => {
  const { makeVars } = await import('../runners/test-fixtures.js');
  const { fixWorkerLaunch } = await import('../review/orchestrator/worker-relaunch.js');
  const vars = makeVars({
    remoteRepo: '/work/product',
    dispatchCmd: '',
    machineEnv: { GH_TOKEN: 'pool-token' },
  });
  const run = makeRun({ flowType: 'dev', project: 'fixture', slotId: vars.slotId });
  const launch = () =>
    fixWorkerLaunch(vars, run, 'claude', 'sonnet', 'Fix', { taskDir: '/work/product/task' });
  assert.equal(launch().blindEnvironment, undefined);
  assert.doesNotMatch(launch().command, /\/usr\/bin\/env -i/u);
  run.engineState = {
    evalExperiment: {
      experimentId: 'e',
      experimentKey: 'k',
      candidateStrategyFingerprint: 'f',
      experimentManifestPath: '/gateway/experiment.json',
      trialId: 't',
      packagePath: '/gateway/package.json',
      blind: {
        version: 1,
        baseSha: 'a'.repeat(40),
        problemDigest: 'problem',
        referenceCommits: [],
        referencePatchId: 'reference',
        forbiddenInputs: [],
        isolation: {
          slotId: vars.slotId,
          slotEpoch: 1,
          capsulePath: '/work/capsule',
          verifiedAt: '2026-11-12T00:00:00Z',
        },
      },
    },
  };
  const blind = launch();
  assert.ok(blind.blindEnvironment);
  assert.match(blind.command, /\/usr\/bin\/env -i/u);
  assert.match(blind.command, /GH_CONFIG_DIR='\/work\/capsule\/boundary\/gh-config'/u);
  assert.ok(blind.command.includes('a'.repeat(40)));
});
