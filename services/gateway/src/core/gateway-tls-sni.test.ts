// Real TLS handshakes against the gateway's HTTPS server options: one port, two certs.
// The SNI cert (stand-in for `tailscale cert <host>.ts.net`) must be served to clients
// asking for its name; every other client (localhost, bare LAN IP) gets the primary cert.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { connect } from 'node:tls';

import { certSanCoversHost } from '@farmslot/protocol/node/tls-cert-sans';

import { pairingCandidates, type TailscaleExec } from '../fleet/pairing.js';

import {
  coveredTlsCertSans,
  gatewayTlsCertCoverage,
  gatewayTlsServerOptions,
  loadGatewayTlsMaterial,
} from './gateway-tls.js';
import {
  clearGatewayListenAddressForTests,
  getGatewayListenSnapshot,
  setGatewayListenAddress,
  setGatewayListeners,
  setGatewayTlsListenPort,
} from './listen-address.js';

const opensslAvailable = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;
const TAILNET_HOST = 'mini.tail1234.ts.net';

function selfSigned(dir: string, name: string, san: string): { cert: string; key: string } {
  const cert = path.join(dir, `${name}.pem`);
  const key = path.join(dir, `${name}-key.pem`);
  const gen = spawnSync(
    'openssl',
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'].concat(
      ['-keyout', key, '-out', cert, '-days', '1', '-subj', `/CN=${name}`],
      ['-addext', `subjectAltName=${san}`],
    ),
    { stdio: 'ignore' },
  );
  assert.equal(gen.status, 0, `openssl should mint the ${name} test cert`);
  return { cert, key };
}

/** Handshake with `servername` (omitted for bare IPs) trusting only `ca`; returns the served SANs. */
function handshake(port: number, servername: string | undefined, ca: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port, servername, ca, rejectUnauthorized: true });
    socket.once('secureConnect', () => {
      const san = new X509Certificate(socket.getPeerCertificate(true).raw).subjectAltName ?? '';
      socket.end();
      resolve(san);
    });
    socket.once('error', reject);
  });
}

test(
  'one TLS port serves the SNI cert to its name and the primary cert to localhost and IPs',
  { skip: !opensslAvailable },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fs-tls-sni-'));
    try {
      const local = selfSigned(dir, 'local', 'DNS:localhost,IP:127.0.0.1');
      const tailnet = selfSigned(dir, 'tailnet', `DNS:${TAILNET_HOST}`);
      const material = loadGatewayTlsMaterial({
        FARMSLOT_GATEWAY_TLS_CERT: local.cert,
        FARMSLOT_GATEWAY_TLS_KEY: local.key,
        FARMSLOT_GATEWAY_TLS_SNI_CERT: tailnet.cert,
        FARMSLOT_GATEWAY_TLS_SNI_KEY: tailnet.key,
      });
      assert.ok(material?.sni);
      const server = createHttpsServer(gatewayTlsServerOptions(material), (_req, res) => {
        res.end('ok');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      try {
        const localCa = readFileSync(local.cert);
        const tailnetCa = readFileSync(tailnet.cert);
        // Each handshake verifies the served chain and hostname (rejectUnauthorized).
        assert.match(await handshake(address.port, TAILNET_HOST, tailnetCa), /ts\.net/);
        assert.match(await handshake(address.port, 'localhost', localCa), /DNS:localhost/);
        assert.match(await handshake(address.port, undefined, localCa), /127\.0\.0\.1/);
        // A ts.net client must not be handed the local cert (hostname check would fail).
        await assert.rejects(handshake(address.port, TAILNET_HOST, localCa));
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }

      // Pairing advertises direct TLS candidates covered by either cert.
      const sans = coveredTlsCertSans(gatewayTlsCertCoverage(material));
      assert.equal(certSanCoversHost(sans, TAILNET_HOST), true);
      assert.equal(certSanCoversHost(sans, '127.0.0.1'), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'an expired cert drops out of the listen snapshot /health serves and of pairing, without a restart',
  { skip: !opensslAvailable },
  async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fs-tls-expiry-'));
    t.after(() => {
      clearGatewayListenAddressForTests();
      rmSync(dir, { recursive: true, force: true });
    });
    const local = selfSigned(dir, 'local', 'DNS:localhost,IP:127.0.0.1');
    const tailnet = selfSigned(dir, 'tailnet', `DNS:${TAILNET_HOST}`);
    const material = loadGatewayTlsMaterial({
      FARMSLOT_GATEWAY_TLS_CERT: local.cert,
      FARMSLOT_GATEWAY_TLS_KEY: local.key,
      FARMSLOT_GATEWAY_TLS_SNI_CERT: tailnet.cert,
      FARMSLOT_GATEWAY_TLS_SNI_KEY: tailnet.key,
    });
    assert.ok(material);
    // What the listener records once bound; /health and pairing both read this snapshot.
    setGatewayListenAddress('0.0.0.0', 7777);
    setGatewayListeners(true, [
      { host: '0.0.0.0', port: 7778, tls: true, scope: 'all', state: 'listening' },
    ]);
    setGatewayTlsListenPort(7778, gatewayTlsCertCoverage(material));
    const later = Date.now() + 2 * 24 * 60 * 60 * 1000; // both test certs are valid for 1 day
    assert.deepEqual(getGatewayListenSnapshot()?.tlsCertSans?.dnsNames.sort(), [
      'localhost',
      TAILNET_HOST,
    ]);
    assert.deepEqual(getGatewayListenSnapshot(later)?.tlsCertSans, {
      dnsNames: [],
      ipAddresses: [],
    });

    const execTailscale: TailscaleExec = async (_command, args) =>
      args[0] === 'status'
        ? { stdout: JSON.stringify({ Self: { DNSName: `${TAILNET_HOST}.` } }) }
        : { stdout: '{}' };
    const directTls = async (now: number) =>
      (
        await pairingCandidates(
          {},
          {
            listenSnapshot: getGatewayListenSnapshot(now),
            interfaces: {},
            host: 'mini',
            env: {},
            execTailscale,
          },
        )
      ).candidates
        .filter((candidate) => candidate.directTls)
        .map((candidate) => candidate.gatewayUrl);
    assert.deepEqual(await directTls(Date.now()), [`wss://${TAILNET_HOST}:7778/ws`]);
    assert.deepEqual(await directTls(later), []);
  },
);
