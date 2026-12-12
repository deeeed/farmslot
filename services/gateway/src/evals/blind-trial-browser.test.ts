import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { Run } from '@farmslot/protocol';

import type { ProjectVars, RawProjectJson, SlotVars } from '../core/config.js';
import { execFileArgv, execLocal } from '../core/exec.js';
import { shellQuote } from '../core/tmux.js';

import {
  ensureBlindTrialBrowser,
  startBlindTrialBrowser,
  usesBlindTrialBrowser,
} from './blind-trial-browser.js';

const blindGit = fileURLToPath(new URL('./blind-git.py', import.meta.url));

// Stands in for Chrome: serves the CDP version endpoint on the port it is given.
const FAKE_CHROME = `import { createServer } from 'node:http';
const arg = (name) => process.argv.find((a) => a.startsWith('--' + name + '='))?.slice(name.length + 3);
const port = Number(arg('remote-debugging-port'));
const id = '/devtools/browser/fixture';
if (process.env.FAKE_CHROME_MODE === 'quit') {
  console.error('fixture: GPU process unavailable');
  process.exit(0);
}
const server = createServer((_q, r) => r.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + id })));
server.on('error', (error) => { console.error('fixture: ' + error.code); process.exit(1); });
server.listen(port, '127.0.0.1');
`;

function listen(t: TestContext, body: string): Promise<Server> {
  const server = createServer((_req, res) => res.end(body));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const portOf = (server: Server) => (server.address() as AddressInfo).port;

async function freePort(t: TestContext): Promise<number> {
  const server = await listen(t, '');
  const port = portOf(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function stopped(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    // Already gone: the test or restore stopped it.
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/** A private temp directory standing in for the boundary's, and a fake Chrome. */
async function trialTemp(t: TestContext, mode = 'serve') {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'blind-trial-browser-')));
  const script = path.join(dir, 'fake-chrome.mjs');
  const chrome = path.join(dir, 'fake-chrome');
  await writeFile(script, FAKE_CHROME);
  await writeFile(
    chrome,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`,
  );
  await chmod(chrome, 0o755);
  const pidFile = path.join(dir, 'farmslot-trial-browser/pid');
  t.after(async () => {
    const pid = Number(await readFile(pidFile, 'utf8').catch(() => ''));
    if (pid) stopped(pid);
    await rm(dir, { recursive: true, force: true });
  });
  const inBoundary = (command: string) =>
    `env TMPDIR=${shellQuote(dir)} RECIPE_HARNESS_CHROME_BIN=${shellQuote(chrome)} FAKE_CHROME_MODE=${mode} /bin/sh -c ${shellQuote(command)}`;
  return { dir, pidFile, inBoundary };
}

const commands: string[] = [];
const exec = (command: string, timeout: number) => (
  commands.push(command),
  execLocal(command, { timeout })
);
const fast = { readyAttempts: 50, readyIntervalSeconds: 0.1, exec };

test('a dead capsule port starts the trial its own browser, which the next dispatch keeps', async (t) => {
  const port = await freePort(t);
  const { inBoundary } = await trialTemp(t);
  commands.length = 0;
  assert.equal(await startBlindTrialBrowser({ ...fast, port, inBoundary }), 'started');
  assert.equal(commands.length, 2);
  // A retained dispatch probes once and keeps the browser it proves is its own.
  assert.equal(await startBlindTrialBrowser({ ...fast, port, inBoundary }), 'live');
  assert.equal(commands.length, 3);
});

test('a foreign listener on the capsule port never stands in for the trial browser', async (t) => {
  const foreign = await listen(
    t,
    '{"webSocketDebuggerUrl":"ws://127.0.0.1/devtools/browser/not-this-trial"}',
  );
  const port = portOf(foreign);
  const { inBoundary } = await trialTemp(t);
  await assert.rejects(
    startBlindTrialBrowser({ ...fast, port, inBoundary }),
    new RegExp(
      `did not start on its capsule CDP port ${port} \\(exit 1\\): .*did not answer as this trial's own.*fixture: EADDRINUSE`,
      's',
    ),
  );
});

test('a browser that exits 0 without answering fails the launch with its own output', async (t) => {
  const port = await freePort(t);
  const { inBoundary } = await trialTemp(t, 'quit');
  await assert.rejects(
    startBlindTrialBrowser({ ...fast, port, inBoundary }),
    /did not start on its capsule CDP port \d+ \(exit 1\): .*fixture: GPU process unavailable/s,
  );
});

test('capsule restore stops the recorded trial browser and no other process', async (t) => {
  const port = await freePort(t);
  const { dir, pidFile, inBoundary } = await trialTemp(t);
  const stop = () =>
    execFileArgv([
      'python3',
      '-c',
      "import pathlib, runpy, sys; runpy.run_path(sys.argv[1], run_name='fixture')['stop_trial_browser'](pathlib.Path(sys.argv[2]))",
      blindGit,
      dir,
    ]);
  // A recorded pid that is not running this trial's profile is left alone.
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => stopped(other.pid ?? 0));
  await once(other, 'spawn');
  await mkdir(path.dirname(pidFile), { recursive: true });
  await writeFile(pidFile, String(other.pid));
  assert.equal((await stop()).exitCode, 0);
  assert.equal(other.exitCode, null);
  process.kill(other.pid ?? 0, 0);

  assert.equal(await startBlindTrialBrowser({ ...fast, port, inBoundary }), 'started');
  const browser = Number(await readFile(pidFile, 'utf8'));
  const result = await stop();
  assert.equal(result.exitCode, 0, result.stderr);
  assert.throws(() => process.kill(browser, 0), { code: 'ESRCH' });
});

test('only a slot-configured browser resource that opts in gets a trial browser', () => {
  const projectJson: RawProjectJson = {
    resources: {
      viewer: { type: 'browser', label: 'Viewer', hooks: { boot: 'launch' } },
      browser: { type: 'browser', label: 'Browser', blindTrialBrowser: true },
      server: { type: 'dev-server', label: 'Server', blindTrialBrowser: true },
    },
  };
  assert.equal(usesBlindTrialBrowser(projectJson, { browser: {} }), true);
  assert.equal(usesBlindTrialBrowser(projectJson, { viewer: {}, server: {} }), false);
  assert.equal(usesBlindTrialBrowser({}, { browser: {} }), false);
});

test('dispatch starts the trial browser inside the worker boundary on the capsule port', async () => {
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
    machineEnv: { RECIPE_HARNESS_CHROME_BIN: '/opt/chrome', OPERATOR_SECRET: 'never' },
  };
  const resources: RawProjectJson['resources'] = {
    browser: { type: 'browser', label: 'Browser', blindTrialBrowser: true },
  };
  const project: ProjectVars = {
    projectName: 'fixture',
    projectConfig: '/fixture/project.json',
    projectFixturesDir: '/fixture/fixtures',
    projectTemplatesDir: '/fixture/templates',
    runtimeDir: '.runtime',
    artifactDir: 'artifacts',
    projectJson: { resources },
  };
  const run: Pick<Run, 'domain'> = { domain: undefined };
  const sent: string[] = [];
  const deps = {
    slotResources: async () => ({ browser: {} }),
    exec: async (_slot: string, _cwd: string, command: string) => {
      sent.push(command);
      // Nothing answers until the browser was started.
      return { exitCode: sent.length === 1 ? 1 : 0, stdout: '', stderr: '' };
    },
  };
  const boundary = { capsule: '/caps', baseSha: 'a'.repeat(40), browserCdpPort: 59745 };
  assert.equal(await ensureBlindTrialBrowser(run, boundary, { vars, project }, deps), 'started');
  assert.equal(sent.length, 2);
  for (const command of sent) {
    assert.match(command, /sandbox-exec -f '\/caps\/boundary\/sandbox\.sb'/);
    assert.match(command, /PORT=59745/);
    assert.doesNotMatch(command, /7664/);
    // The worker's machine environment, filtered to what a blind worker may receive.
    assert.match(command, /RECIPE_HARNESS_CHROME_BIN=/);
    assert.doesNotMatch(command, /OPERATOR_SECRET/);
  }
  assert.match(sent[1], /--remote-debugging-port="\$PORT"/);
  // Not opted in, or no capsule browser port: nothing runs.
  sent.length = 0;
  const optedOut = {
    ...project,
    projectJson: { resources: { browser: { type: 'browser', label: 'Browser' } } },
  };
  assert.equal(
    await ensureBlindTrialBrowser(run, boundary, { vars, project: optedOut }, deps),
    'not-applicable',
  );
  assert.equal(
    await ensureBlindTrialBrowser(
      run,
      { ...boundary, browserCdpPort: undefined },
      { vars, project },
      deps,
    ),
    'not-applicable',
  );
  assert.equal(sent.length, 0);
});
