// A slot whose worker is gone keeps its dev server while a device lease or a recipe is live. The real
// sweep, capability registry, recipe hook and process reap run on a disposable slot with a tmux
// server of its own; only the clock is moved.
import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { privatePool } from '../core/private-pool.test-support.js';

const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'slot-activity-')));
const repo = path.join(scratch, 'slot');
const slotId = `slot-activity-${process.pid}`;
const project = `slot-activity-project-${process.pid}`;
// A tmux socket path must stay short.
const tmuxDir = await mkdtemp('/tmp/sa-');
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1', // What FARMSLOT_TEST_STATUS_FILE requires.
  FARMSLOT_PROJECTS_DIR: path.join(scratch, 'projects'),
  FARMSLOT_CAPABILITY_STORE_FILE: path.join(scratch, 'capabilities.json'),
  FARMSLOT_TEST_STATUS_FILE: path.join(scratch, 'status.json'),
  TMUX_TMPDIR: tmuxDir,
  TMUX: '',
});

const { claimSlotStatusIf, readSlotRow, updateSlotStatusIf } = await import('../core/state.js');
const { setCachedResourceStatus } = await import('../fleet/resource-manager.js');
const { recipeProjectHookRun } = await import('../methods/recipe.js');
const { getRuntimeCapabilityRegistry } = await import('../methods/runtime-capabilities.js');
const { prepareIdentityPath, resolvePrepareRuntimeDir } =
  await import('../methods/slot/prepare-command.js');
const { DEVSERVER_IDLE_LIMIT_MS } = await import('./idle-devserver.js');
const { forgetIdleDevServers, reapIdleDevServers, reapIdlePrepareScopes } =
  await import('./idle-devserver-service.js');

const recipeGate = path.join(scratch, 'finish-recipe');
const recipeStarted = path.join(scratch, 'recipe-started');
let server: ChildProcess;
const serverAlive = () => server.exitCode === null && server.signalCode === null;

/** A dev server of this slot: it listens on a free port and runs in the slot's checkout. */
async function startServer(): Promise<number> {
  server = spawn(
    process.execPath,
    [
      '-e',
      "const s = require('net').createServer().listen(0, '127.0.0.1', () => console.log(s.address().port))",
    ],
    { cwd: repo, detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const [chunk] = await once(server.stdout!, 'data');
  return Number(String(chunk).trim());
}

/** Runs tmux on this test's own server. */
const tmux = (...args: string[]) =>
  spawnSync('tmux', args, { env: { ...process.env, TMUX_TMPDIR: tmuxDir, TMUX: '' } });

const device = { type: 'device', label: 'Phone', hooks: { health: 'true', shutdown: 'true' } };
const action = (name: string) => ({ kind: 'resource', resource_id: 'phone', action: name });

before(async () => {
  await mkdir(repo, { recursive: true });
  // A session outside the slot: the sweep reads panes, and none of them holds a worker of it.
  const started = tmux('new-session', '-d', '-s', 'elsewhere', '-c', tmuxDir);
  assert.equal(started.status, 0, String(started.stderr));
  await mkdir(path.join(scratch, 'projects', project), { recursive: true });
  await writeFile(
    path.join(scratch, 'projects', project, 'project.json'),
    JSON.stringify({
      name: project,
      default_branch: 'main',
      hooks: {
        recipe_doctor: `touch ${recipeStarted}; while [ ! -f ${recipeGate} ]; do sleep 0.02; done; echo '{"runner_protocol_version":1,"status":"pass"}'`,
      },
      resources: {
        metro: {
          type: 'dev-server',
          label: 'Metro',
          watch: { type: 'port-listen', port: '{{port}}' },
          hooks: { boot: 'true', health: 'true' },
        },
        phone: device,
      },
      runtime_capabilities: {
        providers: {
          // As a physical phone is declared: it names the phone only, never the dev server.
          'phone.physical': {
            label: 'Phone',
            version: '1',
            share_policy: 'exclusive',
            cost: {
              class: 'low',
              resources: [{ id: 'phone', kind: 'device', access: 'exclusive', scope: 'slot' }],
            },
            actions: {
              acquire: action('health'),
              health: action('health'),
              release: action('shutdown'),
            },
            affected_resources: [
              { resource_id: 'phone', ownership: 'capability', release_effect: 'retain' },
            ],
            release_effects: ['The phone stays connected'],
          },
        },
      },
    }),
  );
});

beforeEach(async () => {
  const port = await startServer();
  await writeFile(
    path.join(privatePool, 'slot-activity.json'),
    JSON.stringify({
      machine: os.hostname(),
      host: 'localhost',
      ssh_user: os.userInfo().username,
      os: process.platform,
      project,
      slots: [
        {
          id: slotId,
          repo,
          session: slotId,
          enabled: true,
          mode: 'dispatch',
          resources: { metro: { port }, phone: {} },
        },
      ],
    }),
  );
  await claimSlotStatusIf(slotId, () => true, {
    lifecycle: 'ready',
    phase: null,
    agent: 'idle',
    slot_epoch: 1,
    current_run_id: null,
  });
  setCachedResourceStatus(slotId, 'metro', 'running', { broadcast: false });
  forgetIdleDevServers(slotId);
});

function stopServer(): void {
  if (server) server.kill('SIGKILL');
}

after(async () => {
  stopServer();
  tmux('kill-server');
  await rm(tmuxDir, { recursive: true, force: true });
  await rm(scratch, { recursive: true, force: true });
});

/** Two sweeps a full idle window apart: what stops an idle server. */
async function idleWindow(t: TestContext): Promise<void> {
  await reapIdleDevServers(slotId);
  t.mock.timers.tick(DEVSERVER_IDLE_LIMIT_MS);
  await reapIdleDevServers(slotId);
}

async function assertReaped(t: TestContext): Promise<void> {
  await idleWindow(t);
  const deadline = performance.now() + 2_000;
  while (serverAlive() && performance.now() < deadline) await delay(10);
  assert.equal(serverAlive(), false, 'an idle slot still loses its dev server');
}

test('a held device lease keeps the dev server of a slot without a worker, until it is released', async (t) => {
  t.after(stopServer);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const registry = getRuntimeCapabilityRegistry();
  const owner = { slotId, ownerRunId: 'phone-recipe' };
  const acquired = await registry.acquire({
    ...owner,
    capabilityId: 'phone.physical',
    proofRequirement: { capabilityId: 'phone.physical', reason: 'recipe', mode: 'state' },
  });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));

  await idleWindow(t);
  assert.equal(serverAlive(), true, 'the recipe on the phone still loads its bundle from Metro');

  await registry.release({ ...owner, capabilityId: 'phone.physical' });
  await reapIdleDevServers(slotId);
  assert.equal(serverAlive(), true, 'the release starts a full idle window');
  await assertReaped(t);
});

test('a running recipe keeps the dev server of a slot without a worker, until it finishes', async (t) => {
  t.after(stopServer);
  const recipe = recipeProjectHookRun({ slotId, project, hook: 'recipe_doctor' });
  t.after(() => writeFile(recipeGate, ''));
  const deadline = performance.now() + 2_000;
  while (!existsSync(recipeStarted) && performance.now() < deadline) await delay(10);
  assert.equal(existsSync(recipeStarted), true, 'the recipe hook runs');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });

  await idleWindow(t);
  assert.equal(serverAlive(), true, 'the recipe still uses the dev server');

  // Nor does the prepare scope it may run in age, once its dev server is down.
  const identity = prepareIdentityPath(repo, await resolvePrepareRuntimeDir(project));
  const scope = 'a'.repeat(32);
  await mkdir(path.dirname(identity), { recursive: true });
  await writeFile(identity, `1\t1\t${scope}\n`);
  setCachedResourceStatus(slotId, 'metro', 'stopped', { broadcast: false });
  await updateSlotStatusIf(slotId, () => true, {
    idle_prepare_scope: {
      scope,
      epoch: (await readSlotRow(slotId))?.slot_epoch,
      since: Date.now(),
    },
  });
  await reapIdlePrepareScopes([
    {
      slot: slotId,
      machine: os.hostname(),
      health: { ssh: 'LOCAL', device: '-', devserver: 'OFF', cdp: '-', fixtures: '-' },
    },
  ]);
  assert.equal((await readSlotRow(slotId))?.idle_prepare_scope ?? null, null);
  await rm(identity);
  setCachedResourceStatus(slotId, 'metro', 'running', { broadcast: false });

  await writeFile(recipeGate, '');
  await recipe;
  await assertReaped(t);
});

test('a recipe whose closeout was never confirmed keeps the dev server after a gateway restart', async (t) => {
  t.after(stopServer);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  // What the recipe left on the slot row; this process, like a restarted gateway, tracks none.
  const hold = (held_reason: string | null) =>
    updateSlotStatusIf(slotId, () => true, {
      lifecycle: held_reason ? 'held' : 'ready',
      held_reason,
    });
  await hold('Recipe process closeout unconfirmed: lost reply');
  await idleWindow(t);
  assert.equal(serverAlive(), true, 'its process may still run');

  await hold(null);
  await assertReaped(t);
});
