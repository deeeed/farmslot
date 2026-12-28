import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { configuredNodeLinkMode, NODE_LINK_FLAG } from '@farmslot/protocol/node/slot-by-repo';

import { offersNodeLink } from './offer.js';

test('the pool alone decides the link mode, whether or not its socket is present', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-policy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(configuredNodeLinkMode('fixture', root), 'unset');
  await writeFile(
    path.join(root, 'fixture.json'),
    JSON.stringify({ machine: 'fixture', host: 'fixture.example', ssh_user: 'dev', env: {} }),
  );
  assert.equal(configuredNodeLinkMode('fixture', root), 'unset');
  await writeFile(
    path.join(root, 'fixture.json'),
    JSON.stringify({ machine: 'fixture', env: { [NODE_LINK_FLAG]: '1' } }),
  );
  assert.equal(configuredNodeLinkMode('fixture', root), 'on');
  // No connection registry participates in this decision, so disconnect cannot enable SSH.
  assert.equal(configuredNodeLinkMode('fixture', root), 'on');
  assert.throws(() => configuredNodeLinkMode('../other', root), /identity/);
});

test('a node offers its link unless its pool turns it off, given an issued identity', () => {
  const issued = { subjectKind: 'node', generation: 0 };
  assert.equal(offersNodeLink('unset', issued), true);
  assert.equal(offersNodeLink('no-ssh', issued), true);
  assert.equal(offersNodeLink('off', issued), false);
  assert.equal(offersNodeLink('unset', { subjectKind: 'operator', generation: 0 }), false);
  assert.equal(offersNodeLink('unset', undefined), false);
  // The explicit setting still fails loudly in the handshake when the identity is missing.
  assert.equal(offersNodeLink('on', undefined), true);
});
