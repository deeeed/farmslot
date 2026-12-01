import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import { Command } from 'commander';

import {
  type PairingCandidate,
  type PairingCreateResult,
  parseTailscaleDnsNameFromStatus,
} from '@farmslot/protocol';

import { stripAnsi } from '../colors.js';
import { OutputContext } from '../output.js';

let mockedCandidates: PairingCandidate[] = [];
mock.module('../context.js', {
  namedExports: {
    resolveContext: () => ({
      client: {
        call: async (method: string) => {
          if (method === 'pairing.candidates') return { candidates: mockedCandidates };
          assert.equal(method, 'pairing.create');
          const primary = mockedCandidates[0]!;
          const result: PairingCreateResult = {
            url: primary.gatewayUrl,
            code: 'test-only-pairing-code',
            profileName: primary.profileName,
            expiresAt: '2030-01-01T00:00:00Z',
          };
          return result;
        },
      },
      output: new OutputContext(false),
      target: { url: 'ws://127.0.0.1:7801/ws' },
    }),
  },
});

const {
  commandCenterUrlForCandidates,
  commandCenterUrlFromGatewayUrl,
  pairingAuthority,
  registerPairCommand,
  selectQrPairingCandidates,
} = await import('./pair.js');

test('parseTailscaleDnsNameFromStatus extracts MagicDNS without trailing dot', () => {
  assert.equal(
    parseTailscaleDnsNameFromStatus(
      JSON.stringify({ Self: { DNSName: 'macbook.tailnet.ts.net.' } }),
    ),
    'macbook.tailnet.ts.net',
  );
});

test('parseTailscaleDnsNameFromStatus treats absent or malformed status as unavailable', () => {
  assert.equal(parseTailscaleDnsNameFromStatus(JSON.stringify({ Self: {} })), null);
  assert.equal(parseTailscaleDnsNameFromStatus('not json'), null);
});

test('pairing CLI has no implicit authority default', () => {
  assert.throws(() => pairingAuthority({}), /exactly one/u);
  assert.throws(
    () => pairingAuthority({ principal: 'owner', newService: 'phone' }),
    /exactly one/u,
  );
  assert.throws(() => pairingAuthority({ newService: 'phone' }), /requires at least one --role/u);
  assert.deepEqual(pairingAuthority({ principal: 'owner' }), {
    kind: 'existing-principal',
    principalId: 'owner',
  });
});

test('commandCenterUrlFromGatewayUrl converts wss:// gateway URLs and preserves prefixed WS path via #connect=', () => {
  assert.equal(
    commandCenterUrlFromGatewayUrl('wss://macpro.tail73dab7.ts.net:7843/ws'),
    'https://macpro.tail73dab7.ts.net:7843/',
  );
  assert.equal(
    commandCenterUrlFromGatewayUrl('wss://macpro.tail73dab7.ts.net/ws'),
    'https://macpro.tail73dab7.ts.net/',
  );

  const prefixed = commandCenterUrlFromGatewayUrl('wss://farm.example.com/farmslot/ws');
  assert.ok(prefixed);
  assert.ok(prefixed.startsWith('https://farm.example.com/farmslot/#connect='));
  const prefixedPayload = JSON.parse(
    Buffer.from(prefixed.split('#connect=')[1]!, 'base64url').toString('utf8'),
  );
  assert.deepEqual(prefixedPayload, {
    v: 1,
    gatewayUrl: 'wss://farm.example.com/farmslot/ws',
  });

  const nested = commandCenterUrlFromGatewayUrl('wss://farm.example.com:8443/prefix/sub/ws/');
  assert.ok(nested);
  assert.ok(nested.startsWith('https://farm.example.com:8443/prefix/sub/#connect='));
  const nestedPayload = JSON.parse(
    Buffer.from(nested.split('#connect=')[1]!, 'base64url').toString('utf8'),
  );
  assert.deepEqual(nestedPayload, {
    v: 1,
    gatewayUrl: 'wss://farm.example.com:8443/prefix/sub/ws',
  });

  assert.equal(commandCenterUrlFromGatewayUrl('ws://192.168.1.12:7801/ws'), null);
  assert.equal(commandCenterUrlFromGatewayUrl('not-a-url'), null);
});

async function runHumanPair(t: test.TestContext): Promise<string> {
  const prevIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  let stdout = '';
  const out = t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  const err = t.mock.method(process.stderr, 'write', () => true);
  const program = new Command().name('farmslot');
  registerPairCommand(program);
  try {
    await program.parseAsync(['node', 'farmslot', 'pair', '--principal', 'owner']);
  } finally {
    out.mock.restore();
    err.mock.restore();
    if (prevIsTTY) Object.defineProperty(process.stdout, 'isTTY', prevIsTTY);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
  return stripAnsi(stdout);
}

test('selectQrPairingCandidates keeps wss:// QR strictly TLS-only and caps at 16 profiles', () => {
  const mixed: PairingCandidate[] = [
    {
      gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
      profileName: 'macpro (Tailscale HTTPS)',
      kind: 'tailnet',
      viaProxy: true,
    },
    {
      gatewayUrl: 'ws://macpro.tail73dab7.ts.net:7801/ws',
      profileName: 'macpro (Tailscale)',
      kind: 'tailnet',
    },
    {
      gatewayUrl: 'ws://192.168.1.12:7801/ws',
      profileName: 'macpro (LAN)',
      kind: 'lan',
    },
  ];
  assert.deepEqual(
    selectQrPairingCandidates(mixed).map((c) => c.gatewayUrl),
    ['wss://macpro.tail73dab7.ts.net:7843/ws'],
  );

  const manySecure: PairingCandidate[] = Array.from({ length: 20 }, (_, i) => ({
    gatewayUrl: `wss://host-${i}.tail73dab7.ts.net/ws`,
    profileName: `host-${i} (Tailscale HTTPS)`,
    kind: 'tailnet',
  }));
  assert.equal(selectQrPairingCandidates(manySecure).length, 16);

  const manyPlain: PairingCandidate[] = Array.from({ length: 20 }, (_, i) => ({
    gatewayUrl: `ws://192.168.1.${i + 1}:7801/ws`,
    profileName: `host-${i} (LAN)`,
    kind: 'lan',
  }));
  assert.equal(selectQrPairingCandidates(manyPlain).length, 16);
});

test('commandCenterUrlForCandidates uses hosted CC with #connect= when only /ws-only Serve mounts exist', () => {
  const wsOnlyUrl = commandCenterUrlForCandidates([
    {
      gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
      servesUi: false,
    },
  ]);
  assert.ok(wsOnlyUrl);
  assert.ok(wsOnlyUrl.startsWith('https://farmslot.io/cc#connect='));
  const decoded = JSON.parse(
    Buffer.from(wsOnlyUrl.split('#connect=')[1]!, 'base64url').toString('utf8'),
  );
  assert.deepEqual(decoded, {
    v: 1,
    gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
  });

  const preferredUiUrl = commandCenterUrlForCandidates([
    { gatewayUrl: 'wss://ws-only.tail73dab7.ts.net:7843/ws', servesUi: false },
    { gatewayUrl: 'wss://full-ui.tail73dab7.ts.net:7844/ws' },
  ]);
  assert.equal(preferredUiUrl, 'https://full-ui.tail73dab7.ts.net:7844/');
});

test('pair CLI keeps QR strictly wss:// when secure candidates exist and displays Command Center https:// URL', async (t) => {
  mockedCandidates = [
    {
      gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
      profileName: 'macpro (Tailscale HTTPS)',
      kind: 'tailnet',
      viaProxy: true,
    },
    {
      gatewayUrl: 'ws://macpro.tail73dab7.ts.net:7801/ws',
      profileName: 'macpro (Tailscale)',
      kind: 'tailnet',
    },
    {
      gatewayUrl: 'ws://192.168.1.12:7801/ws',
      profileName: 'macpro (LAN)',
      kind: 'lan',
    },
  ];
  const plain = await runHumanPair(t);
  assert.ok(plain.includes('wss://macpro.tail73dab7.ts.net:7843/ws'));
  assert.equal(plain.includes('ws://macpro.tail73dab7.ts.net:7801/ws'), false);
  assert.equal(plain.includes('ws://192.168.1.12:7801/ws'), false);
  assert.ok(
    plain.includes('Command Center  https://macpro.tail73dab7.ts.net:7843/'),
    'expected Command Center HTTPS URL in output',
  );
  assert.match(plain, /Tailscale detected/u);
});

test('pair CLI uses hosted CC link instead of same-origin root for /ws-only Serve mount', async (t) => {
  mockedCandidates = [
    {
      gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
      profileName: 'macpro (Tailscale HTTPS)',
      kind: 'tailnet',
      viaProxy: true,
      servesUi: false,
    },
  ];
  const plain = await runHumanPair(t);
  assert.equal(plain.includes('Command Center  https://macpro.tail73dab7.ts.net:7843/'), false);
  assert.ok(plain.includes('Command Center  https://farmslot.io/cc#connect='));
});

test('pair CLI omits Command Center line when only ws:// candidates exist', async (t) => {
  mockedCandidates = [
    {
      gatewayUrl: 'ws://192.168.1.12:7801/ws',
      profileName: 'macpro (LAN)',
      kind: 'lan',
    },
  ];
  const plain = await runHumanPair(t);
  assert.equal(plain.includes('Command Center  https://'), false);
  assert.match(plain, /ws:\/\/192\.168\.1\.12:7801\/ws/u);
});
