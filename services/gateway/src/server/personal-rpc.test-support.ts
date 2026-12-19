process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import WebSocket from 'ws';

import {
  type GatewayAuthConnectResult,
  isRecord,
  Methods,
  type RoleBinding,
} from '@farmslot/protocol';

// Each test file imports mock-pty.test-support itself, before this one: the test runner turns on
// module mocks by looking for that name in the test file.
const { createGatewayAuthRuntime, initializeGatewayIdentity } = await import('../security/auth.js');
const { createWebSocketServer } = await import('../server.js');

export const ADMIN: RoleBinding[] = [{ role: 'admin', scope: { kind: 'global' } }];

/** A real gateway on its own farm home. */
export async function startGateway(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'personal-rpc-'));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = home;
  const runtime = createGatewayAuthRuntime({ FARMSLOT_HOME: home, GATEWAY_HOST: '127.0.0.1' });
  initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
  const server = createServer();
  const wss = createWebSocketServer(server, runtime);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  return {
    runtime,
    home,
    url: `ws://127.0.0.1:${address.port}`,
  };
}

export type Gateway = Awaited<ReturnType<typeof startGateway>>;

/** A signed-in socket and every personal event (`operator.*.updated`) it received. */
export async function signIn(gateway: Gateway, token?: string, clientKind = 'ui') {
  const ws = new WebSocket(gateway.url);
  ws.setMaxListeners(0);
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  const updates: { event: string; payload: unknown }[] = [];
  const pending = new Map<string, (frame: Record<string, unknown>) => void>();
  ws.on('message', (data) => {
    const frame: unknown = JSON.parse(data.toString());
    assert.ok(isRecord(frame));
    if (typeof frame.event === 'string' && /^operator\..+\.updated$/.test(frame.event))
      updates.push({ event: frame.event, payload: frame.payload });
    if (typeof frame.id === 'string') pending.get(frame.id)?.(frame);
  });
  let sequence = 0;
  const call = (method: string, params: unknown) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = String(++sequence);
      pending.set(id, resolve);
      ws.once('close', () => reject(new Error(`${method}: the gateway closed the connection`)));
      ws.send(JSON.stringify({ type: 'req', id, method, params }));
    });
  const auth = await call(Methods.AUTH_CONNECT, { clientKind, ...(token ? { token } : {}) });
  assert.equal(auth.ok, true, JSON.stringify(auth.error));
  const connected = auth.payload as GatewayAuthConnectResult;
  const ok = async (method: string, params: unknown) => {
    const frame = await call(method, params);
    assert.equal(frame.ok, true, JSON.stringify(frame.error));
    return frame.payload;
  };
  return {
    call,
    connected,
    ok,
    /** Payloads of one event, in arrival order. */
    heard: (event: string) => updates.flatMap((u) => (u.event === event ? [u.payload] : [])),
  };
}

export function service(gateway: Gateway, name: string, roles: RoleBinding[] = []) {
  const { writer } = gateway.runtime;
  const principal = writer.createPrincipal({ type: 'service', displayName: name }, roles);
  const { record, secret } = writer.issueCredential(principal.id, name);
  return { id: principal.id, credentialId: record.id, secret };
}

/** Retires `first` and issues its id again, as the next generation. */
export function reissue(gateway: Gateway, first: { id: string; credentialId: string }) {
  const { writer } = gateway.runtime;
  writer.revokeCredential(first.credentialId);
  writer.retirePrincipals([first.id]);
  writer.createPrincipal({ type: 'service', displayName: 'reissued' }, [], first.id, {
    reuseRetiredId: true,
  });
  return writer.issueCredential(first.id, 'reissued').secret;
}
