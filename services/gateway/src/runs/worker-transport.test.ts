import assert from 'node:assert/strict';
import test from 'node:test';

import type { EvalBlindTrial } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { makeNativeOnly } from '../runners/native-only-runner.test-support.js';

import { resolveWorkerTransport, type WorkerTransportRequest } from './worker-transport.js';

const refused = (): string => {
  throw new GatewayMethodError('AUTH_FORBIDDEN', 'not the native owner');
};
const open: WorkerTransportRequest = {
  requested: undefined,
  runner: 'claude',
  hasParent: false,
  transportDefault: { transport: 'native' },
  requireOwner: () => 'owner',
};
const resolve = (patch: Partial<WorkerTransportRequest> = {}) =>
  resolveWorkerTransport({ ...open, ...patch });
const blind: EvalBlindTrial = {
  version: 1,
  baseSha: 'a'.repeat(40),
  problemDigest: 'digest',
  referenceCommits: [],
  referencePatchId: 'patch',
  forbiddenInputs: [],
};

test('an open request follows the operator default', () => {
  assert.equal(resolve(), 'native');
  assert.equal(resolve({ transportDefault: { transport: 'tmux' } }), 'tmux');
  assert.equal(resolve({ transportDefault: undefined }), undefined);
});

test('a requested transport and a native-only runner outrank the default', (t) => {
  assert.equal(resolve({ requested: 'tmux' }), 'tmux');
  const tmuxDefault = { transportDefault: { transport: 'tmux' as const } };
  assert.equal(resolve({ requested: 'native', ...tmuxDefault, requireOwner: refused }), 'native');
  const runner = makeNativeOnly(t, 'codex');
  assert.equal(resolve({ runner, ...tmuxDefault, requireOwner: refused }), 'native');
});

test('the native default falls back to tmux where native cannot apply', () => {
  assert.equal(resolve({ requireOwner: refused }), 'tmux');
  assert.equal(resolve({ runner: 'scripted' }), 'tmux');
  assert.equal(resolve({ runner: 'none' }), 'tmux');
  assert.equal(resolve({ runner: undefined }), 'tmux');
  assert.equal(resolve({ nudgeReuse: true }), 'tmux');
  assert.equal(resolve({ blind }), 'tmux');
  assert.equal(resolve({ blind: { ...blind, executionPolicy: 'normal-slot' } }), 'native');
});

test('an unnamed runner uses the project default runner', () => {
  const named = (projectRunner: string) =>
    resolve({ runner: undefined, transportDefault: { transport: 'native', projectRunner } });
  assert.equal(named('codex'), 'native');
  assert.equal(named('scripted'), 'tmux');
});

test('a parent without a transport and a non-dispatch queue kind are left alone', () => {
  assert.equal(resolve({ hasParent: true }), undefined);
  assert.equal(resolve({ queueKind: 'eval-cell' }), undefined);
  assert.equal(resolve({ queueKind: 'dispatch' }), 'native');
});

test('only an ownership refusal falls back; any other failure surfaces', () => {
  const broken = () => {
    throw new Error('credential store unreadable');
  };
  assert.throws(() => resolve({ requireOwner: broken }), /credential store unreadable/);
});

test("a child keeps its parent's transport unless its own runner lacks it", (t) => {
  const child = (inherited: 'tmux' | 'native', runner: string | undefined) =>
    resolve({ hasParent: true, transportDefault: undefined, inherited, runner });
  assert.equal(child('tmux', 'claude'), 'tmux');
  assert.equal(child('native', 'codex'), 'native');
  assert.equal(child('native', undefined), 'native');
  assert.equal(child('tmux', makeNativeOnly(t, 'grok')), 'native');
  assert.equal(child('native', 'none'), 'tmux');
  assert.equal(resolve({ requested: 'native', inherited: 'tmux' }), 'native');
});
