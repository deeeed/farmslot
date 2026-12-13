import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { WebSocket } from 'ws';

import type { WorkerSessionHistorySnapshot } from '@farmslot/protocol';

import { getNode, registerNode, unregisterByWs } from '../fleet/machine-registry.js';
import { handleNodeResponse } from '../fleet/node-rpc.js';

import { LegacySessionAppends } from './legacy-session-appends.js';

test(
  'two readers share one append source and receive only complete utf8 records without reloading history',
  { timeout: 10_000 },
  async (t) => {
    // File observations do not retain the process; the test owns its wait lifetime.
    const keepAlive = setInterval(() => {}, 1_000);
    t.after(() => clearInterval(keepAlive));
    const root = await mkdtemp(join(tmpdir(), 'legacy-appends-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = join(root, 'session.jsonl');
    await writeFile(path, '');
    const file = await stat(path);
    const initial: WorkerSessionHistorySnapshot = {
      slotId: 'fixture',
      runId: 'run',
      runner: 'codex',
      source: 'transcript',
      runnerSessionId: 'conversation',
      runnerSessionPath: path,
      messages: [],
      generatedAt: 'now',
      cursor: { fileIdentity: `${file.dev}:${file.ino}`, path, offset: 0, messageCount: 0 },
    };
    const source = new LegacySessionAppends();
    let loads = 0;
    const load = async () => {
      loads++;
      return initial;
    };
    let first!: (value: WorkerSessionHistorySnapshot) => void;
    let second!: (value: WorkerSessionHistorySnapshot) => void;
    let refuse!: (error: Error) => void;
    const failed = new Promise<never>((_resolve, reject) => {
      refuse = reject;
    });
    const a = new Promise<WorkerSessionHistorySnapshot>((resolve) => {
      first = resolve;
    });
    const b = new Promise<WorkerSessionHistorySnapshot>((resolve) => {
      second = resolve;
    });
    const left = await source.observe('source', path, undefined, load, {
      changed: first,
      failed: refuse,
    });
    const right = await source.observe('source', path, undefined, load, {
      changed: second,
      failed: refuse,
    });
    t.after(() => {
      left.stop();
      right.stop();
    });
    const template = {
      id: 'message',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'PLACEHOLDER' }],
      },
    };
    const prefix = JSON.stringify(template).indexOf('PLACEHOLDER');
    const text = 'x'.repeat(128 * 1024 - 2 - prefix) + '😀done';
    template.payload.content[0].text = text;
    const record = JSON.stringify(template) + '\n';
    await appendFile(path, record);
    const snapshots = await Promise.race([Promise.all([a, b]), failed]);
    for (const snapshot of snapshots) {
      assert.equal(snapshot.messages.length, 1);
      assert.equal(snapshot.messages[0].text, text);
      assert.equal(snapshot.cursor?.offset, Buffer.byteLength(record));
    }
    assert.equal(loads, 1, 'Appending must not repeat initial history reads');
    left.stop();
    right.stop();
  },
);

// The node's one connection carries every chat and command on that machine.
test('a node that does not answer the watch stop in time keeps its connection', async (t) => {
  // ws exposes its accepted-server constructor at runtime but omits it from ClientOptions.
  const ws: WebSocket = Reflect.construct(WebSocket, [null, undefined, {}]);
  Object.defineProperty(ws, 'readyState', { value: WebSocket.OPEN });
  const closed: number[] = [];
  t.mock.method(ws, 'close', (code: number) => closed.push(code));
  const path = '/fixture/session.jsonl';
  const requests: { id: string; method: string; params: { requestId?: string } }[] = [];
  t.mock.method(ws, 'send', (raw: string) => {
    const request = JSON.parse(raw) as (typeof requests)[number];
    requests.push(request);
    const reply =
      request.method === 'fs.watch'
        ? { notificationsOnly: 1 }
        : request.method === 'fs.readChunk'
          ? { content: '', bytesRead: 0, size: 0, eof: true, offset: 0, encoding: 'base64' }
          : undefined;
    if (reply)
      queueMicrotask(() =>
        handleNodeResponse(
          request.id,
          true,
          { ...reply, fileIdentity: '1:1' },
          undefined,
          undefined,
          ws,
        ),
      );
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  registerNode(
    'history-node',
    1,
    ws,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    {
      fileAppends: 1,
    },
  );
  t.after(() => unregisterByWs(ws));
  const node = getNode('history-node');
  assert.ok(node);
  const reader = await new LegacySessionAppends().observe(
    'source',
    path,
    node,
    async () => ({
      slotId: 'fixture',
      runId: 'run',
      runner: 'codex',
      source: 'transcript',
      runnerSessionId: 'conversation',
      runnerSessionPath: path,
      messages: [],
      generatedAt: 'now',
      cursor: { fileIdentity: '1:1', path, offset: 0, messageCount: 0 },
    }),
    { changed: () => undefined, failed: (error) => assert.fail(error) },
  );
  reader.stop();
  const watch = requests.find((request) => request.method === 'fs.watch');
  const stop = requests.at(-1)!;
  assert.equal(stop.method, 'fs.watch.stop');
  assert.equal(stop.params.requestId, watch?.id, 'the stop names the watch it ends');
  t.mock.timers.tick(30_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(closed, []);
});
