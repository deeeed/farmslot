import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { Run } from '@farmslot/protocol';

import type { ProjectVars, RawProjectJson, SlotVars } from '../core/config.js';
import { execLocal } from '../core/exec.js';
import { shellQuote } from '../core/tmux.js';

import { ensureBlindTrialBrowser, startBlindTrialBrowser } from './blind-trial-browser.js';
import { usesBlindTrialBrowser } from './trial-policy.js';

const blindGit = fileURLToPath(new URL('./blind-git.py', import.meta.url));

// Stands in for Chrome: serves the CDP version endpoint on the port it is given.
const FAKE_CHROME = `import { existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
const arg = (name) => process.argv.find((a) => a.startsWith('--' + name + '='))?.slice(name.length + 3);
const port = Number(arg('remote-debugging-port'));
const id = '/devtools/browser/fixture';
if (process.env.FAKE_CHROME_MODE === 'quit') {
  console.error('fixture: GPU process unavailable');
  process.exit(0);
}
const mode = process.env.FAKE_CHROME_MODE;
// Gated: it records the start shell that spawned it, then binds once the test opens the gate.
const gate = process.env.TMPDIR + '/gate';
if (mode === 'gated') writeFileSync(process.env.TMPDIR + '/start-shell', String(process.ppid));
const waitGate = (go) => (mode !== 'gated' || existsSync(gate) ? go() : setTimeout(() => waitGate(go), 10));
if (mode === 'hang') setInterval(() => {}, 1000);
else waitGate(() => {
  const server = createServer((_q, r) => r.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + id })));
  server.on('error', (error) => { console.error('fixture: ' + error.code); process.exit(1); });
  // On ::1 it reports its bind, then leaves so the start ends without waiting out its budget.
  server.listen(port, mode === 'ipv6' ? '::1' : '127.0.0.1', () => {
    if (mode === 'ipv6') { console.error('fixture: listening on ::1'); setTimeout(() => process.exit(0), 500); }
  });
});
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

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return false;
  }
}

/**
 * Kills a fixture process and confirms it exited, or throws. Never signals pid
 * 0, the test's group.
 */
async function stopped(pid: number | undefined): Promise<void> {
  if (!pid || pid <= 0 || !alive(pid)) return;
  process.kill(pid, 'SIGKILL');
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20));
  if (alive(pid)) throw new Error(`fixture process ${pid} did not exit`);
}

// blind-git.py bound to a fixture capsule. Only worker_temp's /private/tmp
// root check is relaxed, so the real lock and teardown run on any platform.
const PYTHON_FIXTURE = [
  'import json, os, pathlib, runpy, sys',
  "blind = runpy.run_path(sys.argv[1], run_name='fixture')",
  "blind['trial_browser_lock'].__globals__['worker_temp'] = lambda c: pathlib.Path(os.path.realpath(c / 'boundary/tmp'))",
].join('\n');

/**
 * A fixture capsule whose boundary temp link names a private directory, and a
 * fake Chrome. A locked start runs through blind-git.py's capsule lock.
 */
async function trialTemp(t: TestContext, mode = 'serve') {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'blind-trial-browser-')));
  const capsule = path.join(root, 'capsule');
  const dir = path.join(root, 'tmp');
  await mkdir(path.join(capsule, 'boundary'), { recursive: true });
  await mkdir(dir, { mode: 0o700 });
  await symlink(dir, path.join(capsule, 'boundary/tmp'));
  const script = path.join(root, 'fake-chrome.mjs');
  const chrome = path.join(root, 'fake-chrome');
  await writeFile(script, FAKE_CHROME);
  await writeFile(
    chrome,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`,
  );
  await chmod(chrome, 0o755);
  const pidFile = path.join(dir, 'farmslot-trial-browser/pid');
  // Browsers the test saw, kept apart from the record a test may rewrite. Files
  // go only once every one of them has exited.
  const browsers = new Set<number>();
  t.after(async () => {
    browsers.add(Number(await readFile(pidFile, 'utf8').catch(() => '')));
    for (const pid of browsers) await stopped(pid);
    await rm(root, { recursive: true, force: true });
  });
  const inBoundary = (command: string, locked: boolean) => {
    const bounded = `env TMPDIR=${shellQuote(dir)} RECIPE_HARNESS_CHROME_BIN=${shellQuote(chrome)} FAKE_CHROME_MODE=${mode} /bin/sh -c ${shellQuote(command)}`;
    if (!locked) return bounded;
    const start = `${PYTHON_FIXTURE}\nblind['start_trial_browser']({'capsule': sys.argv[2], 'command': sys.argv[3]})`;
    return `python3 -c ${shellQuote(start)} ${shellQuote(blindGit)} ${shellQuote(capsule)} ${shellQuote(bounded)}`;
  };
  return { capsule, dir, pidFile, browsers, inBoundary };
}

/**
 * Capsule restore's temp teardown (blind-git.py remove_worker_temp). `waiting`
 * resolves once restore reports it is blocked on the capsule lock, and rejects
 * if restore ends without blocking.
 */
function restoreTrialBrowser(capsule: string) {
  const child = spawn(
    'python3',
    [
      '-c',
      `${PYTHON_FIXTURE}\nblind['remove_worker_temp'](pathlib.Path(sys.argv[2]))`,
      blindGit,
      capsule,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  const waiting = new Promise<void>((resolve, reject) => {
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.includes('waiting for the blind trial browser lock')) resolve();
    });
    child.on('close', () => reject(new Error(`restore never waited on the lock: ${stderr}`)));
  });
  waiting.catch(() => undefined);
  const done = new Promise<{ exitCode: number | null; stderr: string }>((resolve) =>
    child.on('close', (exitCode) => resolve({ exitCode, stderr })),
  );
  return { waiting, done };
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 500 && !(await check()); i++) await new Promise((r) => setTimeout(r, 10));
}

const exists = (file: string) =>
  lstat(file).then(
    () => true,
    () => false,
  );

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

test('a trial browser on ::1 never borrows a foreign 127.0.0.1 listener as its own', async (t) => {
  const foreign = await listen(
    t,
    '{"webSocketDebuggerUrl":"ws://127.0.0.1/devtools/browser/not-this-trial"}',
  );
  const port = portOf(foreign);
  const { inBoundary } = await trialTemp(t, 'ipv6');
  // The fixture's log proves it held ::1 while the start polled.
  await assert.rejects(
    startBlindTrialBrowser({ ...fast, port, inBoundary }),
    /did not answer as this trial's own.*fixture: listening on ::1/s,
  );
});

// Regression: a start killed mid-launch left a claim that a retry and restore
// could both take over. The kernel drops the capsule lock with its holder.
test('after an interrupted start, restore stops its browser and a later retry never starts one', async (t) => {
  const port = await freePort(t);
  const { capsule, dir, pidFile, browsers, inBoundary } = await trialTemp(t, 'gated');
  const starting = startBlindTrialBrowser({ ...fast, port, inBoundary });
  await until(() => exists(path.join(dir, 'start-shell')));
  const orphan = Number(await readFile(pidFile, 'utf8'));
  browsers.add(orphan);
  process.kill(Number(await readFile(path.join(dir, 'start-shell'), 'utf8')), 'SIGKILL');
  await assert.rejects(starting, /did not start on its capsule CDP port/);
  // Release, then restore, then retry.
  const result = await restoreTrialBrowser(capsule).done;
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(alive(orphan), false);
  await assert.rejects(
    startBlindTrialBrowser({ ...fast, port, inBoundary }),
    /The trial temp directory is gone/,
  );
  assert.equal(await exists(dir), false);
});

test("after an interrupted start, a retry replaces its browser and restore stops the retry's", async (t) => {
  const port = await freePort(t);
  const { capsule, dir, pidFile, browsers, inBoundary } = await trialTemp(t, 'gated');
  const starting = startBlindTrialBrowser({ ...fast, port, inBoundary });
  await until(() => exists(path.join(dir, 'start-shell')));
  const orphan = Number(await readFile(pidFile, 'utf8'));
  browsers.add(orphan);
  process.kill(Number(await readFile(path.join(dir, 'start-shell'), 'utf8')), 'SIGKILL');
  await assert.rejects(starting, /did not start on its capsule CDP port/);
  // Release, then retry, then restore. The retry stops the orphan and launches its own.
  const retry = startBlindTrialBrowser({ ...fast, port, inBoundary });
  await until(async () => Number(await readFile(pidFile, 'utf8').catch(() => '')) !== orphan);
  const browser = Number(await readFile(pidFile, 'utf8'));
  browsers.add(browser);
  assert.equal(alive(orphan), false);
  await writeFile(path.join(dir, 'gate'), '');
  assert.equal(await retry, 'started');
  const result = await restoreTrialBrowser(capsule).done;
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(alive(browser), false);
  assert.equal(await exists(dir), false);
});

test('a start after restore removed the temp directory never recreates it', async (t) => {
  const port = await freePort(t);
  const { capsule, dir, inBoundary } = await trialTemp(t);
  await rm(dir, { recursive: true });
  await rm(path.join(capsule, 'boundary/tmp'));
  await assert.rejects(
    startBlindTrialBrowser({ ...fast, port, inBoundary }),
    /The trial temp directory is gone/,
  );
  assert.equal(await exists(dir), false);
});

// A start that launches after restore looked would leave a live browser. Restore
// blocks on the capsule lock the start holds, then stops what it started.
test('capsule restore waits out a start in flight and stops its browser', async (t) => {
  const port = await freePort(t);
  const { capsule, dir, pidFile, browsers, inBoundary } = await trialTemp(t, 'gated');
  const starting = startBlindTrialBrowser({ ...fast, port, inBoundary });
  await until(() => exists(path.join(dir, 'start-shell')));
  const restoring = restoreTrialBrowser(capsule);
  // The browser binds only once restore is seen blocked on the held lock.
  await restoring.waiting;
  await writeFile(path.join(dir, 'gate'), '');
  assert.equal(await starting, 'started');
  const browser = Number(await readFile(pidFile, 'utf8'));
  browsers.add(browser);
  const result = await restoring.done;
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(alive(browser), false);
  // Restore removed the temp allocation: no later start launches into it.
  await assert.rejects(
    startBlindTrialBrowser({ ...fast, port, inBoundary }),
    /The trial temp directory is gone/,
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

test('capsule restore stops the trial browser and not the process its record names', async (t) => {
  const port = await freePort(t);
  const { pidFile, browsers, capsule, inBoundary } = await trialTemp(t);
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => stopped(other.pid));
  await once(other, 'spawn');
  assert.equal(await startBlindTrialBrowser({ ...fast, port, inBoundary }), 'started');
  const browser = Number(await readFile(pidFile, 'utf8'));
  browsers.add(browser);
  // The worker can rewrite the record: restore finds the browser by its profile.
  await writeFile(pidFile, String(other.pid));
  const result = await restoreTrialBrowser(capsule).done;
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(alive(browser), false);
  assert.equal(alive(other.pid ?? 0), true);
});

test('a slot-configured browser resource gets a trial browser unless its provider owns it', () => {
  const projectJson: RawProjectJson = {
    resources: {
      viewer: { type: 'browser', label: 'Viewer', hooks: { boot: 'launch' } },
      browser: { type: 'browser', label: 'Browser' },
      site: { type: 'browser', label: 'Site', blindTrialBrowser: false },
      server: { type: 'dev-server', label: 'Server' },
    },
  };
  assert.equal(usesBlindTrialBrowser(projectJson, { browser: {} }), true);
  assert.equal(usesBlindTrialBrowser(projectJson, { viewer: {} }), true);
  assert.equal(usesBlindTrialBrowser(projectJson, { site: {} }), false);
  assert.equal(usesBlindTrialBrowser(projectJson, { server: {} }), false);
  assert.equal(usesBlindTrialBrowser({}, { browser: {} }), false);
});

// Regression: prepare started the slot browser on the slot CDP port (7664) while
// the worker environment named the capsule port (59745), where nothing listened.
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
    browser: {
      type: 'browser',
      label: 'Browser',
      hooks: { boot: 'launch-browser --port {{cdp_port}}' },
    },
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
  let slotResources: Record<string, unknown> = { browser: {} };
  const deps = {
    slotResources: async () => slotResources,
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
    assert.match(command, /\/caps\/boundary\/gh-config/);
    assert.doesNotMatch(command, /sandbox-exec/);
    assert.match(command, /PORT=59745/);
    assert.doesNotMatch(command, /7664|launch-browser/);
    // The worker's machine environment, filtered to what a blind worker may receive.
    assert.match(command, /RECIPE_HARNESS_CHROME_BIN=/);
    assert.doesNotMatch(command, /OPERATOR_SECRET/);
  }
  assert.match(sent[1], /--remote-debugging-port=\\"\$PORT\\"/);
  // Only the start runs under the capsule lock restore takes.
  assert.doesNotMatch(sent[0], /trial-browser-start/);
  assert.match(sent[1], /python3 - '\{"action":"trial-browser-start","capsule":"\/caps"/);
  // No browser on the slot, or no capsule browser port: nothing runs.
  sent.length = 0;
  slotResources = {};
  assert.equal(
    await ensureBlindTrialBrowser(run, boundary, { vars, project }, deps),
    'not-applicable',
  );
  slotResources = { browser: {} };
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
