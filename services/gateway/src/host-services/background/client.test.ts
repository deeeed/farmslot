import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import {
  BackgroundRequestError,
  BackgroundTimeoutError,
  BackgroundUnavailableError,
  ForkedBackgroundHost,
} from './client.js';

await import('../../runtime/mock-pty.test-support.js');
const { backgroundHostCheck } = await import('../../methods/gateway-doctor.js');

// A plain-node stand-in for child.ts: it speaks the same IPC protocol, and FIXTURE_MODE picks
// how it answers. Forking it costs milliseconds; the real child is covered by child.smoke.
const directory = await mkdtemp(path.join(os.tmpdir(), 'background-client-'));
after(() => rm(directory, { recursive: true, force: true }));
const entry = path.join(directory, 'fixture-child.mjs');
await writeFile(
  entry,
  `
const mode = process.env.FIXTURE_MODE;
const post = (message) => process.send(message);
process.on('disconnect', () => process.exit(0));
process.on('message', (message) => {
  if (message.type === 'shutdown') {
    if (mode === 'ignore-shutdown') return;
    process.exit(0);
  }
  if (message.type === 'cancel') return;
  const base = { type: 'result', id: message.id, operation: message.operation, rssBytes: 1_048_576 };
  if (mode === 'hang') return;
  if (mode === 'hang-burst-then-ok') {
    if (message.params?.command === 'hang') return;
    return post({ ...base, ok: true, value: { exitCode: 0, stdout: 'ok', stderr: '' }, exec: {} });
  }
  if (mode === 'by-command') {
    const { command } = message.params;
    if (command === 'hang') return;
    if (command === 'fail')
      return post({ ...base, ok: false, error: { name: 'Error', message: 'probe broke' }, exec: {} });
    const answer = () =>
      post({ ...base, ok: true, value: { exitCode: 0, stdout: command, stderr: '' }, exec: {} });
    return command === 'slow' ? setTimeout(answer, 150) : answer();
  }
  if (mode === 'crash') process.exit(3);
  if (mode === 'fail')
    return post({ ...base, ok: false, error: { name: 'Error', message: 'probe broke' }, exec: {} });
  post({ ...base, ok: true, value: message.params, exec: { shell: { calls: 2, seconds: 0.5 } } });
});
const ready = () => post({ type: 'ready', pid: process.pid, rssBytes: 1_048_576, activeResources: [] });
if (mode === 'slow-ready') setTimeout(ready, 300);
else if (mode !== 'never-ready') ready();
`,
);

function host(
  mode: string,
  overrides: { shutdownGraceMs?: number; startupBudgetMs?: number } = {},
): ForkedBackgroundHost {
  const instance = new ForkedBackgroundHost({
    entry,
    execArgv: [],
    env: { ...process.env, FIXTURE_MODE: mode, FARMSLOT_GATEWAY_BACKGROUND: '1' },
    restartDelaysMs: [20, 40],
    shutdownGraceMs: overrides.shutdownGraceMs ?? 2_000,
    ...(overrides.startupBudgetMs ? { startupBudgetMs: overrides.startupBudgetMs } : {}),
  });
  after(() => instance.stop());
  return instance;
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const scan = { deadlineMs: 5_000 };

test('a request returns the child result and accumulates its exec tally', async () => {
  const background = host('echo');
  background.start();
  assert.equal(background.active(), true);
  assert.deepEqual(await background.request('decisions.scan', {}, scan), {});
  await background.request('decisions.scan', {}, scan);
  const status = background.status();
  assert.equal(status.state, 'ready');
  assert.equal(status.rssBytes, 1_048_576);
  assert.deepEqual(status.exec['decisions.scan'], { shell: { calls: 4, seconds: 1 } });
});

test('an operation that fails in the child rejects with its message', async () => {
  const background = host('fail');
  background.start();
  await assert.rejects(background.request('decisions.scan', {}, scan), (error: unknown) => {
    assert.ok(error instanceof BackgroundRequestError);
    assert.equal(error.message, 'probe broke');
    return true;
  });
  assert.equal(background.status().failures['decisions.scan']?.message, 'probe broke');
});

test('a healthy request clears the failure before it, for its own operation only', async () => {
  const background = host('by-command');
  background.start();
  await until(() => background.status().state === 'ready', 'ready');
  const read = (command: string, deadlineMs = 5_000) =>
    background.request('commands.read', { command, cwd: '/', timeout: 5_000 }, { deadlineMs });
  const doctor = () => backgroundHostCheck(background.status());

  // Issued before the failure: its late success says nothing about what failed after it.
  const older = read('slow');
  await assert.rejects(read('fail'), BackgroundRequestError);
  await older;
  assert.equal(doctor().warn, true);
  assert.match(doctor().detail, /failed: commands\.read: probe broke/);

  await assert.rejects(
    background.request('taskPins.retain', { command: 'hang', cwd: '/' }, { deadlineMs: 50 }),
    BackgroundTimeoutError,
  );
  await read('ok');
  assert.deepEqual(Object.keys(background.status().failures), ['taskPins.retain']);
  await background.request('taskPins.retain', { command: 'ok', cwd: '/' }, scan);
  assert.deepEqual(background.status().failures, {});
  assert.equal(doctor().warn, undefined);

  // A new failure warns again.
  await assert.rejects(read('fail'), BackgroundRequestError);
  assert.equal(background.status().failures['commands.read']?.count, 1);
  assert.equal(doctor().warn, true);
});

test('two missed deadlines kill a wedged child, which restarts', async () => {
  const background = host('hang');
  background.start();
  await until(() => background.status().state === 'ready', 'first ready');
  const pid = background.status().pid;
  for (let miss = 0; miss < 2; miss++)
    await assert.rejects(
      background.request('decisions.scan', {}, { deadlineMs: 50 }),
      BackgroundTimeoutError,
    );
  await until(() => background.status().restarts === 1, 'the wedge restart');
  assert.equal(background.status().lastExit?.signal, 'SIGKILL');
  await until(() => background.status().state === 'ready', 'ready after restart');
  assert.notEqual(background.status().pid, pid);
});

test('a slow start is not a missed deadline and never restarts the child', async () => {
  const slow = host('slow-ready');
  slow.start();
  // The answer deadline starts once the request is sent, after the child is ready.
  assert.deepEqual(await slow.request('decisions.scan', {}, { deadlineMs: 100 }), {});

  const stuck = host('never-ready', { startupBudgetMs: 100 });
  stuck.start();
  for (let attempt = 0; attempt < 2; attempt++)
    await assert.rejects(
      stuck.request('decisions.scan', {}, { deadlineMs: 50 }),
      /did not become ready within 100 ms/,
    );
  assert.equal(stuck.status().restarts, 0);
  assert.equal(stuck.status().state, 'starting');
});

test('a crash rejects pending work, refuses requests while down, then recovers', async () => {
  const background = host('crash');
  background.start();
  await assert.rejects(background.request('decisions.scan', {}, scan), (error: unknown) => {
    assert.ok(error instanceof BackgroundUnavailableError);
    assert.match(error.message, /exited \(code 3/);
    return true;
  });
  assert.equal(background.status().state, 'restarting');
  await assert.rejects(
    background.request('decisions.scan', {}, scan),
    /background process is restarting after exit \(code 3/,
  );
  await until(() => background.status().state === 'ready', 'ready after the crash');
  assert.equal(background.status().restarts, 1);
});

test('stop asks the child to exit and kills one that ignores it', async () => {
  const clean = host('echo');
  clean.start();
  await until(() => clean.status().state === 'ready', 'ready');
  await clean.stop();
  assert.equal(clean.status().state, 'stopped');
  assert.equal(clean.status().lastExit?.code, 0);
  assert.equal(clean.active(), false);

  const stubborn = host('ignore-shutdown', { shutdownGraceMs: 50 });
  stubborn.start();
  await until(() => stubborn.status().state === 'ready', 'ready');
  await stubborn.stop();
  assert.equal(stubborn.status().lastExit?.signal, 'SIGKILL');
  assert.equal(stubborn.status().state, 'stopped');
});

test('FARMSLOT_GATEWAY_BACKGROUND=0 keeps every operation in-process', () => {
  const disabled = new ForkedBackgroundHost({
    entry,
    env: { ...process.env, FARMSLOT_GATEWAY_BACKGROUND: '0' },
  });
  disabled.start();
  assert.equal(disabled.active(), false);
  assert.equal(disabled.status().state, 'disabled');
});

test('concurrent timeouts in one burst count as a single miss and do not falsely SIGKILL a healthy child', async () => {
  const background = host('hang-burst-then-ok');
  background.start();
  await until(() => background.status().state === 'ready', 'ready');
  const pid = background.status().pid;

  // Dispatch 5 concurrent requests that all time out together in the same burst window.
  const burst = Array.from({ length: 5 }, () =>
    assert.rejects(
      background.request(
        'commands.read',
        { command: 'hang', cwd: '/', timeout: 50 },
        { deadlineMs: 50 },
      ),
      BackgroundTimeoutError,
    ),
  );
  await Promise.all(burst);

  // Wait briefly to confirm no SIGKILL or restart occurred.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(background.status().restarts, 0);
  assert.equal(background.status().pid, pid);
  assert.equal(background.status().state, 'ready');

  // A subsequent healthy request succeeds on the exact same child and resets miss tracking.
  assert.deepEqual(
    await background.request(
      'commands.read',
      { command: 'ok', cwd: '/', timeout: 1_000 },
      { deadlineMs: 1_000 },
    ),
    { exitCode: 0, stdout: 'ok', stderr: '' },
  );
  assert.equal(background.status().restarts, 0);
  assert.equal(background.status().pid, pid);
});

test('a child already sent SIGKILL is never killed or logged twice before exit arrives', async (t) => {
  const errorLogs: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    errorLogs.push(args.map(String).join(' '));
  });
  const background = host('hang');
  background.start();
  await until(() => background.status().state === 'ready', 'first ready');
  const pid = background.status().pid!;

  // Hold SIGKILL without exiting the child so subsequent timeouts arrive before 'exit'.
  const realKill = ChildProcess.prototype.kill;
  const sigkills: Array<{ pid: number | undefined; signal: unknown }> = [];
  const releaseHeldChild = () => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  };
  t.mock.method(ChildProcess.prototype, 'kill', function (this: ChildProcess, signal?: unknown) {
    if (this.pid === pid && signal === 'SIGKILL') {
      sigkills.push({ pid: this.pid, signal });
      return true;
    }
    return realKill.call(this, signal as NodeJS.Signals | number | undefined);
  });
  t.after(releaseHeldChild);

  // 4 sequential timeouts: misses #1 and #2 trigger SIGKILL once; misses #3 and #4 arrive before
  // exit and must be ignored by the killingChildren guard instead of killing/logging a second time.
  for (let attempt = 0; attempt < 4; attempt++) {
    await assert.rejects(
      background.request('decisions.scan', {}, { deadlineMs: 40 }),
      BackgroundTimeoutError,
    );
  }
  const wedgeLogs = errorLogs.filter((line) => line.includes(`pid ${pid} missed`));
  assert.equal(sigkills.length, 1, 'SIGKILL must be sent at most once per child');
  assert.equal(wedgeLogs.length, 1, 'wedge restart must be logged at most once per child');

  // Release the real kill so teardown restarts/stops cleanly.
  releaseHeldChild();
  await until(() => background.status().restarts === 1, 'single wedge restart');
});
