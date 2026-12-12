import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import type { Run } from '@farmslot/protocol';

import type { ProjectVars, RawProjectJson, SlotVars } from '../core/config.js';
import { execLocal } from '../core/exec.js';
import { shellQuote } from '../core/tmux.js';

import {
  blindTrialBrowserResource,
  ensureBlindTrialBrowser,
  startBlindTrialBrowser,
} from './blind-trial-browser.js';

function listen(t: TestContext, port = 0): Promise<Server> {
  const server = createServer((_req, res) => res.end('{"Browser":"fixture"}'));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

const portOf = (server: Server) => (server.address() as AddressInfo).port;

async function freePort(t: TestContext): Promise<number> {
  const server = await listen(t);
  const port = portOf(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const exec = (command: string, timeout: number) => execLocal(command, { timeout });
const fast = { readyAttempts: 4, readyIntervalSeconds: 0.1, bootTimeoutMs: 10_000 };

test('an already-live capsule browser is kept and its boot never runs', async (t) => {
  const port = portOf(await listen(t));
  const commands: string[] = [];
  const result = await startBlindTrialBrowser({
    ...fast,
    port,
    boot: 'exit 9',
    inBoundary: (command) => (commands.push(command), command),
    exec,
  });
  assert.equal(result, 'live');
  assert.equal(commands.length, 1);
});

test('a dead capsule port is booted inside the boundary and proven live before the worker', async (t) => {
  const port = await freePort(t);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'blind-browser-'));
  const pidFile = path.join(dir, 'pid');
  const server = path.join(dir, 'browser.mjs');
  await writeFile(
    server,
    `import { createServer } from 'node:http';
createServer((_q, r) => r.end('{}')).listen(Number(process.argv[2]), '127.0.0.1');`,
  );
  t.after(async () => {
    const pid = Number(await readFile(pidFile, 'utf8').catch(() => ''));
    if (pid) process.kill(pid);
    await rm(dir, { recursive: true, force: true });
  });
  const wrapped: string[] = [];
  const result = await startBlindTrialBrowser({
    ...fast,
    port,
    boot: `${shellQuote(process.execPath)} ${shellQuote(server)} ${port} </dev/null >/dev/null 2>&1 & echo $! > ${shellQuote(pidFile)}`,
    inBoundary: (command) => (wrapped.push(command), `( ${command} )`),
    exec,
  });
  assert.equal(result, 'started');
  // Probe, boot and the post-boot probe all ran through the worker's boundary.
  assert.equal(wrapped.length, 3);
  assert.match(wrapped[1], /browser\.mjs/);
});

test('a prepared slot browser on another port never stands in for the capsule browser', async (t) => {
  const slotPort = portOf(await listen(t));
  const port = await freePort(t);
  await assert.rejects(
    startBlindTrialBrowser({
      ...fast,
      port,
      slotPort: String(slotPort),
      boot: 'true',
      inBoundary: (command) => command,
      exec,
    }),
    (error: Error) => {
      assert.match(error.message, new RegExp(`nothing answers on its capsule CDP port ${port}`));
      assert.match(error.message, new RegExp(`slot's own browser port ${slotPort} is outside`));
      return true;
    },
  );
});

test('a failed boot fails the trial at launch with the launcher output', async (t) => {
  const port = await freePort(t);
  await assert.rejects(
    startBlindTrialBrowser({
      ...fast,
      port,
      boot: 'echo "profile is in use by another process" >&2; exit 3',
      inBoundary: (command) => command,
      exec,
    }),
    /failed to start on its capsule CDP port \d+ \(boot exit 3\): profile is in use by another process/,
  );
});

test('the trial browser comes from a slot-configured browser resource with a boot hook', () => {
  const projectJson: RawProjectJson = {
    resources: {
      'dev-server': { type: 'dev-server', label: 'Server', hooks: { boot: 'start-server' } },
      viewer: { type: 'browser', label: 'Viewer', hooks: { health: 'true' } },
      browser: {
        type: 'browser',
        label: 'Browser',
        hooks: { boot: 'launch --cdp-port {{cdp_port}}' },
      },
    },
  };
  assert.deepEqual(blindTrialBrowserResource(projectJson, { browser: {}, viewer: {} }), {
    id: 'browser',
    boot: 'launch --cdp-port {{cdp_port}}',
  });
  assert.equal(blindTrialBrowserResource(projectJson, { 'dev-server': {} }), undefined);
  assert.equal(blindTrialBrowserResource({}, { browser: {} }), undefined);
});

test('dispatch boots the slot browser resource on the capsule port inside the worker boundary', async () => {
  const vars: SlotVars = {
    slotId: 'trial',
    machine: 'local',
    platform: 'chrome-extension',
    host: 'localhost',
    sshUser: 'fixture',
    osType: 'macos',
    claudePath: '',
    codexPath: '',
    opencodePath: '',
    cursorPath: '',
    grokPath: '',
    dispatchCmd: '',
    recycleCmd: '',
    repo: '/trial',
    remoteRepo: '/trial',
    session: 'trial',
    slotMode: 'dispatch',
    slotEnabled: true,
    sshTarget: 'localhost',
    projectName: 'fixture',
    resourceVars: { cdp_port: '7664' },
  };
  const project: ProjectVars = {
    projectName: 'fixture',
    projectConfig: '/fixture/project.json',
    projectFixturesDir: '/fixture/fixtures',
    projectTemplatesDir: '/fixture/templates',
    runtimeDir: '.runtime',
    artifactDir: 'artifacts',
    projectJson: {
      resources: {
        browser: {
          type: 'browser',
          label: 'Browser',
          hooks: { boot: "launch --target '{{repo}}' --cdp-port '{{cdp_port}}'" },
        },
      },
    },
  };
  const run: Pick<Run, 'domain'> = { domain: undefined };
  const commands: string[] = [];
  const deps = {
    slotResources: async () => ({ browser: {} }),
    withSlotSources: <T>(_slot: string, operation: () => Promise<T>) => operation(),
    exec: async (_slot: string, _cwd: string, command: string) => {
      commands.push(command);
      // Nothing answers until the boot ran.
      const booted = commands.some((c) => c.includes('launch --target'));
      return {
        exitCode: command.includes('json/version') && !booted ? 1 : 0,
        stdout: '',
        stderr: '',
      };
    },
  };
  const boundary = { capsule: '/caps', baseSha: 'a'.repeat(40), browserCdpPort: 59745 };
  assert.equal(await ensureBlindTrialBrowser(run, boundary, { vars, project }, deps), 'started');
  assert.equal(commands.length, 3);
  for (const command of commands)
    assert.match(command, /sandbox-exec -f '\/caps\/boundary\/sandbox\.sb'/);
  assert.match(commands[0], /127\.0\.0\.1:59745\/json\/version/);
  assert.match(commands[1], /--cdp-port '\\''59745'\\''/);
  assert.doesNotMatch(commands[1], /7664/);
  // Not a capsule browser trial: nothing runs.
  commands.length = 0;
  assert.equal(
    await ensureBlindTrialBrowser(
      run,
      { ...boundary, browserCdpPort: undefined },
      { vars, project },
      deps,
    ),
    'not-applicable',
  );
  assert.equal(commands.length, 0);
});
