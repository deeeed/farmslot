import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { Methods, type PrincipalListResult } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import type { AppShellHost } from './types.js';

let mockedPrincipals: PrincipalListResult['principals'] = [];

mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      gatewayUrl: 'ws://127.0.0.1:7801/ws',
      authCredentialKind: 'password',
      connectionState: 'connected',
      resourceConnectionId: 1,
      request: async (method: string) => {
        if (method === Methods.PRINCIPAL_LIST) return { principals: mockedPrincipals };
        if (method === Methods.CREDENTIAL_LIST) return { credentials: [] };
        return {};
      },
    },
  },
});

const { refreshPairingPrincipals } = await import('./pairing-controller.js');
const { renderPairingPanel } = await import('./pairing-renderers.js');

function principal(
  id: string,
  displayName: string,
  type: 'person' | 'service' | 'node' = 'person',
  roles: Array<'admin' | 'operator'> = ['admin'],
): PrincipalListResult['principals'][number] {
  return {
    id,
    subject:
      type === 'node' ? { type: 'node', displayName, machine: displayName } : { type, displayName },
    roles: roles.map((role) => ({ role, scope: { kind: 'global' } })),
  };
}

function createHost(overrides: Partial<AppShellHost> = {}): AppShellHost {
  return {
    connection: 'connected',
    hydrated: true,
    pairingOpen: true,
    pairingBusy: false,
    pairingProfileName: 'Farmslot Remote',
    pairingAuthorityKind: '',
    pairingExistingPrincipalId: '',
    pairingExistingPrincipals: [],
    pairingManagedPrincipals: [],
    pairingCredentials: [],
    pairingAccessBusyCredentialId: '',
    pairingPrincipalStatus: '',
    pairingNewServiceName: '',
    pairingNewServiceRole: '',
    pairingLanGatewayUrl: '',
    pairingRemoteGatewayUrl: '',
    pairingDetectedTargets: [],
    pairingSelectedTargetUrls: [],
    pairingIncludeLanGateway: false,
    pairingIncludeRemoteGateway: false,
    pairingSelectionTouched: false,
    pairingLanUrlTouched: false,
    pairingCandidateStatus: '',
    pairingQrDataUrl: '',
    pairingPayload: null,
    pairingLinkScheme: 'farmslot',
    pairingLinkStatus: '',
    pairingExpiresAt: '',
    pairingProfileCount: 0,
    pairingError: '',
    pairingListenWarning: '',
    pairingListenLoading: false,
    ...overrides,
  } as unknown as AppShellHost;
}

test('refreshPairingPrincipals auto-selects the sole non-node principal with roles', async () => {
  mockedPrincipals = [
    principal('owner-1', 'Owner', 'person', ['admin']),
    principal('node-1', 'mac-1', 'node', []),
    principal('roleless-1', 'Guest', 'person', []),
  ];
  const host = createHost();
  await refreshPairingPrincipals(host);
  assert.equal(host.pairingExistingPrincipals.length, 1);
  assert.equal(host.pairingAuthorityKind, 'existing-principal');
  assert.equal(host.pairingExistingPrincipalId, 'owner-1');
});

test('refreshPairingPrincipals preserves explicit new-service-principal selection', async () => {
  mockedPrincipals = [principal('owner-1', 'Owner', 'person', ['admin'])];
  const host = createHost({
    pairingAuthorityKind: 'new-service-principal',
    pairingNewServiceName: 'Phone',
    pairingNewServiceRole: 'operator',
  });
  await refreshPairingPrincipals(host);
  assert.equal(host.pairingAuthorityKind, 'new-service-principal');
  assert.equal(host.pairingExistingPrincipalId, '');
});

test('refreshPairingPrincipals does not auto-select when zero or multiple eligible principals exist', async () => {
  mockedPrincipals = [];
  const emptyHost = createHost();
  await refreshPairingPrincipals(emptyHost);
  assert.equal(emptyHost.pairingAuthorityKind, '');
  assert.equal(emptyHost.pairingExistingPrincipalId, '');

  mockedPrincipals = [
    principal('owner-1', 'Owner', 'person', ['admin']),
    principal('op-2', 'Operator', 'person', ['operator']),
  ];
  const multiHost = createHost();
  await refreshPairingPrincipals(multiHost);
  assert.equal(multiHost.pairingAuthorityKind, '');
  assert.equal(multiHost.pairingExistingPrincipalId, '');
});

test('renderPairingPanel tucks pairing authority inside collapsed details for single-owner default', () => {
  const only = principal('owner-1', 'Owner', 'person', ['admin']);
  const host = createHost({
    pairingExistingPrincipals: [only],
    pairingAuthorityKind: 'existing-principal',
    pairingExistingPrincipalId: 'owner-1',
  });
  const rendered = litText(renderPairingPanel(host));
  assert.match(rendered, /<details class="pairing-authority-advanced"/);
  assert.match(rendered, /Advanced: pairing authority/);
  assert.match(rendered, /pairing-authority-existing-principal/);
  assert.match(rendered, /pairing-authority-new-service/);
});

test('renderPairingPanel renders pairing authority expanded for multi-principal or new-service mode', () => {
  const only = principal('owner-1', 'Owner', 'person', ['admin']);
  const newServiceRendered = litText(
    renderPairingPanel(
      createHost({
        pairingExistingPrincipals: [only],
        pairingAuthorityKind: 'new-service-principal',
      }),
    ),
  );
  assert.doesNotMatch(newServiceRendered, /<details class="pairing-authority-advanced"/);
  assert.doesNotMatch(newServiceRendered, /Advanced: pairing authority/);
  assert.match(newServiceRendered, /Pairing authority/);
  assert.match(newServiceRendered, /pairing-new-service-name/);

  const multiRendered = litText(
    renderPairingPanel(
      createHost({
        pairingExistingPrincipals: [only, principal('op-2', 'Operator', 'person', ['operator'])],
        pairingAuthorityKind: 'existing-principal',
        pairingExistingPrincipalId: 'owner-1',
      }),
    ),
  );
  assert.doesNotMatch(multiRendered, /<details class="pairing-authority-advanced"/);
  assert.doesNotMatch(multiRendered, /Advanced: pairing authority/);
  assert.match(multiRendered, /Pairing authority/);
  assert.match(multiRendered, /pairing-existing-principal-id/);
});
