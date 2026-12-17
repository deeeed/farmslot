import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import { Command } from 'commander';

import {
  type PairingCandidate,
  type PairingCreateResult,
  parseTailscaleDnsNameFromStatus,
  type PrincipalListResult,
} from '@farmslot/protocol';

import { stripAnsi } from '../colors.js';
import { OutputContext } from '../output.js';

let mockedCandidates: PairingCandidate[] = [];
let mockedPrincipals: PrincipalListResult['principals'] = [];
let mockedTargetUrl = 'ws://127.0.0.1:7801/ws';
const recordedCalls: Array<{ method: string; params: unknown }> = [];
mock.module('../context.js', {
  namedExports: {
    resolveContext: () => ({
      client: {
        call: async (method: string, params: unknown) => {
          recordedCalls.push({ method, params });
          if (method === 'principal.list') return { principals: mockedPrincipals };
          if (method === 'pairing.candidates') return { candidates: mockedCandidates };
          assert.equal(method, 'pairing.create');
          const primary =
            mockedCandidates.find(
              (c) => c.gatewayUrl === (params as { gatewayUrl?: string })?.gatewayUrl,
            ) ?? mockedCandidates[0]!;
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
      target: { url: mockedTargetUrl },
    }),
  },
});

const {
  commandCenterUrlForCandidates,
  commandCenterUrlFromGatewayUrl,
  noPairingAddressError,
  pairingAuthority,
  pairingCandidatesParamsForTarget,
  registerPairCommand,
  resolvePairingAuthority,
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

async function runHumanPair(
  t: test.TestContext,
  extraArgs: string[] = [],
): Promise<{ stdout: string; stderr: string }> {
  const prevIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  let stdout = '';
  let stderr = '';
  const out = t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  const err = t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });
  const program = new Command().name('farmslot');
  registerPairCommand(program);
  try {
    await program.parseAsync(['node', 'farmslot', 'pair', '--principal', 'owner', ...extraArgs]);
  } finally {
    out.mock.restore();
    err.mock.restore();
    if (prevIsTTY) Object.defineProperty(process.stdout, 'isTTY', prevIsTTY);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
  return { stdout: stripAnsi(stdout), stderr: stripAnsi(stderr) };
}

test('pairingCandidatesParamsForTarget passes port only for ws:// targets with an explicit port', () => {
  assert.deepEqual(pairingCandidatesParamsForTarget('ws://127.0.0.1:7801/ws'), { port: 7801 });
  assert.deepEqual(pairingCandidatesParamsForTarget('ws://localhost/ws'), {});
  assert.deepEqual(pairingCandidatesParamsForTarget('wss://macpro.tail73dab7.ts.net:7843/ws'), {});
  assert.deepEqual(pairingCandidatesParamsForTarget('wss://127.0.0.1:7778/ws'), {});
  assert.deepEqual(pairingCandidatesParamsForTarget('not-a-url'), {});
});

test('selectQrPairingCandidates keeps wss:// QR strictly TLS-only, supports --plaintext, and caps at 16 profiles', () => {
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
  assert.deepEqual(
    selectQrPairingCandidates(mixed, { plaintext: true }).map((c) => c.gatewayUrl),
    ['ws://macpro.tail73dab7.ts.net:7801/ws', 'ws://192.168.1.12:7801/ws'],
  );
  const lanOnly = selectQrPairingCandidates(mixed, { plaintext: true, lan: true });
  assert.equal(lanOnly.map((c) => c.gatewayUrl).join(), 'ws://192.168.1.12:7801/ws');
  // --lan never downgrades: with only a tailnet wss:// address it invites nothing.
  assert.deepEqual(selectQrPairingCandidates(mixed, { lan: true }), []);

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
  recordedCalls.length = 0;
  mockedTargetUrl = 'wss://macpro.tail73dab7.ts.net:7843/ws';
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
  const { stdout: plain } = await runHumanPair(t);
  assert.deepEqual(recordedCalls[0], { method: 'pairing.candidates', params: {} });
  assert.ok(plain.includes('wss://macpro.tail73dab7.ts.net:7843/ws'));
  assert.equal(plain.includes('ws://macpro.tail73dab7.ts.net:7801/ws'), false);
  assert.equal(plain.includes('ws://192.168.1.12:7801/ws'), false);
  assert.ok(
    plain.includes('Command Center  https://macpro.tail73dab7.ts.net:7843/'),
    'expected Command Center HTTPS URL in output',
  );
  assert.match(plain, /Tailscale detected/u);
  mockedTargetUrl = 'ws://127.0.0.1:7801/ws';
});

test('pair CLI prints local CA trust and --plaintext hint for direct TLS and supports --plaintext opt-in', async (t) => {
  mockedTargetUrl = 'ws://127.0.0.1:7801/ws';
  mockedCandidates = [
    {
      gatewayUrl: 'wss://192.168.1.12:7778/ws',
      profileName: 'macpro (LAN TLS)',
      kind: 'lan',
      directTls: true,
    },
    {
      gatewayUrl: 'ws://192.168.1.12:7801/ws',
      profileName: 'macpro (LAN)',
      kind: 'lan',
    },
  ];
  const { stdout: tlsOut } = await runHumanPair(t);
  assert.ok(tlsOut.includes('wss://192.168.1.12:7778/ws'));
  assert.equal(tlsOut.includes('ws://192.168.1.12:7801/ws'), false);
  assert.match(tlsOut, /local CA.*--plaintext/u);

  const { stdout: plainOut } = await runHumanPair(t, ['--plaintext']);
  assert.ok(plainOut.includes('ws://192.168.1.12:7801/ws'));
  assert.equal(plainOut.includes('wss://192.168.1.12:7778/ws'), false);
  assert.equal(plainOut.includes('Command Center  https://'), false);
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
  const { stdout: plain } = await runHumanPair(t);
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
  const { stdout: plain } = await runHumanPair(t);
  assert.equal(plain.includes('Command Center  https://'), false);
  assert.match(plain, /ws:\/\/192\.168\.1\.12:7801\/ws/u);
});

function samplePrincipal(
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

test('resolvePairingAuthority auto-selects the sole non-node principal and preserves errors for 0 or multiple', async () => {
  const single = await resolvePairingAuthority({}, async () => ({
    principals: [
      samplePrincipal('owner-1', 'Owner', 'person', ['admin']),
      samplePrincipal('node-1', 'mac-1', 'node', []),
    ],
  }));
  assert.deepEqual(single, { kind: 'existing-principal', principalId: 'owner-1' });

  await assert.rejects(
    () =>
      resolvePairingAuthority({}, async () => ({
        principals: [
          samplePrincipal('owner-1', 'Owner', 'person', ['admin']),
          samplePrincipal('op-2', 'Operator', 'person', ['operator']),
        ],
      })),
    /exactly one/u,
  );

  await assert.rejects(
    () =>
      resolvePairingAuthority({}, async () => ({
        principals: [samplePrincipal('node-1', 'mac-1', 'node', [])],
      })),
    /exactly one/u,
  );

  await assert.rejects(
    () =>
      resolvePairingAuthority({ role: ['operator'] }, async () => ({
        principals: [samplePrincipal('owner-1', 'Owner', 'person', ['admin'])],
      })),
    /exactly one/u,
  );
});

test('pair CLI auto-selects sole non-node principal when neither --principal nor --new-service is passed', async (t) => {
  recordedCalls.length = 0;
  mockedPrincipals = [
    samplePrincipal('owner-1', 'Owner', 'person', ['admin']),
    samplePrincipal('node-1', 'mac-1', 'node', []),
  ];
  mockedCandidates = [
    {
      gatewayUrl: 'ws://192.168.1.12:7801/ws',
      profileName: 'macpro (LAN)',
      kind: 'lan',
    },
  ];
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
    await program.parseAsync(['node', 'farmslot', 'pair']);
  } finally {
    out.mock.restore();
    err.mock.restore();
    if (prevIsTTY) Object.defineProperty(process.stdout, 'isTTY', prevIsTTY);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
  assert.equal(recordedCalls[0]?.method, 'principal.list');
  const createCall = recordedCalls.find((call) => call.method === 'pairing.create');
  assert.deepEqual((createCall?.params as { authority?: unknown })?.authority, {
    kind: 'existing-principal',
    principalId: 'owner-1',
  });
  assert.match(stripAnsi(stdout), /ws:\/\/192\.168\.1\.12:7801\/ws/u);
});

test('--lan with no LAN candidate names --lan and points away from it; a mixed gateway still offers --lan --plaintext', () => {
  const lan = { kind: 'lan' as const };
  const tailnet = { kind: 'tailnet' as const };
  const error = (
    opts: { lan?: boolean; plaintext?: boolean },
    kinds: Array<typeof lan | typeof tailnet>,
  ) => {
    const failure = noPairingAddressError(opts, kinds) as Error & { userAction?: string };
    return `${failure.message} | ${failure.userAction}`;
  };
  // Mixed gateway whose LAN addresses are ws:// only: --lan is satisfiable over plaintext.
  assert.equal(
    error({ lan: true }, [lan, tailnet]),
    'No secure LAN address found. | Re-run with --lan --plaintext for a LAN-only ws:// invitation (the code then crosses the LAN unencrypted), or without --lan.',
  );
  // Tailnet-only gateway: no LAN candidate at all, so never suggest --lan --plaintext.
  const tailnetOnly =
    'No gateway address matched --lan (this gateway advertises no LAN address). | Re-run without --lan to pair over the addresses this gateway does advertise.';
  assert.equal(error({ lan: true }, [tailnet]), tailnetOnly);
  assert.equal(error({ lan: true, plaintext: true }, [tailnet]), tailnetOnly);
  assert.doesNotMatch(error({ lan: true }, [tailnet]), /--plaintext/u);
});

test('plain pair defaults to the sole person when service principals also exist', async () => {
  const authority = await resolvePairingAuthority({}, async () => ({
    principals: [
      samplePrincipal('owner-1', 'Owner', 'person', ['admin']),
      samplePrincipal('svc-1', 'pair-deeplink tailscale', 'service', ['admin']),
      samplePrincipal('svc-2', 'ci-bot', 'service', ['operator']),
      samplePrincipal('node-1', 'mac-1', 'node', []),
    ],
  }));
  assert.deepEqual(authority, { kind: 'existing-principal', principalId: 'owner-1' });
  // Two people, or a person without roles, still need an explicit choice.
  await assert.rejects(
    () =>
      resolvePairingAuthority({}, async () => ({
        principals: [
          samplePrincipal('owner-1', 'Owner', 'person', ['admin']),
          samplePrincipal('owner-2', 'Other', 'person', ['operator']),
          samplePrincipal('svc-1', 'ci-bot', 'service', ['operator']),
        ],
      })),
    /exactly one/u,
  );
  await assert.rejects(
    () =>
      resolvePairingAuthority({}, async () => ({
        principals: [
          samplePrincipal('owner-1', 'Owner', 'person', []),
          samplePrincipal('svc-1', 'ci-bot', 'service', ['operator']),
        ],
      })),
    /exactly one/u,
  );
});
