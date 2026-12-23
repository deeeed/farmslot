#!/usr/bin/env node
// Real ScreenCaptureKit check of callers sharing the host's one broker (macOS, about 25 s).
// Needs Screen Recording permission for the launching terminal. Opens two small windows of its own.
//   node scripts/e2e/shared-broker.mjs [path/to/capture-helper]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const helper = path.resolve(
  process.argv[2] ?? path.join(here, '../../.build/release/capture-helper'),
);
const tmp = mkdtempSync(path.join(os.tmpdir(), 'ch-shared-'));
const children = new Set();

function start(command, args, env = {}) {
  const child = spawn(command, args, { env: { ...process.env, ...env } });
  children.add(child);
  const run = { child, stdout: '', stderr: '' };
  child.stdout.on('data', (data) => (run.stdout += data));
  child.stderr.on('data', (data) => (run.stderr += data));
  run.done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      children.delete(child);
      resolve({ code, stdout: run.stdout, stderr: run.stderr });
    });
  });
  return run;
}
const capture = (args, env) => start(helper, args, env);
const record = (id, name, seconds, env) =>
  capture(
    ['record', '--window-id', id, '--duration', String(seconds), '-o', path.join(tmp, name)],
    env,
  );
const codes = (text) => [...text.matchAll(/"code":"([^"]+)"/gu)].map((match) => match[1]);

async function until(run, text) {
  for (const deadline = Date.now() + 8000; !run.stderr.includes(text); ) {
    assert.ok(Date.now() < deadline && run.child.exitCode === null, `no ${text}: ${run.stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
function recorded(result, name) {
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(codes(result.stderr), []);
  assert.doesNotMatch(result.stderr, /-3805/u);
  const complete = JSON.parse(result.stderr.trim().split('\n').at(-1));
  assert.equal(complete.type, 'record_complete');
  const timing = JSON.parse(readFileSync(path.join(tmp, `${name}.timing.json`), 'utf8'));
  assert.ok(statSync(path.join(tmp, name)).size > 1000 && timing.frames_ms.length > 10);
  return `${name}: ${complete.frames} frames`;
}
async function check(name, body) {
  const detail = await body();
  console.log(`PASS  ${name}: ${detail}`);
}

try {
  const windows = start('swift', [path.join(here, 'test-windows.swift')]);
  const ids = [];
  for await (const line of createInterface({ input: windows.child.stdout })) {
    ids.push(line.trim());
    if (ids.length === 2) break;
  }
  assert.equal(ids.length, 2, windows.stderr);
  const [one, two] = ids;

  await check('two windows record together while list runs', async () => {
    const recordings = [record(one, 'a.mp4', 4), record(two, 'b.mp4', 4)];
    await Promise.all(recordings.map((run) => until(run, '"record_ready"')));
    const lists = [];
    for (let i = 0; i < 3; i++) lists.push(await capture(['list', '--json']).done);
    for (const list of lists) assert.equal(list.code, 0, list.stderr);
    const [a, b] = await Promise.all(recordings.map((run) => run.done));
    return `${recorded(a, 'a.mp4')}, ${recorded(b, 'b.mp4')}, 3 lists exit 0`;
  });

  await check('a second recording of one window is busy, the first is unharmed', async () => {
    const first = record(one, 'first.mp4', 3);
    await until(first, '"record_ready"');
    const second = await record(one, 'second.mp4', 1).done;
    assert.equal(second.code, 1, second.stderr);
    assert.deepEqual(codes(second.stderr), ['capture_busy']);
    assert.equal(existsSync(path.join(tmp, 'second.mp4')), false);
    return `capture_busy, ${recorded(await first.done, 'first.mp4')}`;
  });

  await check('a stream started on another socket and a recording share one window', async () => {
    const stream = capture(['stream', '--framed', '--window-id', one], {
      CAPTURE_HELPER_SOCKET: path.join('/tmp', `ch-e2e-${process.pid}.sock`),
    });
    await until(stream, '"added"');
    const bytes = stream.stdout.length;
    const line = recorded(await record(one, 'streamed.mp4', 3).done, 'streamed.mp4');
    assert.ok(stream.stdout.length > bytes, 'the stream stalled during the recording');
    stream.child.stdin.end('q\n');
    const ended = await stream.done;
    assert.equal(ended.code, 0, ended.stderr);
    assert.deepEqual(codes(ended.stderr), []);
    return `${line}, stream exit 0`;
  });

  await check('output roots hold for real captures', async () => {
    const allowed = path.join(tmp, 'task');
    mkdirSync(allowed);
    const env = { CAPTURE_HELPER_OUTPUT_ROOTS: JSON.stringify([allowed]) };
    for (const args of [['record', '--duration', '1'], ['snapshot']]) {
      const target = path.join(tmp, 'outside', 'x');
      const refused = await capture([...args, '--window-id', one, '-o', target], env).done;
      assert.equal(refused.code, 1, refused.stderr);
      assert.deepEqual(codes(refused.stderr), ['output_not_allowed']);
      assert.equal(existsSync(path.dirname(target)), false);
    }
    const shot = path.join(allowed, 'shot.png');
    const snapshot = await capture(['snapshot', '--window-id', one, '-o', shot], env).done;
    assert.equal(snapshot.code, 0, snapshot.stderr);
    assert.ok(statSync(shot).size > 100);
    return recorded(await record(one, 'task/run.mp4', 1, env).done, 'task/run.mp4');
  });
} finally {
  for (const child of children) child.kill('SIGTERM');
  rmSync(tmp, { recursive: true, force: true });
}
