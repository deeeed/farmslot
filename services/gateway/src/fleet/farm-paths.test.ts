import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parse } from 'shell-quote';
import { WebSocket, WebSocketServer } from 'ws';

import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { expandTemplate, reportedFarmPaths, type SlotVars } from '@farmslot/slot-config';

import { machineShellEnv } from '../core/project-env.js';
import { commandIncludesRemotePath, shellExpressionForRemotePath } from '../core/remote-paths.js';
import { hasRemoteFarmRef, remapRemoteFarmRefs } from '../node-support/remote-command.js';
import { assertStatusFileWritable } from '../projects/repo-root.js';
import { resourceRevisions } from '../resources/revisions.js';
import { hostIdentityInspectionCommand } from '../runners/provider-account-host.js';
import {
  buildRunnerObservabilityInstallCommand,
  pinnedRunnerObservabilityRoot,
} from '../runners/runner-observability.js';
import {
  agentRuntimeScriptForSlot,
  farmslotDirectoryForSlot,
  renderRoleTemplate,
} from '../tasks/agent-runtime-script.js';

import {
  commandIncludesFarmPath,
  farmCommandRootsForSlot,
  farmPathsForSlot,
  farmslotDirForSlot,
} from './farm-paths.js';
import { getNode, registerNode, unregisterByWs } from './machine-registry.js';

// A real typed fixture keeps this test honest when SlotVars gains required fields.
const vars: SlotVars = {
  slotId: 'paths-slot',
  machine: 'paths-node',
  host: 'paths-node.invalid',
  platform: 'cli',
  sshUser: 'test',
  osType: 'darwin',
  claudePath: '',
  codexPath: '',
  opencodePath: '',
  cursorPath: '',
  grokPath: '',
  dispatchCmd: '',
  recycleCmd: '',
  repo: '/repo',
  session: 'paths-slot',
  slotMode: 'dispatch',
  slotEnabled: true,
  sshTarget: 'paths-node.invalid',
  remoteRepo: '/repo',
  projectName: 'test',
  machineEnv: {},
  resourceVars: {},
};

test('node report stays with its connection, selects remote helpers, and replacement restores legacy fallbacks', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'node-farm-paths-'));
  mkdirSync(path.join(root, 'config'));
  writeFileSync(path.join(root, 'config/instance.json'), '{"layout":2}');
  const report = resolveFarmPaths({ role: 'node', home: root, checkoutRoot: '/unused', env: {} });
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server address');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const olderSocket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  await Promise.all([once(socket, 'open'), once(olderSocket, 'open')]);
  t.after(() => {
    unregisterByWs(socket);
    unregisterByWs(olderSocket);
    resourceRevisions.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  registerNode(
    vars.machine,
    1,
    socket,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { node: {}, farmPaths: report },
  );
  assert.strictEqual(getNode(vars.machine)?.farmPaths, report);
  assert.strictEqual(reportedFarmPaths(vars.machine), report);
  const env = machineShellEnv({ ...vars, machineEnv: { FARMSLOT_POOL_DIR: '/stale-pool' } });
  assert.equal(env.FARMSLOT_POOL_DIR, report.pool);
  assert.equal(env.FARMSLOT_CONFIG_DIR, report.config);
  assert.equal(env.FARMSLOT_PROJECTS_DIR, report.projects);
  assert.equal(env.FARMSLOT_CLI, path.join(report.code.bin, 'farmslot'));
  assert.equal(farmPathsForSlot(vars).code.support, path.join(root, 'code/support'));
  assert.deepEqual(farmCommandRootsForSlot(vars), [report.code.node]);
  assert.equal(await farmslotDirectoryForSlot(vars), report.code.node);
  assert.equal(
    await agentRuntimeScriptForSlot(vars, 'task-init-cli.mjs'),
    path.join(report.code.agentRuntimeScripts, 'task-init-cli.mjs'),
  );
  assert.ok(hostIdentityInspectionCommand(vars, 'codex').includes(report.code.node));
  const install = buildRunnerObservabilityInstallCommand(vars, 'codex', '/repo');
  assert.ok(install.includes(report.code.support));
  assert.ok(install.includes(report.code.node));
  const helper = `${report.code.node}/scripts/helper.mjs`;
  assert.equal(
    remapRemoteFarmRefs(`node '${helper}'`, '/selected/support', ['scripts'], report.code.node),
    "node '/selected/support/scripts/helper.mjs'",
  );
  registerNode(vars.machine, 2, olderSocket);
  assert.equal(unregisterByWs(socket), null);
  assert.equal(reportedFarmPaths(vars.machine), undefined);
  assert.equal(farmPathsForSlot(vars).code.node, '~/farmslot-node');
  assert.ok(
    hostIdentityInspectionCommand(vars, 'codex').includes(
      'farmslot-node/scripts/provider-account-cli.mjs',
    ),
  );
  assert.ok(
    buildRunnerObservabilityInstallCommand(vars, 'codex', '/repo').includes(
      'farmslot-node/support',
    ),
  );
  assert.equal(unregisterByWs(olderSocket), vars.machine);
});

test('reported paths with apostrophes still remap quoted helpers to immutable support', () => {
  const root = "/tmp/Arthur's farm/code/node";
  const support = "/tmp/Arthur's farm/code/support/hash";
  const command = `node ${shellExpressionForRemotePath(`${root}/scripts/helper.mjs`)}`;
  assert.equal(commandIncludesRemotePath(command, root), true);
  assert.equal(
    remapRemoteFarmRefs(command, support, ['scripts'], root),
    `node ${shellExpressionForRemotePath(`${support}/scripts/helper.mjs`)}`,
  );
});

test('configured legacy workspace and node-install commands share support admission', () => {
  const configured = { ...vars, machineEnv: { FARMSLOT_WORKSPACE: '/configured/farm-node' } };
  const hook = expandTemplate('bash {{farmslot_dir}}/scripts/dev.sh', configured);
  assert.equal(commandIncludesFarmPath(hook, configured), true);
  assert.equal(
    commandIncludesFarmPath('bash ~/farmslot-node/scripts/helper.mjs', configured),
    true,
  );
  assert.equal(commandIncludesFarmPath('git status', configured), false);
});

test('layout-2 status writes require the same gateway authority as the legacy status store', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'status-farm-paths-'));
  const previous = process.env.FARMSLOT_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(path.join(root, 'config'));
  writeFileSync(path.join(root, 'config/instance.json'), '{"layout":2}');
  process.env.FARMSLOT_HOME = root;
  const file = path.join(root, 'state/status.json');
  assert.throws(
    () => assertStatusFileWritable(file, '/unused', false),
    /writes require gateway bootstrap/,
  );
  assert.doesNotThrow(() => assertStatusFileWritable(file, '/unused', true));
});

for (const ipHost of [false, true])
  test(`legacy registered local helpers use installed checkout and the pinned installer, IP host=${ipHost}`, async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'installed-workspace-'));
    const prior = process.env;
    process.env = {
      ...prior,
      FARMSLOT_HOME: path.join(root, 'home'),
      FARMSLOT_WORKSPACE: root,
      FARMSLOT_ROOT: path.join(root, 'farmslot'),
    };
    delete process.env.FARMSLOT_CHECKOUT_ROOT;
    const local = { ...vars, machine: hostname(), host: ipHost ? '192.0.2.1' : 'localhost' };
    // The ws server-side constructor has no network connection. Validate its runtime type.
    const socket: unknown = Reflect.construct(WebSocket, [null, undefined, {}]);
    assert.ok(socket instanceof WebSocket);
    t.after(() => {
      unregisterByWs(socket);
      resourceRevisions.dispose();
      process.env = prior;
      rmSync(root, { recursive: true, force: true });
    });
    const checkout = path.join(root, 'farmslot');
    mkdirSync(checkout);
    const report = resolveFarmPaths({
      role: 'node',
      home: process.env.FARMSLOT_HOME,
      checkoutRoot: checkout,
      env: process.env,
    });
    assert.equal(report.layout, 'legacy');
    assert.equal(report.code.node, root);
    registerNode(
      local.machine,
      1,
      socket,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { node: {}, farmPaths: report },
    );
    if (!ipHost) assert.equal(expandTemplate('{{farmslot_dir}}', local), checkout);
    assert.equal(farmPathsForSlot(local).code.node, '~/farmslot-node');
    assert.equal(await farmslotDirectoryForSlot(local), checkout);
    assert.equal(
      await renderRoleTemplate('{{farmslot_dir}}', local, undefined, {}, 'Role template'),
      checkout,
    );
    assert.ok(
      hostIdentityInspectionCommand(local, 'codex').includes(
        `${checkout}/scripts/provider-account-cli.mjs`,
      ),
    );
    const install = buildRunnerObservabilityInstallCommand(local, 'codex', '/repo');
    const tokens = parse(install);
    const evalIdx = tokens.indexOf('-e');
    assert.notEqual(evalIdx, -1);
    assert.deepEqual(tokens.slice(evalIdx + 3, evalIdx + 6), [
      pinnedRunnerObservabilityRoot(),
      '--runner',
      'codex',
    ]);
  });

test('IP host on gateway machine uses checkout helpers and the pinned installer without a node report', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'local-helper-'));
  const prior = process.env;
  process.env = {
    ...prior,
    FARMSLOT_HOME: path.join(root, 'home'),
    FARMSLOT_WORKSPACE: root,
    FARMSLOT_ROOT: path.join(root, 'farmslot'),
  };
  t.after(() => {
    process.env = prior;
    rmSync(root, { recursive: true, force: true });
  });
  const local = { ...vars, host: '192.0.2.1', machine: hostname() };
  const checkout = path.join(root, 'farmslot');
  assert.ok(
    hostIdentityInspectionCommand(local, 'codex').includes(
      `${checkout}/scripts/provider-account-cli.mjs`,
    ),
  );
  const install = buildRunnerObservabilityInstallCommand(local, 'codex', '/repo');
  const tokens = parse(install);
  const evalIdx = tokens.indexOf('-e');
  assert.notEqual(evalIdx, -1);
  assert.deepEqual(tokens.slice(evalIdx + 3, evalIdx + 6), [
    pinnedRunnerObservabilityRoot(),
    '--runner',
    'codex',
  ]);
});

test('connected legacy remote dev node resolves its reported install dir instead of ~/farmslot-node', (t) => {
  const devNodeDir = '/Users/operator/farmslot-node-dev';
  const report = resolveFarmPaths({
    role: 'node',
    home: '/Users/operator/.farmslot-dev',
    checkoutRoot: devNodeDir,
    env: {},
    instanceConfig: null,
  });
  assert.equal(report.layout, 'legacy');
  assert.equal(report.code.checkout, devNodeDir);
  const socket: unknown = Reflect.construct(WebSocket, [null, undefined, {}]);
  assert.ok(socket instanceof WebSocket);
  t.after(() => {
    unregisterByWs(socket);
    resourceRevisions.dispose();
  });
  registerNode(
    vars.machine,
    1,
    socket,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { node: {}, farmPaths: report },
  );
  assert.equal(farmslotDirForSlot(vars), devNodeDir);
  const cmd = hostIdentityInspectionCommand(vars, 'codex');
  assert.ok(cmd.includes(`${devNodeDir}/scripts/provider-account-cli.mjs`));
  assert.ok(farmCommandRootsForSlot(vars).includes(devNodeDir));
  assert.equal(commandIncludesFarmPath(cmd, vars), true);
  assert.equal(
    remapRemoteFarmRefs(cmd, '/selected/support', ['scripts'], devNodeDir),
    "node '/selected/support/scripts/provider-account-cli.mjs' probe-identity --provider codex",
  );
});

test('unreported remote slots respect dev gateway FARMSLOT_STATE_DIR and explicit FARMSLOT_NODE_DIR', (t) => {
  const prior = process.env;
  t.after(() => {
    process.env = prior;
  });

  process.env = { ...prior, FARMSLOT_STATE_DIR: '~/.farmslot-dev' };
  delete process.env.FARMSLOT_HOME;
  delete process.env.FARMSLOT_NODE_DIR;
  assert.equal(farmslotDirForSlot(vars), '~/farmslot-node-dev');
  const devCmd = hostIdentityInspectionCommand(vars, 'codex');
  assert.ok(devCmd.includes('farmslot-node-dev/scripts/provider-account-cli.mjs'));
  assert.ok(farmCommandRootsForSlot(vars).includes('~/farmslot-node-dev'));
  assert.equal(commandIncludesFarmPath(devCmd, vars), true);
  assert.equal(
    remapRemoteFarmRefs(devCmd, '/selected/support', ['scripts'], '~/farmslot-node-dev'),
    'node "/selected/support/scripts/provider-account-cli.mjs" probe-identity --provider codex',
  );

  process.env = { ...prior, FARMSLOT_NODE_DIR: '/opt/farmslot-node-custom' };
  delete process.env.FARMSLOT_HOME;
  delete process.env.FARMSLOT_STATE_DIR;
  assert.equal(farmslotDirForSlot(vars), '/opt/farmslot-node-custom');

  // Machine-specific FARMSLOT_NODE_DIR overrides gateway env.
  assert.equal(
    farmslotDirForSlot({ ...vars, machineEnv: { FARMSLOT_NODE_DIR: '/srv/node-dev' } }),
    '/srv/node-dev',
  );

  // Prod default remains ~/farmslot-node when no dev/custom overrides are set.
  process.env = { ...prior };
  delete process.env.FARMSLOT_HOME;
  delete process.env.FARMSLOT_STATE_DIR;
  delete process.env.FARMSLOT_NODE_DIR;
  assert.equal(farmslotDirForSlot(vars), '~/farmslot-node');
});

test('single-quoted $HOME and ${HOME} literals are not treated as expandable farm references', () => {
  const singleQuotedDollarBrace =
    "runner --prompt 'Keep ${HOME}/farmslot-node/scripts/provider-account-cli.mjs literal'";
  const singleQuotedDollar =
    "runner --prompt 'Keep $HOME/farmslot-node/scripts/provider-account-cli.mjs literal'";
  const doubleQuotedDollarBrace =
    'node "${HOME}/farmslot-node/scripts/provider-account-cli.mjs" list-eligible';
  const mixedQuotes =
    "runner --prompt 'it'\\''s ${HOME}/farmslot-node/scripts/literal.mjs' && node \"${HOME}/farmslot-node/scripts/provider-account-cli.mjs\"";

  assert.equal(commandIncludesRemotePath(singleQuotedDollarBrace, '~/farmslot-node'), false);
  assert.equal(commandIncludesRemotePath(singleQuotedDollar, '~/farmslot-node'), false);
  assert.equal(hasRemoteFarmRef(singleQuotedDollarBrace, '~/farmslot-node'), false);
  assert.equal(hasRemoteFarmRef(singleQuotedDollar, '~/farmslot-node'), false);
  assert.equal(
    remapRemoteFarmRefs(
      singleQuotedDollarBrace,
      '/selected/support',
      ['scripts'],
      '~/farmslot-node',
    ),
    singleQuotedDollarBrace,
  );
  assert.equal(
    remapRemoteFarmRefs(singleQuotedDollar, '/selected/support', ['scripts'], '~/farmslot-node'),
    singleQuotedDollar,
  );

  assert.equal(commandIncludesRemotePath(doubleQuotedDollarBrace, '~/farmslot-node'), true);
  assert.equal(hasRemoteFarmRef(doubleQuotedDollarBrace, '~/farmslot-node'), true);
  assert.equal(
    remapRemoteFarmRefs(
      doubleQuotedDollarBrace,
      '/selected/support',
      ['scripts'],
      '~/farmslot-node',
    ),
    'node "/selected/support/scripts/provider-account-cli.mjs" list-eligible',
  );
  assert.equal(
    remapRemoteFarmRefs(mixedQuotes, '/selected/support', ['scripts'], '~/farmslot-node'),
    "runner --prompt 'it'\\''s ${HOME}/farmslot-node/scripts/literal.mjs' && node \"/selected/support/scripts/provider-account-cli.mjs\"",
  );

  // Extra discovered roots stay eligible for bundle admission and remapping.
  const discoveredCmd =
    "node '/opt/discovered-node/scripts/provider-account-cli.mjs' list-eligible";
  assert.equal(commandIncludesFarmPath(discoveredCmd, vars), false);
  assert.equal(commandIncludesFarmPath(discoveredCmd, vars, ['/opt/discovered-node']), true);
  assert.ok(
    farmCommandRootsForSlot(vars, ['/opt/discovered-node']).includes('/opt/discovered-node'),
  );
});
