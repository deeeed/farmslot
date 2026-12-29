import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type CredentialIssueResult,
  Methods,
  type PairingCreateResult,
  type PairingExchangeResult,
  type PersonSessionGrant,
} from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { eventSendOptions, resultSendOptions } from './wire-secrets.js';

const { ADMIN, startGateway } = await import('./personal-rpc.test-support.js');
const { openMeteredSocket } = await import('./wire-meter.test-support.js');

/** The reply to one call, and the frame that carried it. */
async function replyFrame<T>(
  socket: Awaited<ReturnType<typeof openMeteredSocket>>,
  method: string,
  params: unknown,
) {
  socket.take();
  const payload = await socket.ok<T>(method, params);
  const plain = socket.frames.find(
    ({ compressed, payload: bytes }) => !compressed && bytes.includes('"type":"res"'),
  );
  return { payload, plain };
}

test('every result that carries a credential leaves a remote socket outside its deflate window', async (t) => {
  const gateway = await startGateway(t);
  const { writer } = gateway.runtime;
  const person = writer.createPrincipal({ type: 'person', displayName: 'Operator' }, ADMIN);
  const { secret } = writer.issueCredential(person.id, 'Laptop');
  const phone = await openMeteredSocket(gateway.url);
  t.after(() => phone.ws.terminate());
  assert.match(phone.negotiated, /permessage-deflate/);
  const carriesOnlyInPlain = (plain: { payload: Buffer } | undefined, secrets: string[]) => {
    assert.ok(plain, 'the reply was compressed');
    for (const value of secrets) assert.ok(value && plain.payload.includes(value));
  };

  const device = { deviceName: 'Phone', deviceKind: 'companion' };
  const exchanged = await replyFrame<PersonSessionGrant>(phone, Methods.AUTH_SESSION_EXCHANGE, {
    ...device,
    credential: secret,
  });
  const grant = exchanged.payload;
  carriesOnlyInPlain(exchanged.plain, [grant.accessToken, grant.refreshToken]);
  const refreshed = await replyFrame<PersonSessionGrant>(phone, Methods.AUTH_SESSION_REFRESH, {
    refreshToken: grant.refreshToken,
  });
  const { accessToken, refreshToken } = refreshed.payload;
  carriesOnlyInPlain(refreshed.plain, [accessToken, refreshToken]);

  const connected = await replyFrame(phone, Methods.AUTH_CONNECT, {
    clientKind: 'companion',
    token: accessToken,
  });
  assert.equal(connected.plain, undefined, 'a result without a credential stays compressed');

  // A pairing code is exchanged for a credential only by a service; people sign in with it.
  const service = writer.createPrincipal({ type: 'service', displayName: 'Bot' }, []);
  const pairing = await replyFrame<PairingCreateResult>(phone, Methods.PAIRING_CREATE, {
    gatewayUrl: 'wss://gateway.example.com/ws',
    profileName: 'Phone',
    ttlSeconds: 600,
    authority: { kind: 'existing-principal', principalId: service.id },
  });
  carriesOnlyInPlain(pairing.plain, [pairing.payload.code]);

  const issued = await replyFrame<CredentialIssueResult>(phone, Methods.CREDENTIAL_ISSUE, {
    principalId: service.id,
    displayName: 'Bot key',
  });
  carriesOnlyInPlain(issued.plain, [issued.payload.secret]);

  const redeemed = await replyFrame<PairingExchangeResult>(phone, Methods.PAIRING_EXCHANGE, {
    code: pairing.payload.code,
  });
  carriesOnlyInPlain(redeemed.plain, [redeemed.payload.profile.secret]);

  const listed = await replyFrame(phone, Methods.CREDENTIAL_LIST, {});
  assert.equal(listed.plain, undefined);
});

test('enrollment and provider sign-in frames are exempt too; ordinary ones are not', () => {
  for (const method of [
    'node.enrollment.create',
    'node.enrollment.redeem',
    'pairing.createSelf',
    'auth.github.start',
    'auth.github.link.start',
  ])
    assert.deepEqual(resultSendOptions(method), { compress: false }, method);
  assert.deepEqual(eventSendOptions('llm.auth.login.progress'), { compress: false });
  assert.deepEqual(resultSendOptions('native.session.subscribe'), {});
  assert.deepEqual(eventSendOptions('native.session.delta'), {});
});
