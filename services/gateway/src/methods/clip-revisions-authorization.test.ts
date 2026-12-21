import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { type DropCompareResult, Methods } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { createGatewayAuthRuntime, initializeGatewayIdentity } from '../security/auth.js';
import type { ClientState } from '../server/client-state.js';
import { gatewayAdminRoutes } from '../server/routes/gateway-admin.js';
import type { DomainRouteContext } from '../server/routes/types.js';

import { dropPush, setClipsDirForTests } from './clip.js';

// The route itself is called, past the router's own per-method check: it must still refuse a
// principal that may not call drop.list, with the real authorizer and credentials.
test('the drop.compare route refuses a principal without drop.list', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'farmslot-drop-compare-auth-'));
  setClipsDirForTests(path.join(home, 'clips'));
  t.after(() => {
    setClipsDirForTests(undefined);
    rmSync(home, { recursive: true, force: true });
  });
  const authRuntime = createGatewayAuthRuntime({ FARMSLOT_HOME: home, GATEWAY_HOST: '127.0.0.1' });
  initializeGatewayIdentity(authRuntime, { host: '127.0.0.1' });
  const principalWith = (role: 'admin' | 'operator') =>
    authRuntime.writer.createPrincipal({ type: 'service', displayName: role }, [
      { role, scope: { kind: 'global' } },
    ]);
  const [admin, operator] = [principalWith('admin'), principalWith('operator')];
  const push = (content: string) =>
    dropPush(admin, {
      slug: 'board',
      artifact: {
        contentBase64: Buffer.from(content).toString('base64'),
        contentType: 'text/html',
      },
    }).drop;
  push('A');
  const drop = push('B');
  const params = {
    id: drop.id,
    baseSha256: drop.previous!.sha256,
    headSha256: drop.artifact!.sha256,
  };
  const compareAs = async (principal: typeof admin) => {
    const { record } = authRuntime.writer.issueCredential(principal.id, 'test');
    const state = {
      authenticated: true,
      authentication: { kind: 'credential', credentialId: record.id },
    } as ClientState;
    const ctx = { authRuntime, state } as DomainRouteContext;
    return (await gatewayAdminRoutes[Methods.DROP_COMPARE]!(params, ctx)) as DropCompareResult;
  };
  await assert.rejects(
    compareAs(operator),
    (error) => error instanceof GatewayMethodError && error.code === 'AUTH_FORBIDDEN',
  );
  assert.equal((await compareAs(admin)).status, 'compared');
});
