import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DEFAULT_GATEWAY_TLS_PORT } from '@farmslot/protocol';
import { certSanCoversHost } from '@farmslot/protocol/node/tls-cert-sans';

import {
  extractCertSanEntries,
  loadGatewayTlsMaterial,
  parseGatewayTlsConfig,
  parseSubjectAltName,
} from './gateway-tls.js';

const opensslAvailable = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;

test('parseGatewayTlsConfig returns null when TLS env is unset', () => {
  assert.equal(parseGatewayTlsConfig({}), null);
});

test('parseGatewayTlsConfig throws a teaching error when only one of cert/key is set', () => {
  assert.throws(
    () => parseGatewayTlsConfig({ FARMSLOT_GATEWAY_TLS_CERT: '/tmp/c.pem' }),
    /FARMSLOT_GATEWAY_TLS_KEY.*certs setup/s,
  );
  assert.throws(
    () => parseGatewayTlsConfig({ FARMSLOT_GATEWAY_TLS_KEY: '/tmp/k.pem' }),
    /FARMSLOT_GATEWAY_TLS_CERT.*certs setup/s,
  );
});

test('parseGatewayTlsConfig derives the port from GATEWAY_PORT and honours an override', () => {
  const base = { FARMSLOT_GATEWAY_TLS_CERT: '/c.pem', FARMSLOT_GATEWAY_TLS_KEY: '/k.pem' };
  assert.equal(parseGatewayTlsConfig(base)?.port, DEFAULT_GATEWAY_TLS_PORT);
  assert.equal(parseGatewayTlsConfig({ ...base, GATEWAY_PORT: '17890' })?.port, 17891);
  assert.equal(parseGatewayTlsConfig({ ...base, FARMSLOT_GATEWAY_TLS_PORT: '9443' })?.port, 9443);
});

test('parseGatewayTlsConfig reads an optional SNI cert pair and refuses a half-set one', () => {
  const base = { FARMSLOT_GATEWAY_TLS_CERT: '/c.pem', FARMSLOT_GATEWAY_TLS_KEY: '/k.pem' };
  assert.equal(parseGatewayTlsConfig(base)?.sni, null);
  assert.deepEqual(
    parseGatewayTlsConfig({
      ...base,
      FARMSLOT_GATEWAY_TLS_SNI_CERT: '/ts.pem',
      FARMSLOT_GATEWAY_TLS_SNI_KEY: '/ts-key.pem',
    })?.sni,
    { certPath: '/ts.pem', keyPath: '/ts-key.pem' },
  );
  assert.throws(
    () => parseGatewayTlsConfig({ ...base, FARMSLOT_GATEWAY_TLS_SNI_CERT: '/ts.pem' }),
    /FARMSLOT_GATEWAY_TLS_SNI_KEY/,
  );
});

test('parseGatewayTlsConfig rejects a non-numeric or out-of-range port', () => {
  const base = { FARMSLOT_GATEWAY_TLS_CERT: '/c.pem', FARMSLOT_GATEWAY_TLS_KEY: '/k.pem' };
  assert.throws(
    () => parseGatewayTlsConfig({ ...base, FARMSLOT_GATEWAY_TLS_PORT: 'nope' }),
    /invalid/,
  );
  assert.throws(
    () => parseGatewayTlsConfig({ ...base, FARMSLOT_GATEWAY_TLS_PORT: '99999' }),
    /invalid/,
  );
});

test('loadGatewayTlsMaterial throws a teaching error when the cert path is unreadable', () => {
  assert.throws(
    () =>
      loadGatewayTlsMaterial({
        FARMSLOT_GATEWAY_TLS_CERT: '/does/not/exist.pem',
        FARMSLOT_GATEWAY_TLS_KEY: '/does/not/exist-key.pem',
      }),
    /cert not readable.*certs setup/s,
  );
});

test(
  'loadGatewayTlsMaterial reads cert + key and the gateway HTTPS server starts',
  { skip: !opensslAvailable },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fs-tls-'));
    try {
      const certPath = path.join(dir, 'cert.pem');
      const keyPath = path.join(dir, 'key.pem');
      const gen = spawnSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          keyPath,
          '-out',
          certPath,
          '-days',
          '1',
          '-subj',
          '/CN=localhost',
        ],
        { stdio: 'ignore' },
      );
      assert.equal(gen.status, 0, 'openssl should generate a throwaway cert');

      const env = { FARMSLOT_GATEWAY_TLS_CERT: certPath, FARMSLOT_GATEWAY_TLS_KEY: keyPath };
      const material = loadGatewayTlsMaterial(env);
      assert.ok(material);
      assert.equal(material.port, DEFAULT_GATEWAY_TLS_PORT);
      assert.equal(material.sni, null);
      assert.ok(material.cert.length > 0 && material.key.length > 0);

      // "server starts with cert": the material is valid TLS input for an https server.
      const server = createHttpsServer({ cert: material.cert, key: material.key }, (_req, res) => {
        res.writeHead(200);
        res.end('ok');
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      assert.ok((server.address() as { port: number }).port > 0);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('parseSubjectAltName and certSanCoversHost match exact DNS, single-label wildcards, and IPs', () => {
  const san = parseSubjectAltName(
    'DNS:localhost, DNS:*.tail73dab7.ts.net, IP Address:127.0.0.1, IP Address:192.168.1.12',
  );
  assert.equal(certSanCoversHost(san, 'localhost'), true);
  assert.equal(certSanCoversHost(san, 'macpro.tail73dab7.ts.net'), true);
  assert.equal(certSanCoversHost(san, 'deep.sub.tail73dab7.ts.net'), false);
  assert.equal(certSanCoversHost(san, '192.168.1.12'), true);
  assert.equal(certSanCoversHost(san, '100.101.102.103'), false);
  assert.equal(certSanCoversHost(san, 'other.example.com'), false);
  assert.deepEqual(extractCertSanEntries('not a pem'), { dnsNames: [], ipAddresses: [] });
});

test(
  'extractCertSanEntries parses DNS and IP SANs from a real X.509 certificate',
  { skip: !opensslAvailable },
  () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fs-tls-san-'));
    try {
      const certPath = path.join(dir, 'cert.pem');
      const keyPath = path.join(dir, 'key.pem');
      const gen = spawnSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          keyPath,
          '-out',
          certPath,
          '-days',
          '1',
          '-subj',
          '/CN=macpro.local',
          '-addext',
          'subjectAltName=DNS:localhost,DNS:macpro.local,IP:127.0.0.1,IP:192.168.1.12',
        ],
        { stdio: 'ignore' },
      );
      assert.equal(gen.status, 0);
      const material = loadGatewayTlsMaterial({
        FARMSLOT_GATEWAY_TLS_CERT: certPath,
        FARMSLOT_GATEWAY_TLS_KEY: keyPath,
      });
      assert.ok(material);
      const san = extractCertSanEntries(material.cert);
      assert.equal(certSanCoversHost(san, '192.168.1.12'), true);
      assert.equal(certSanCoversHost(san, 'macpro.local'), true);
      assert.equal(certSanCoversHost(san, 'macpro.tail73dab7.ts.net'), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
