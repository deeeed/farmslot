import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { OutputContext } from '../output.js';

import { setupCerts } from './certs.js';

/** Run setup with a signed-in tailscale CLI first on PATH and no mkcert anywhere on it. */
function setupWithoutMkcert(t: test.TestContext, json: boolean) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'certs-setup-')));
  const saved = { PATH: process.env.PATH, FARMSLOT_HOME: process.env.FARMSLOT_HOME };
  const writes = { stdout: process.stdout.write, stderr: process.stderr.write };
  const captured = { stdout: '', stderr: '' };
  t.after(() => {
    Object.assign(process.stdout, { write: writes.stdout });
    Object.assign(process.stderr, { write: writes.stderr });
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(
    path.join(root, 'bin/tailscale'),
    '#!/bin/sh\ncase "$1" in\n' +
      'status) echo \'{"BackendState":"Running","Self":{"DNSName":"box.tail.ts.net."}}\' ;;\n' +
      'cert) touch "$3" "$5" ;;\nesac\n',
    { mode: 0o755 },
  );
  process.env.PATH = `${path.join(root, 'bin')}:/usr/bin:/bin`;
  process.env.FARMSLOT_HOME = path.join(root, 'home');
  for (const stream of ['stdout', 'stderr'] as const) {
    Object.assign(process[stream], {
      write: (chunk: string | Uint8Array) => ((captured[stream] += String(chunk)), true),
    });
  }
  setupCerts(new OutputContext(json), { name: [], ip: [], tailscale: true });
  Object.assign(process.stdout, { write: writes.stdout });
  Object.assign(process.stderr, { write: writes.stderr });
  return captured;
}

test('certs setup tells the operator why local cert issuance was skipped without mkcert', (t) => {
  const { stdout, stderr } = setupWithoutMkcert(t, false);
  assert.match(stdout, /local cert issuance skipped.*mkcert is not installed/);
  assert.doesNotMatch(stdout, /unavailable/);
  assert.match(stdout, /brew install mkcert.*farmslot certs setup/);
  assert.match(stdout, /gateway TLS certs ready/);
  assert.equal(stderr, '');
});

test('certs setup --json keeps the skip notice on stderr and stdout one JSON document', (t) => {
  const { stdout, stderr } = setupWithoutMkcert(t, true);
  assert.match(stderr, /local cert issuance skipped.*brew install mkcert/);
  const document: unknown = JSON.parse(stdout);
  assert.ok(typeof document === 'object' && document !== null && 'certs' in document);
  assert.ok(Array.isArray(document.certs));
  assert.deepEqual(
    document.certs.map((cert: unknown) =>
      typeof cert === 'object' && cert !== null && 'kind' in cert ? cert.kind : null,
    ),
    ['tailscale'],
  );
});
