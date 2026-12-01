import assert from 'node:assert/strict';
import test from 'node:test';

import { isLocalForHostname } from './locality.js';

test('isLocalForHostname recognizes macOS .local OS hostnames matching short machine and .local host', () => {
  assert.equal(isLocalForHostname('macpro.local', 'macpro', 'macpro.local'), true);
  assert.equal(isLocalForHostname('macpro', 'macpro', 'macpro.local'), true);
  assert.equal(isLocalForHostname('macpro.tail73dab7.ts.net', 'macpro', 'macpro.local'), true);
  assert.equal(isLocalForHostname('MACPRO.LOCAL', 'MacPro', 'macpro.local'), true);
  assert.equal(isLocalForHostname('mini.local', 'mini', 'macpro.local'), false);
  assert.equal(isLocalForHostname('macwork.local', 'macwork', 'macpro.local'), false);
});

test('isLocalForHostname recognizes short OS hostnames and loopback addresses', () => {
  assert.equal(isLocalForHostname('macpro.local', 'macpro', 'macpro'), true);
  assert.equal(isLocalForHostname('macpro', 'macpro', 'macpro'), true);
  assert.equal(isLocalForHostname('localhost', 'anything', 'macpro.local'), true);
  assert.equal(isLocalForHostname('127.0.0.1', 'anything', 'macpro.local'), true);
  assert.equal(isLocalForHostname('203.0.113.77', 'remote-node', 'macpro.local'), false);
  assert.equal(isLocalForHostname('', '', ''), false);
});
