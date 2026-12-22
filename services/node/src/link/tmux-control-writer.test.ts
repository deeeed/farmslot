import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { prepareLiteralTerminalPayload } from '../commands/terminal-input.js';

import { supportsPaneModeChangedEvents } from './tmux-control-pipe.js';
import { createTmuxControlWriter, requestedWindowName } from './tmux-control-writer.js';

// Real tmux only on the test runner's private server (scripts/quality/run-tsx-tests.mjs).
const tmuxSandbox =
  !process.env.TMUX &&
  process.env.TMUX_TMPDIR &&
  process.env.FARMSLOT_TMUX_SANDBOX ===
    `${process.env.TMUX_TMPDIR}/tmux-${process.getuid?.() ?? 0}/default`
    ? process.env.FARMSLOT_TMUX_SANDBOX
    : null;

async function startTmuxSandbox(t: TestContext) {
  if (!tmuxSandbox) {
    t.skip('needs the test runner tmux sandbox (FARMSLOT_TMUX_SANDBOX)');
    return null;
  }
  const logDir = await mkdtemp(path.join(tmpdir(), 'nl-ctl-w-'));
  t.after(() => rm(logDir, { recursive: true, force: true }));
  const tmuxEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== 'TMUX' && k !== 'TMUX_PANE') tmuxEnv[k] = v;
  }
  const runTmux = (args: string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      const child = spawn('tmux', ['-S', tmuxSandbox, '-f', '/dev/null', ...args], {
        env: tmuxEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
      child.once('error', reject);
      child.once('close', (code) =>
        code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr.trim() || `exit ${code}`)),
      );
    });
  try {
    await runTmux(['-V']);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      t.skip('tmux is not installed');
      return null;
    }
    throw error;
  }
  return { logDir, tmuxEnv, runTmux };
}

async function writeTmuxProxy(
  dir: string,
  name: string,
  onLineBody: string,
  onStdoutLineBody?: string,
): Promise<string> {
  const scriptPath = path.join(dir, name);
  const stdoutSetup = onStdoutLineBody
    ? `let outBuf = '';
child.stdout.on('data', (chunk) => {
  process.stdout.write(chunk);
  outBuf += chunk.toString('utf8');
  for (let i = outBuf.indexOf('\\n'); i >= 0; i = outBuf.indexOf('\\n')) {
    const outLine = outBuf.slice(0, i);
    outBuf = outBuf.slice(i + 1);
    ${onStdoutLineBody}
  }
});`
    : '';
  const stdio = onStdoutLineBody ? `['pipe', 'pipe', 'inherit']` : `['pipe', 'inherit', 'inherit']`;
  await writeFile(
    scriptPath,
    `#!${process.execPath}
const { spawn } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const tmuxSandbox = ${JSON.stringify(tmuxSandbox)};
const args = process.argv.slice(2);
const forwardArgs = args[0] === '-S' && args[1] === tmuxSandbox ? args.slice(2) : args;
const child = spawn('tmux', ['-S', tmuxSandbox, ...forwardArgs], { stdio: ${stdio} });
process.on('SIGTERM', () => child.kill());
child.on('exit', (code) => process.exit(code ?? 1));
${stdoutSetup}
let buf = '';
let seenSet = false;
process.stdin.on('data', (chunk) => {
  buf += chunk;
  for (let i = buf.indexOf('\\n'); i >= 0; i = buf.indexOf('\\n')) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    ${onLineBody}
  }
});
process.stdin.on('end', () => child.stdin.end());
`,
    { mode: 0o755 },
  );
  return scriptPath;
}

async function waitFileReady(file: string): Promise<void> {
  for (let i = 0; i < 40 && !(await readFile(file).catch(() => null)); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function readUntil(file: string, length: number): Promise<string> {
  let text = '';
  for (let i = 0; i < 40 && text.length < length; i += 1) {
    text = await readFile(file, 'utf8').catch(() => '');
    if (text.length < length) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return text;
}

test('supportsPaneModeChangedEvents and requestedWindowName handle version and target shapes', () => {
  assert.equal(supportsPaneModeChangedEvents('3.0a'), false);
  assert.equal(supportsPaneModeChangedEvents('3.1c'), false);
  assert.equal(supportsPaneModeChangedEvents('3.2'), true);
  assert.equal(supportsPaneModeChangedEvents('3.7c'), true);
  assert.equal(supportsPaneModeChangedEvents('master'), true);

  assert.equal(requestedWindowName('slot:dev'), 'dev');
  assert.equal(requestedWindowName('=slot:dev.0'), 'dev');
  assert.equal(requestedWindowName('slot:=dev'), 'dev');
  assert.equal(requestedWindowName('=slot:=dev.0'), 'dev');
  assert.equal(requestedWindowName('slot:='), null);
  assert.equal(requestedWindowName('slot:0.0'), null);
  assert.equal(requestedWindowName('%12'), null);
  assert.equal(requestedWindowName('slot'), null);
});

test('separate paste/control/paste batches preserve Ctrl-C through literal payload sanitizer', () => {
  const paste1 = '\x1b[200~first\x1b[201~';
  const paste2 = '\x1b[200~second\x1b[201~';
  const separate = [paste1, '\x03', paste2].map(prepareLiteralTerminalPayload);
  assert.deepEqual(separate, [paste1, '\x03', paste2]);
  // Contrast: merging all three into one batch would cause sanitizer to strip the intervening Ctrl-C.
  assert.equal(prepareLiteralTerminalPayload(`${paste1}\x03${paste2}`).includes('\x03'), false);
});

test('tmux control writer pipelines steady-state writes and exits copy-mode via %pane-mode-changed', async (t) => {
  const sandbox = await startTmuxSandbox(t);
  if (!sandbox) return;
  const session = `fs_pipe_${process.pid}_${Date.now()}`;
  const file = path.join(sandbox.logDir, 'pipe.log');
  t.after(() => sandbox.runTmux(['kill-session', '-t', session]).catch(() => undefined));
  const pane = await sandbox.runTmux([
    'new-session',
    '-d',
    '-P',
    '-F',
    '#{pane_id}',
    '-s',
    session,
    `sh -c 'stty raw -echo && exec cat > "${file}"'`,
  ]);
  await waitFileReady(file);

  const cmdLog = path.join(sandbox.logDir, 'cmds.log');
  const countingTmux = await writeTmuxProxy(
    sandbox.logDir,
    'tmux-count',
    `appendFileSync(${JSON.stringify(cmdLog)}, line.split(' ')[0] + '\\n');
     child.stdin.write(line + '\\n');`,
  );
  const writer = createTmuxControlWriter({
    binary: countingTmux,
    session,
    target: pane,
    explicitPaneId: pane,
    env: sandbox.tmuxEnv,
  });
  t.after(() => writer.close());

  assert.equal(await writer.write('w'), true);
  const readCmds = async () =>
    (await readFile(cmdLog, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
  const afterWarmup = (await readCmds()).length;

  assert.equal(await writer.write('a'), true);
  assert.equal(await writer.write('b'), true);
  assert.equal(await writer.write('c'), true);
  assert.deepEqual((await readCmds()).slice(afterWarmup), [
    'set-buffer',
    'paste-buffer',
    'set-buffer',
    'paste-buffer',
    'set-buffer',
    'paste-buffer',
  ]);

  await sandbox.runTmux(['copy-mode', '-t', pane]);
  assert.equal(
    await sandbox.runTmux(['display-message', '-p', '-t', pane, '#{pane_in_mode}']),
    '1',
  );
  assert.equal(await writer.write('Z'), true);
  assert.equal(
    await sandbox.runTmux(['display-message', '-p', '-t', pane, '#{pane_in_mode}']),
    '0',
  );
  assert.equal(await readUntil(file, 5), 'wabcZ');
});

test('a prewarmed writer finds its channel and pane ready, and types nothing by itself', async (t) => {
  const sandbox = await startTmuxSandbox(t);
  if (!sandbox) return;
  const session = `fs_prewarm_${process.pid}_${Date.now()}`;
  const file = path.join(sandbox.logDir, 'pipe.log');
  t.after(() => sandbox.runTmux(['kill-session', '-t', session]).catch(() => undefined));
  await sandbox.runTmux([
    ...['new-session', '-d', '-s', session],
    `sh -c 'stty raw -echo && exec cat > "${file}"'`,
  ]);
  await waitFileReady(file);
  const cmdLog = path.join(sandbox.logDir, 'cmds.log');
  const binary = await writeTmuxProxy(
    sandbox.logDir,
    'tmux-prewarm',
    `appendFileSync(${JSON.stringify(cmdLog)}, line.split(' ')[0] + '\\n');
     child.stdin.write(line + '\\n');`,
  );
  const commands = async () => (await readFile(cmdLog, 'utf8').catch(() => '')).split('\n');
  const writer = createTmuxControlWriter({
    ...{ binary, session, target: session, env: sandbox.tmuxEnv },
  });
  t.after(() => writer.close());
  writer.prewarm();
  writer.prewarm();
  for (let i = 0; i < 100 && !(await commands()).includes('display-message'); i += 1)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await commands()).filter((name) => name === 'display-message').length, 1);
  assert.ok(!(await commands()).some((name) => /paste-buffer|send-keys/.test(name)));

  const key = { stream: 'prewarm', n: 1 };
  assert.equal(await writer.write('a', key), true);
  assert.equal(await writer.write('a', key), false, 'a resent key is typed once');
  assert.equal(await readUntil(file, 1), 'a');
});

test('named role window rejects pre-admission after target window dies and sends 0 bytes to sibling window', async (t) => {
  const sandbox = await startTmuxSandbox(t);
  if (!sandbox) return;
  const session = `fs_role_${process.pid}_${Date.now()}`;
  const workerFile = path.join(sandbox.logDir, 'worker.log');
  const devFile = path.join(sandbox.logDir, 'dev.log');
  t.after(() => sandbox.runTmux(['kill-session', '-t', session]).catch(() => undefined));

  await sandbox.runTmux([
    'new-session',
    '-d',
    '-s',
    session,
    '-n',
    'worker',
    `sh -c 'stty raw -echo && exec cat > "${workerFile}"'`,
  ]);
  await sandbox.runTmux([
    'new-window',
    '-t',
    session,
    '-n',
    'dev',
    `sh -c 'stty raw -echo && exec cat > "${devFile}"'`,
  ]);
  await Promise.all([waitFileReady(workerFile), waitFileReady(devFile)]);

  const eventLog = path.join(sandbox.logDir, 'window-close.log');
  const observingTmux = await writeTmuxProxy(
    sandbox.logDir,
    'tmux-role-observe',
    `child.stdin.write(line + '\\n');`,
    `if (outLine.startsWith('%window-close ') || outLine.startsWith('%unlinked-window-close ')) {
       appendFileSync(${JSON.stringify(eventLog)}, outLine + '\\n');
     }`,
  );
  const writer = createTmuxControlWriter({
    binary: observingTmux,
    session,
    target: `${session}:dev`,
    env: sandbox.tmuxEnv,
  });
  t.after(() => writer.close());

  assert.equal(await writer.write('OK'), true);
  assert.equal(await readUntil(devFile, 2), 'OK');
  assert.equal(await readFile(workerFile, 'utf8'), '');

  // Kill `dev` window and wait for tmux's real %window-close notification on the control pipe.
  await sandbox.runTmux(['kill-window', '-t', `${session}:dev`]);
  assert.ok((await readUntil(eventLog, 1)).includes('window-close'));

  await assert.rejects(() => writer.write('MUST_NOT_HIT_WORKER'), {
    code: 'TERMINAL_FALLBACK',
    details: { admitted: false },
  });
  // Flush a sentinel directly to `worker` and assert nothing preceded it in the FIFO PTY log.
  const sentinel = 'SENTINEL_ONLY';
  await sandbox.runTmux(['send-keys', '-t', `${session}:worker`, '-l', sentinel]);
  assert.equal(await readUntil(workerFile, sentinel.length), sentinel);
});

test('pipelined set-buffer distinguishes pipe close (uncertain) from explicit tmux %error (pre-admission fallback)', async (t) => {
  const sandbox = await startTmuxSandbox(t);
  if (!sandbox) return;
  const session = `fs_err_${process.pid}_${Date.now()}`;
  const file = path.join(sandbox.logDir, 'err.log');
  t.after(() => sandbox.runTmux(['kill-session', '-t', session]).catch(() => undefined));
  const pane = await sandbox.runTmux([
    'new-session',
    '-d',
    '-P',
    '-F',
    '#{pane_id}',
    '-s',
    session,
    `sh -c 'stty raw -echo && exec cat > "${file}"'`,
  ]);
  await waitFileReady(file);

  // Case 1: Pipe closes after both set-buffer and paste-buffer have been pipelined -> uncertain (no replay).
  // Buffer set-buffer until paste-buffer arrives in the same pipelined chunk, then terminate before
  // tmux replies so setRes deterministically rejects from pipe close (not %error).
  const dropProxy = await writeTmuxProxy(
    sandbox.logDir,
    'tmux-drop',
    `if (line.startsWith('set-buffer ')) { seenSet = true; continue; }
     if (seenSet && line.startsWith('paste-buffer ')) {
       child.kill('SIGKILL');
       process.exit(1);
     }
     child.stdin.write(line + '\\n');`,
  );
  const dropWriter = createTmuxControlWriter({
    binary: dropProxy,
    session,
    target: pane,
    explicitPaneId: pane,
    env: sandbox.tmuxEnv,
  });
  t.after(() => dropWriter.close());

  await assert.rejects(
    () => dropWriter.write('X'),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'TERMINAL_WRITE_UNCERTAIN');
      assert.equal((err as { details?: { admitted?: boolean } }).details?.admitted, undefined);
      return true;
    },
  );

  // Case 2: Real tmux returns explicit %error for set-buffer -> provably pre-admission TERMINAL_FALLBACK.
  const errProxy = await writeTmuxProxy(
    sandbox.logDir,
    'tmux-seterr',
    `if (line.startsWith('set-buffer ')) {
       child.stdin.write(line.replace(/^set-buffer /, 'set-buffer -Z ') + '\\n');
       continue;
     }
     child.stdin.write(line + '\\n');`,
  );
  const errWriter = createTmuxControlWriter({
    binary: errProxy,
    session,
    target: pane,
    explicitPaneId: pane,
    env: sandbox.tmuxEnv,
  });
  t.after(() => errWriter.close());

  await assert.rejects(() => errWriter.write('Y'), {
    code: 'TERMINAL_FALLBACK',
    details: { admitted: false },
  });
});
