import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';

import { gatewayTokenScript } from './gateway-sign-in.mjs';

const AUTH_MODE = 'farmslot.gateway.authMode';
const TOKEN = 'farmslot.gateway.token';

function page(entries = []) {
  const stored = new Map(entries);
  const localStorage = {
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => stored.set(key, value),
    removeItem: (key) => stored.delete(key),
  };
  return {
    stored,
    run: (token) => vm.runInNewContext(gatewayTokenScript(token), { localStorage }),
  };
}

test('a token is stored under the keys the UI reads and asks for one reload', () => {
  const { stored, run } = page();
  assert.equal(run('tok-1'), true);
  assert.equal(stored.get(AUTH_MODE), 'token');
  assert.equal(stored.get(TOKEN), 'tok-1');
  assert.equal(run('tok-1'), false);
  assert.equal(run('tok-2'), true);
});

test('a run without a token removes the one an earlier run stored', () => {
  const { stored, run } = page();
  run('tok-1');
  assert.equal(run(''), true);
  assert.equal(stored.size, 0);
  assert.equal(run(''), false);
});

test('a run without a token keeps a sign-in it did not store', () => {
  const own = page([
    [AUTH_MODE, 'token'],
    [TOKEN, 'own'],
  ]);
  assert.equal(own.run(''), false);
  assert.equal(own.stored.get(TOKEN), 'own');

  const replaced = page();
  replaced.run('tok-1');
  replaced.stored.set(TOKEN, 'own');
  assert.equal(replaced.run(''), false);
  assert.equal(replaced.stored.get(TOKEN), 'own');
  assert.equal(replaced.stored.get(AUTH_MODE), 'token');
});

test('a token with quotes and backslashes stays data', () => {
  const { stored, run } = page();
  run('a"b\\c');
  assert.equal(stored.get(TOKEN), 'a"b\\c');
});

test('a page without storage is left alone', () => {
  assert.equal(vm.runInNewContext(gatewayTokenScript('tok')), false);
});
