process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import WebSocket from 'ws';

import {
  NativeSourceChanged,
  NativeSourceUnavailable,
} from '@farmslot/agent-runtime/native/observation';
import {
  type GatewayAuthConnectResult,
  Methods,
  type RequestFrame,
  type ResponseFrame,
} from '@farmslot/protocol';

await import('../runtime/mock-pty.test-support.js');
const { getAllNodes, getNode, registerNode, unregisterByWs } =
  await import('../fleet/machine-registry.js');
const { sendNodeRequest, handleNodeResponse } = await import('../fleet/node-rpc.js');
const { nativeObservations } = await import('../resources/native-observations.js');
const { createGatewayAuthRuntime, initializeGatewayIdentity } = await import('../security/auth.js');
const { createWebSocketServer } = await import('../server.js');

test(
  'connect advertises conditional file writes and stores the node flag',
  { timeout: 4000 },
  async () => {
    const harness = await startServer();
    try {
      const ui = await connect(harness.url);
      const auth = await request(ui, Methods.AUTH_CONNECT, { clientKind: 'ui' });
      assert.equal(
        (auth.payload as GatewayAuthConnectResult).capabilities.conditionalFileWrites,
        true,
      );
      ui.close();

      for (const conditionalWrites of [true, undefined]) {
        const machine = `conditional-flag-${conditionalWrites}`;
        const node = await connect(harness.url);
        await request(node, Methods.AUTH_CONNECT, { clientKind: 'node' });
        const registered = await request(node, 'node.connect', {
          machine,
          pid: 1,
          ...(conditionalWrites ? { conditionalWrites, resolvesSimulatorViewer: true } : {}),
        });
        assert.equal(registered.ok, true);
        assert.equal(getNode(machine)?.conditionalWrites, conditionalWrites);
        assert.equal(getNode(machine)?.resolvesSimulatorViewer, conditionalWrites);
        assert.equal(
          getAllNodes().find((entry) => entry.machine === machine)?.conditionalWrites,
          conditionalWrites,
        );
        node.close();
      }
    } finally {
      await harness.close();
    }
  },
);

test(
  'node registration retains only task runtime version 1 and clears it on downgrade',
  { timeout: 4000 },
  async () => {
    const harness = await startServer();
    try {
      const machine = 'task-runtime-capability-fixture';
      const node = await connect(harness.url);
      await request(node, Methods.AUTH_CONNECT, { clientKind: 'node' });
      for (const taskRuntime of [1, undefined, 2, true, '1']) {
        const registered = await request(node, 'node.connect', {
          machine,
          pid: 1,
          ...(taskRuntime === undefined ? {} : { taskRuntime }),
        });
        assert.equal(registered.ok, true);
        const expected = taskRuntime === 1 ? 1 : undefined;
        assert.equal(getNode(machine)?.taskRuntime, expected);
        assert.equal(
          getAllNodes().find((entry) => entry.machine === machine)?.taskRuntime,
          expected,
        );
      }
      node.close();
    } finally {
      await harness.close();
    }
  },
);

test(
  'native source refresh and unavailable codes survive both RPC error boundaries',
  { timeout: 4000 },
  async (t) => {
    const harness = await startServer();
    const previousHome = process.env.FARMSLOT_HOME;
    const previousOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    process.env.FARMSLOT_HOME = harness.home;
    const owner = harness.runtime.writer.createPrincipal(
      { type: 'service', displayName: 'Native wire fixture' },
      [{ role: 'admin', scope: { kind: 'global' } }],
    );
    const credential = harness.runtime.writer.issueCredential(owner.id, 'wire fixture');
    process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = owner.id;
    let boundary = 'gateway';
    let failure: NativeSourceChanged | NativeSourceUnavailable = new NativeSourceChanged();
    const nativeSocket = {
      readyState: WebSocket.OPEN,
      send(raw: string) {
        const frame: RequestFrame = JSON.parse(raw);
        handleNodeResponse(frame.id, false, undefined, failure.message, failure.code, nativeSocket);
      },
    } as WebSocket;
    registerNode(
      'native-wire-fixture',
      1,
      nativeSocket,
      undefined,
      undefined,
      { ownerPrincipalId: owner.id },
      { principalId: 'wire-node', valid: () => true },
    );
    const readNative: typeof nativeObservations.read = async (
      _connection,
      _interests,
      read,
      sample,
    ) => {
      if (boundary === 'gateway') throw failure;
      return { payload: await read(), resourceState: sample() };
    };
    t.mock.method(nativeObservations, 'read', readNative);
    try {
      const ui = await connect(harness.url);
      const auth = await request(ui, Methods.AUTH_CONNECT, {
        clientKind: 'ui',
        token: credential.secret,
      });
      assert.equal(auth.ok, true);
      for (boundary of ['gateway', 'remote']) {
        for (failure of [new NativeSourceChanged(), new NativeSourceUnavailable('wire-fixture')]) {
          const reply = await request(
            ui,
            Methods.NATIVE_SESSION_LIST,
            { executionNodeId: 'native-wire-fixture' },
            true,
          );
          assert.equal(reply.ok, false);
          assert.equal(reply.error?.code, failure.code, boundary);
        }
      }
      ui.close();
    } finally {
      unregisterByWs(nativeSocket);
      try {
        await harness.close();
      } finally {
        if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
        else process.env.FARMSLOT_HOME = previousHome;
        if (previousOwner === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
        else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = previousOwner;
      }
    }
  },
);

// F319: Command Center's template preview is a marked read, so the gateway runs the client
// cache's selector check before the handler. A `<flow>/<name>` template id must get through.
test(
  'a marked template preview admits a <flow>/<name> id and still refuses a path',
  { timeout: 4000 },
  async () => {
    const harness = await startServer();
    const previousHome = process.env.FARMSLOT_HOME;
    try {
      process.env.FARMSLOT_HOME = harness.home;
      const operator = harness.runtime.writer.createPrincipal(
        { type: 'service', displayName: 'Template preview fixture' },
        [{ role: 'admin', scope: { kind: 'global' } }],
      );
      const credential = harness.runtime.writer.issueCredential(operator.id, 'preview fixture');
      const ui = await connect(harness.url);
      const auth = await request(ui, Methods.AUTH_CONNECT, {
        clientKind: 'ui',
        token: credential.secret,
      });
      assert.equal(auth.ok, true);
      const preview = (executionTemplateId: string) =>
        request(
          ui,
          Methods.CONFIG_TEMPLATE_PREVIEW,
          {
            project: 'f319-missing-project',
            flowType: 'pr-complete',
            executionTemplateId,
            executionTemplateSourceId: 'project:f319-missing-project',
            executionTemplateSha256: 'a'.repeat(64),
          },
          true,
        );
      // Admitted, the read reaches the handler, which fails on the fixture's missing project.
      const admitted = await preview('pr-complete/default');
      assert.equal(admitted.ok, false);
      assert.match(admitted.error?.message ?? '', /Project config not found/);
      const refused = await preview('pr-complete/../private');
      assert.equal(refused.ok, false);
      assert.match(
        refused.error?.message ?? '',
        /Invalid configuration selector: executionTemplateId/,
      );
      ui.close();
    } finally {
      try {
        await harness.close();
      } finally {
        if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
        else process.env.FARMSLOT_HOME = previousHome;
      }
    }
  },
);

test(
  'a node refusal keeps its error details on the way to the gateway',
  { timeout: 4000 },
  async () => {
    const harness = await startServer();
    const machine = 'conditional-details-node';
    try {
      const node = await connect(harness.url);
      await request(node, Methods.AUTH_CONNECT, { clientKind: 'node' });
      await request(node, 'node.connect', { machine, pid: 1, conditionalWrites: true });
      const details = { reason: 'hash', currentHash: 'a'.repeat(64) };
      node.on('message', (data) => {
        const frame = JSON.parse(data.toString()) as RequestFrame;
        if (frame.type !== 'req' || frame.method !== 'fs.write') return;
        const reply: ResponseFrame = {
          type: 'res',
          id: frame.id,
          ok: false,
          error: { code: 'FS_CONFLICT', message: 'The file changed since it was read', details },
        };
        node.send(JSON.stringify(reply));
      });
      await assert.rejects(
        sendNodeRequest(getNode(machine)!, 'fs.write', {
          root: '/repo',
          relPath: 'a.txt',
          content: 'x',
          expectedHash: 'stale',
        }),
        { code: 'FS_CONFLICT', details },
      );
      node.close();
    } finally {
      await harness.close();
    }
  },
);

async function startServer() {
  const home = mkdtempSync(join(tmpdir(), 'farmslot-conditional-writes-'));
  const runtime = createGatewayAuthRuntime({ FARMSLOT_HOME: home, GATEWAY_HOST: '127.0.0.1' });
  initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
  const server = createServer();
  const wss = createWebSocketServer(server, runtime);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  return {
    home,
    runtime,
    url: `ws://127.0.0.1:${address.port}`,
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      rmSync(home, { recursive: true, force: true });
    },
  };
}

async function connect(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return ws;
}

let requestId = 0;
async function request(
  ws: WebSocket,
  method: string,
  params: unknown,
  observed = false,
): Promise<ResponseFrame> {
  const id = `conditional-test-${++requestId}`;
  const response = new Promise<ResponseFrame>((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      const frame = JSON.parse(data.toString()) as ResponseFrame;
      if (frame.type !== 'res' || frame.id !== id) return;
      ws.off('message', onMessage);
      resolve(frame);
    };
    ws.on('message', onMessage);
    ws.once('error', reject);
  });
  const frame: RequestFrame = {
    type: 'req',
    id,
    method,
    params,
    ...(observed ? { resourceRead: { version: 1 } as const } : {}),
  };
  ws.send(JSON.stringify(frame));
  return response;
}
