import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createCaptureHelperVideoRecorder } from '../src/recording/capture-helper.js';
import { CaptureSlotBusy, whenCaptureSlotFree } from '../src/recording/capture-helper-preflight.js';

// Like BrokerServer.swift: a connection stops the idle timer and its close restarts it in full.
const BROKER = `
const fs=require('node:fs'),net=require('node:net');
const [socketPath,lockPath,capabilities,,,idle]=process.argv.slice(1);
let open=0,timer;
const arm=()=>{clearTimeout(timer);if(idle&&!open)timer=setTimeout(()=>{fs.rmSync(socketPath,{force:true});process.exit(0)},Number(idle)*1000)};
net.createServer((socket)=>{
  open++;clearTimeout(timer);
  socket.on('error',()=>{});
  socket.on('close',()=>{open--;fs.appendFileSync(lockPath+'.closed','x');arm()});
  const body=Buffer.from(JSON.stringify({protocolVersion:1,brokerVersion:'2.1.0',brokerPid:process.pid,capabilities:JSON.parse(capabilities)??undefined}));
  const frame=Buffer.alloc(5+body.length);frame[0]=0x13;frame.writeUInt32BE(body.length,1);body.copy(frame,5);socket.write(frame);
}).listen(socketPath,()=>{fs.writeFileSync(lockPath,'broker pid='+process.pid+' started='+Math.floor(Date.now()/1000)+' socket='+socketPath+'\\n');arm()});
`;

// Refuses with capture_busy while a broker answers, as the helper does for one it cannot use.
const HELPER = (socketPath: string, attempts: string) => `#!/usr/bin/env node
const fs=require('node:fs'),net=require('node:net');
if(process.argv[2]==='version'){console.log(JSON.stringify({capabilities:['record_session_timing_v1']}));process.exit(0)}
fs.appendFileSync(${JSON.stringify(attempts)},'x');
const socket=net.connect(${JSON.stringify(socketPath)});
socket.once('data',()=>{socket.destroy();process.stderr.write(JSON.stringify({type:'error',code:'capture_busy',message:'busy'})+'\\n');process.exitCode=1});
socket.once('error',()=>{
  const out=process.argv[process.argv.indexOf('--output')+1];
  process.stderr.write(JSON.stringify({type:'record_ready',recording_id:'r'})+'\\n');
  process.on('SIGINT',()=>{fs.writeFileSync(out,'video');process.exit(0)});
  setInterval(()=>{},1000);
});
`;

async function fixture(
  t: test.TestContext,
  idleSeconds: number | null,
  capabilities: string[] | null,
  env: NodeJS.ProcessEnv = { CAPTURE_HELPER_OUTPUT_ROOTS: '[]' },
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ch-old-'));
  const socketPath = path.join(dir, 's.sock');
  const lockPath = path.join(dir, 's.lock');
  const attempts = path.join(dir, 'attempts');
  const helper = path.join(dir, 'helper.cjs');
  await writeFile(helper, HELPER(socketPath, attempts), { mode: 0o755 });
  const broker = spawn(
    process.execPath,
    [
      '-e',
      BROKER,
      socketPath,
      lockPath,
      JSON.stringify(capabilities),
      'daemon',
      ...(idleSeconds === null ? [] : ['--idle-timeout', String(idleSeconds)]),
    ],
    { stdio: 'ignore' },
  );
  t.after(async () => {
    broker.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  });
  for (const deadline = Date.now() + 3_000; !existsSync(lockPath); await delay(20))
    assert.ok(Date.now() < deadline, 'the broker fixture started');
  const record = async (name: string, waitMs: number) => {
    const recorder = createCaptureHelperVideoRecorder({
      captureHelperPath: helper,
      captureSlotWaitMs: waitMs,
      captureSlotPollMs: 100,
      platform: 'darwin',
      preflight: { lockPath, socketPath, env },
    });
    const active = await recorder.start({
      target: { kind: 'window-id', windowId: '1' },
      outputPath: path.join(dir, `${name}.mp4`),
      nodeId: name,
      record: 'full_run',
    });
    return active.stop();
  };
  return {
    broker,
    record,
    lockPath,
    socketPath,
    attempts: async () => (await readFile(attempts, 'utf8')).length,
  };
}

const skip = process.platform === 'win32' ? 'unix sockets' : false;

test(
  'slots waiting on an outdated broker let it idle out, then all record',
  { skip },
  async (t) => {
    const { broker, record, attempts } = await fixture(t, 0.8, ['serve_ndjson_v1']);
    const results = await Promise.all(['a', 'b', 'c'].map((name) => record(name, 4_000)));
    assert.deepEqual(
      results.map((result) => result.segments[0]?.path),
      ['a.mp4', 'b.mp4', 'c.mp4'],
    );
    assert.equal(broker.exitCode, 0, 'the broker ended by its own idle timeout');
    assert.equal(await attempts(), 6, 'each slot was refused once and retried once');
  },
);

test('a persistent outdated broker fails fast and is left to the operator', { skip }, async (t) => {
  const { broker, record } = await fixture(t, null, ['serve_ndjson_v1']);
  const startedAt = Date.now();
  await assert.rejects(record('a', 60_000), (error: Error) => {
    assert.match(error.message, /no idle timeout, so waiting will not free it \(capture_busy\)/);
    assert.match(error.message, /do not stop its process or touch its lock/);
    assert.doesNotMatch(error.message, /\bkill\b|\.lock|\bps -p/);
    return true;
  });
  assert.ok(Date.now() - startedAt < 3_000);
  assert.equal(broker.exitCode, null);
});

test('a busy current broker is retried until the bound', { skip }, async (t) => {
  const { broker, record, attempts } = await fixture(t, 0.8, ['output_roots_v1']);
  await assert.rejects(record('a', 1_500), /Waited 2 s for this host's capture slot; another/);
  assert.ok((await attempts()) > 3, 'polling a usable broker keeps retrying');
  assert.equal(broker.exitCode, null);
});

test(
  'a broker without capabilities still serves callers without output roots',
  { skip },
  async (t) => {
    const { broker, record, attempts } = await fixture(t, null, null, {});
    await assert.rejects(record('a', 1_000), /another capture-helper command/);
    assert.ok((await attempts()) > 3, 'its busy window is waited out like any other');
    assert.equal(broker.exitCode, null);
  },
);

test('a replacement broker is used while the old process is still alive', { skip }, async (t) => {
  const { broker, record, attempts, lockPath, socketPath } = await fixture(t, 60, [
    'serve_ndjson_v1',
  ]);
  const recording = record('a', 5_000);
  // The broker logs each connection it closed: the preflight, the refused attempt, then the probe.
  const closed = async () => (await readFile(`${lockPath}.closed`, 'utf8').catch(() => '')).length;
  await Promise.race([
    recording,
    (async () => {
      for (let left = 200; left > 0 && (await closed()) < 3; left--) await delay(20);
    })(),
  ]);
  assert.equal(await closed(), 3, 'the recorder was refused and then probed the broker');
  assert.equal(await attempts(), 1, 'waiting does not reconnect to the old broker');
  await rm(socketPath);
  await writeFile(lockPath, `broker pid=${process.pid}\n`);
  const result = await recording;
  assert.equal(result.segments[0]?.path, 'a.mp4');
  assert.equal(broker.exitCode, null);
});

test('the wait ends at its bound against a socket that never answers', { skip }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ch-mute-'));
  const paths = { socketPath: path.join(dir, 's.sock'), lockPath: path.join(dir, 's.lock') };
  const mute = net.createServer(() => {});
  await new Promise<void>((resolve) => mute.listen(paths.socketPath, resolve));
  await writeFile(
    paths.lockPath,
    `broker pid=${process.pid} started=1 socket=${paths.socketPath}\n`,
  );
  t.after(async () => {
    mute.close();
    await rm(dir, { recursive: true, force: true });
  });
  const startedAt = Date.now();
  let attempts = 0;
  await assert.rejects(
    whenCaptureSlotFree(
      async () => {
        attempts++;
        throw new CaptureSlotBusy('busy');
      },
      { waitMs: 400, pollMs: 1_000 },
      undefined,
      paths,
    ),
    /capture_busy/,
  );
  assert.ok(Date.now() - startedAt < 1_500, 'the 2 s handshake timeout is cut to what is left');
  assert.equal(attempts, 1, 'the probe used the whole wait, so no attempt starts after it');
});
