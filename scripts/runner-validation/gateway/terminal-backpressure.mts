// Live proof of terminal fan-out backpressure on a private authenticated gateway.
// Two viewers attach to one slot terminal on a private tmux server. One stops reading its
// socket while the pane floods output. The gateway must keep both connections open, stop queueing
// output for the slow viewer, keep the healthy one streaming, and have tmux repaint the current
// screen for the slow viewer once it reads again. Only owned processes and the private tmux socket
// are touched.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { WebSocket } from 'ws';

const code = fileURLToPath(new URL('../../../', import.meta.url));
const home = await mkdtemp(path.join(os.tmpdir(), 'terminal-pressure-'));
const output = path.resolve(
  process.env.FARMSLOT_PROOF_OUTPUT_DIR ?? 'temp/terminal-backpressure-proof',
);
// A short private tmux directory: the socket path must stay under the Unix socket length limit.
const tmuxDir = await mkdtemp('/tmp/fs-pressure-tmux-');
const tmuxSocket = path.join(tmuxDir, `tmux-${os.userInfo().uid}`, 'default');
// tmux creates this directory for its default socket, but not for one named with -S.
await mkdir(path.dirname(tmuxSocket), { mode: 0o700 });
delete process.env.TMUX;
delete process.env.TMUX_PANE;
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  TMUX_TMPDIR: tmuxDir,
  FARMSLOT_HOME: home,
  FARMSLOT_RUNS_DIR: path.join(home, 'runs'),
  FARMSLOT_POOL_DIR: path.join(home, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(home, 'projects'),
  FARMSLOT_TEST_STATUS_FILE: path.join(home, 'status.json'),
});
const slotId = 'pressure-slot';
const load = (file: string) => import(pathToFileURL(path.join(code, file)).href);
await mkdir(path.join(home, 'pool'));
await mkdir(path.join(home, 'runs'));
await mkdir(path.join(home, 'projects', 'pressure-proof'), { recursive: true });
await mkdir(path.join(home, 'checkout'));
await mkdir(output, { recursive: true });
await writeFile(
  path.join(home, 'projects', 'pressure-proof', 'project.json'),
  JSON.stringify({ name: 'pressure-proof', default_branch: 'main', hooks: {} }),
);
await writeFile(
  path.join(home, 'pool', 'local.json'),
  JSON.stringify({
    machine: 'local',
    host: 'localhost',
    ssh_user: os.userInfo().username,
    project: 'pressure-proof',
    platform: 'cli',
    slots: [{ id: slotId, repo: path.join(home, 'checkout'), session: slotId }],
  }),
);
await writeFile(
  path.join(home, 'status.json'),
  JSON.stringify({ slots: [{ slot: slotId, lifecycle: 'ready' }] }),
);

const { createGatewayAuthRuntime } = await load('services/gateway/src/security/auth.ts');
const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: home });
const person = auth.writer.createPrincipal({ type: 'person', displayName: 'Pressure proof' }, [
  { role: 'admin', scope: { kind: 'global' } },
]);
const secret = auth.writer.issueCredential(person.id, 'Disposable proof');
const grant = await auth.writer.exchangePersonCredential(secret.secret, {
  deviceName: 'Proof',
  deviceKind: 'cli',
});
const { createWebSocketServer } = await load('services/gateway/src/server.ts');
const { TERMINAL_BUFFER_LIMIT, TERMINAL_RESYNC_MARK } = await load(
  'services/gateway/src/methods/terminal-frame.ts',
);

interface Viewer {
  ws: WebSocket;
  data: string[];
  bytes: number;
  call<T>(method: string, params: unknown): Promise<T>;
}
const tmux = (...args: string[]) =>
  execFileSync('tmux', ['-S', tmuxSocket, ...args], { encoding: 'utf8' });
const until = async (condition: () => boolean, what: string | (() => string), ms = 30_000) => {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for ${typeof what === 'function' ? what() : what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const server = createServer();
const wss: { clients: Set<WebSocket> } = createWebSocketServer(server, auth);
const queuedBytes = () => Math.max(...[...wss.clients].map((socket) => socket.bufferedAmount));
const viewers: Viewer[] = [];
const evidence: Record<string, unknown> = { limitBytes: TERMINAL_BUFFER_LIMIT };
try {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = `ws://127.0.0.1:${address.port}/ws`;

  async function viewer(): Promise<Viewer> {
    const ws = new WebSocket(url);
    const pending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void }>();
    let seq = 0;
    const self: Viewer = {
      ws,
      data: [],
      bytes: 0,
      call<T>(method: string, params: unknown) {
        const id = `pressure-${++seq}`;
        ws.send(JSON.stringify({ type: 'req', id, method, params }));
        return new Promise<T>((resolve, reject) =>
          pending.set(id, { resolve: (value) => resolve(value as T), reject }),
        );
      },
    };
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'res') {
        const entry = pending.get(frame.id);
        pending.delete(frame.id);
        if (frame.ok === false || frame.error)
          entry?.reject(new Error(frame.error?.message ?? 'request failed'));
        else entry?.resolve(frame.payload ?? frame.result);
      } else if (frame.type === 'event' && frame.event === 'terminal.data') {
        self.data.push(frame.payload.data);
        self.bytes += Buffer.byteLength(frame.payload.data);
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await self.call('auth.connect', {
      clientKind: 'ui',
      clientName: 'terminal-pressure-proof',
      token: grant.accessToken,
    });
    viewers.push(self);
    return self;
  }
  tmux(
    'new-session',
    '-d',
    '-s',
    slotId,
    '-x',
    '200',
    '-y',
    '50',
    '-c',
    path.join(home, 'checkout'),
  );
  const size = { slotId, interactive: true, cols: 200, rows: 50 };
  const subscribe = (v: Viewer) => v.call('terminal.subscribe', size);
  const resize = (v: Viewer) => v.call('terminal.resize', size);

  const healthy = await viewer();
  await subscribe(healthy);
  // Like Command Center, the first viewer sizes the PTY; a later same-size resize changes nothing.
  await resize(healthy);
  const slow = await viewer();
  await subscribe(slow);
  // The slow viewer stops reading: its unsent frames pile up in the gateway's socket buffer.
  slow.ws.pause();
  const slowBytesAtPause = slow.bytes;

  tmux('send-keys', '-t', slotId, '-l', `yes ${'0123456789abcdefghijklmnopqrstuvwxyz'.repeat(4)}`);
  tmux('send-keys', '-t', slotId, 'Enter');
  // Several times the limit plus kernel socket buffers.
  await until(
    () => healthy.bytes > 8 * TERMINAL_BUFFER_LIMIT,
    () => `the pane to flood (healthy ${healthy.bytes} B, slow ${slow.bytes} B)`,
    60_000,
  );
  const queuedForSlowViewer = queuedBytes();
  tmux('send-keys', '-t', slotId, 'C-c');
  tmux('send-keys', '-t', slotId, '-l', 'clear; echo PRESSURE-DONE');
  tmux('send-keys', '-t', slotId, 'Enter');
  await until(() => healthy.data.join('').includes('PRESSURE-DONE'), 'the marker');
  // The pane is idle now, so only a repaint can bring the slow viewer up to date.
  slow.ws.resume();
  const afterMark = () => {
    const mark = slow.data.indexOf(TERMINAL_RESYNC_MARK);
    return mark < 0 ? undefined : slow.data.slice(mark + 1).join('');
  };
  await until(() => afterMark()?.includes('PRESSURE-DONE') ?? false, 'the repaint', 10_000);
  // Both viewers get each PTY chunk in the same pass, but the healthy one subscribed first: up to
  // the mark, the slow viewer's chunks must be one unbroken run of the healthy viewer's chunks.
  const beforeMark = slow.data.slice(0, slow.data.indexOf(TERMINAL_RESYNC_MARK));
  const contiguous =
    beforeMark.length > 0 &&
    healthy.data.some(
      (chunk, start) =>
        chunk === beforeMark[0] && beforeMark.every((next, k) => healthy.data[start + k] === next),
    );
  tmux('send-keys', '-t', slotId, '-l', 'echo AFTER-RESUME');
  tmux('send-keys', '-t', slotId, 'Enter');
  await until(
    () => afterMark()?.includes('AFTER-RESUME') ?? false,
    'live output after the repaint',
  );
  Object.assign(evidence, {
    queuedForSlowViewer,
    slowBytesAtPause,
    slowBytes: slow.bytes,
    healthyBytes: healthy.bytes,
    healthyChunks: healthy.data.length,
    resyncs: slow.data.filter((chunk) => chunk === TERMINAL_RESYNC_MARK).length,
  });
  assert.ok(contiguous, 'up to the mark the slow viewer got an unbroken run of the stream');
  // The socket also counts frame envelopes and other events, so allow it twice the limit.
  assert.ok(queuedForSlowViewer < 2 * TERMINAL_BUFFER_LIMIT, `${queuedForSlowViewer} B queued`);
  assert.ok(slow.bytes < healthy.bytes / 2, 'the slow viewer skipped most of the flood');
  assert.equal(
    healthy.data.includes(TERMINAL_RESYNC_MARK),
    false,
    'the healthy viewer skipped none',
  );
  for (const v of [healthy, slow]) assert.equal(v.ws.readyState, WebSocket.OPEN);

  // Re-attach and redraw: the healthy viewer keeps the PTY alive, so a new connection
  // joins it. Like Command Center, it ignores terminal output until its first resize is
  // answered, and that resize comes a slow round trip after subscribing. The pane is idle, so only
  // a redraw that tmux makes after that resize can deliver the marker.
  const again = await viewer();
  await subscribe(again);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await resize(again);
  const ready = again.data.length;
  await until(
    () => again.data.slice(ready).join('').includes('PRESSURE-DONE'),
    'the joining viewer to be redrawn once it is ready',
    10_000,
  );
  evidence.reattachedScreenHasMarker = true;
  evidence.result = 'pass';
} finally {
  await writeFile(
    path.join(output, 'terminal-backpressure.json'),
    JSON.stringify(evidence, null, 2),
  );
  for (const v of viewers) v.ws.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    tmux('kill-server');
  } catch (error) {
    // The private server may already be gone when the proof failed before attaching.
    if (!String((error as Error).message).includes('no server running')) throw error;
  }
  await rm(home, { recursive: true, force: true });
  await rm(tmuxDir, { recursive: true, force: true });
}
console.log(JSON.stringify(evidence));
process.exit(0);
