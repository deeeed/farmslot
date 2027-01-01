import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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
const { renderPairingPanel, renderCompanionInstallBanner } = await import('./pairing-renderers.js');
const companionLinks = await import('./companion-links.js');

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

test('renderPairingPanel asks for an address up front only when none was detected', () => {
  const at = (rendered: string, text: string) => rendered.indexOf(text);
  const none = litText(renderPairingPanel(createHost({ pairingDetectedTargets: [] })));
  assert.ok(at(none, 'pairing-lan-gateway-url') < at(none, 'pairing-generate'));
  const target = { kind: 'lan' as const, profileName: 'LAN', gatewayUrl: 'ws://192.0.2.1:7777' };
  const found = litText(renderPairingPanel(createHost({ pairingDetectedTargets: [target] })));
  assert.ok(at(found, 'pairing-generate') < at(found, 'pairing-lan-gateway-url'));
});

function bannerAnchors(rendered: string): string[] {
  const start = rendered.indexOf('data-testid="pairing-companion-banner"');
  assert.notEqual(start, -1, 'companion install banner missing');
  return rendered.slice(start).match(/<a\b[\s\S]*?<\/a\s*>/g) ?? [];
}

function bannerHrefs(anchors: string[]): Array<string | undefined> {
  return anchors.map((anchor) => /href="([^"]*)"/.exec(anchor)?.[1]);
}

test('renderPairingPanel shows the Companion install banner with safe external links', () => {
  const anchors = bannerAnchors(litText(renderPairingPanel(createHost())));
  assert.deepEqual(
    bannerHrefs(anchors),
    companionLinks.companionInstallLinks().map((link) => link.href),
  );
  for (const anchor of anchors) {
    assert.match(anchor, /target="_blank"/);
    assert.match(anchor, /rel="noopener noreferrer"/);
  }
});

test('renderCompanionInstallBanner offers request access while TestFlight is invite-only', () => {
  const anchors = bannerAnchors(litText(renderCompanionInstallBanner('')));
  assert.deepEqual(bannerHrefs(anchors), [
    'https://github.com/deeeed/farmslot/releases',
    'https://play.google.com/apps/testing/net.siteed.farmslot',
    companionLinks.COMPANION_ACCESS_REQUEST_URL,
    'https://siteed.net',
    'https://farmslot.io/docs/products/mobile-companion#install',
  ]);
  assert.match(anchors.join(''), /Request TestFlight access/);
  assert.doesNotMatch(anchors.join(''), /iOS TestFlight/);
  const request = new URL(companionLinks.COMPANION_ACCESS_REQUEST_URL);
  assert.equal(request.origin + request.pathname, 'https://github.com/deeeed/farmslot/issues/new');
  assert.match(
    request.searchParams.get('body') ?? '',
    /iOS \/ Android \/ both[\s\S]*LAN \/ Tailscale/,
  );
});

test('renderCompanionInstallBanner swaps request access for a TestFlight public link', () => {
  const publicUrl = 'https://testflight.apple.com/join/EXAMPLE1';
  const rendered = bannerAnchors(litText(renderCompanionInstallBanner(publicUrl))).join('');
  assert.match(rendered, new RegExp(`href="${publicUrl}"[^>]*>\\s*iOS TestFlight\\s*<`));
  assert.doesNotMatch(rendered, /Request TestFlight access|Contact Arthur/);
  assert.match(rendered, /Android APK/);
  assert.match(rendered, /Install guide/);
});

test('Companion links match the docs site constants and install guide', () => {
  const docsRoot = new URL('../../../../../docs/', import.meta.url);
  const docsLinks: Record<string, unknown> = createRequire(import.meta.url)(
    new URL('src/data/companion-links.js', docsRoot).pathname,
  );
  const ccLinks = Object.fromEntries(
    Object.entries(companionLinks).filter(([key]) => key.startsWith('COMPANION_')),
  );
  assert.deepEqual(
    ccLinks,
    { ...docsLinks },
    'Companion links drifted between Command Center and docs',
  );
  const guide = readFileSync(new URL('docs/products/mobile-companion.md', docsRoot), 'utf8');
  assert.match(guide, /\{#install\}/);
  // The iOS paragraph reads the TestFlight public link from the shared constants, not literal text.
  assert.match(
    guide,
    /import \{ COMPANION_TESTFLIGHT_PUBLIC_URL \} from '@site\/src\/data\/companion-links'/,
  );
  assert.match(guide, /\{COMPANION_TESTFLIGHT_PUBLIC_URL \?/);
  for (const url of [
    companionLinks.COMPANION_GITHUB_RELEASES_URL,
    companionLinks.COMPANION_PLAY_TESTING_URL,
    companionLinks.COMPANION_ACCESS_REQUEST_URL,
    companionLinks.COMPANION_MAINTAINER_SITE_URL,
  ]) {
    assert.ok(guide.includes(url), `mobile-companion.md is missing ${url}`);
  }
});
