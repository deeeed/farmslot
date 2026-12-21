import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EVAL_COVERAGE_HOST_BUDGET_MS,
  EVAL_TRIAL_START_DEADLINE_MS,
  EVAL_TRIAL_START_TIMEOUT_MS,
  Methods,
  OWNED_WORKER_IDLE_WAIT_MS,
  RUN_REFRESH_PUBLISH_PACKAGE_TIMEOUT_MS,
} from '@farmslot/protocol';

import { resolveRpcGatewayTimeoutMs } from './rpc.js';

test('raw RPC preserves the configured timeout for ordinary calls', () => {
  assert.equal(resolveRpcGatewayTimeoutMs('run.get', {}, '30000'), undefined);
  assert.equal(
    resolveRpcGatewayTimeoutMs(Methods.RESOURCE_CONTROL, { action: 'shutdown' }, '30000'),
    undefined,
  );
});

test('a package refresh outlasts the gateway wait for a busy worker', () => {
  const timeout = resolveRpcGatewayTimeoutMs(Methods.RUN_REFRESH_PUBLISH_PACKAGE, {}, '30000');
  assert.ok(timeout !== undefined && timeout > OWNED_WORKER_IDLE_WAIT_MS);
  assert.equal(timeout, RUN_REFRESH_PUBLISH_PACKAGE_TIMEOUT_MS);
  assert.equal(
    resolveRpcGatewayTimeoutMs(Methods.RUN_REFRESH_PUBLISH_PACKAGE, {}, String(2 * 60 * 60_000)),
    2 * 60 * 60_000,
  );
});

test('a trial start outlasts the gateway admission deadline', () => {
  assert.ok(EVAL_TRIAL_START_TIMEOUT_MS > EVAL_TRIAL_START_DEADLINE_MS);
  assert.equal(
    resolveRpcGatewayTimeoutMs(Methods.EVAL_TRIAL_START, {}, '30000'),
    EVAL_TRIAL_START_TIMEOUT_MS,
  );
  assert.equal(resolveRpcGatewayTimeoutMs(Methods.EVAL_TRIAL_START, {}, '200000'), 200_000);
});

test('an experiment create outlasts its native coverage check', () => {
  assert.equal(
    resolveRpcGatewayTimeoutMs(Methods.EVAL_EXPERIMENT_CREATE, {}, '30000'),
    EVAL_TRIAL_START_TIMEOUT_MS,
  );
});

test('a coverage preflight outlasts the gateway probe budget', () => {
  const timeout = resolveRpcGatewayTimeoutMs(Methods.EVAL_COVERAGE_PREFLIGHT, {}, '30000');
  assert.ok(timeout !== undefined && timeout > EVAL_COVERAGE_HOST_BUDGET_MS);
});

test('raw RPC leaves time for simulator boot and dependent capability acquisition', () => {
  assert.equal(
    resolveRpcGatewayTimeoutMs(Methods.RESOURCE_CONTROL, { action: 'boot' }, '30000'),
    150_000,
  );
  assert.equal(
    resolveRpcGatewayTimeoutMs(Methods.RUNTIME_CAPABILITY_ACQUIRE, {}, '30000'),
    420_000,
  );
  assert.equal(
    resolveRpcGatewayTimeoutMs(Methods.RUNTIME_CAPABILITY_ACQUIRE, {}, '360000'),
    420_000,
  );
  assert.equal(
    resolveRpcGatewayTimeoutMs(Methods.RUNTIME_CAPABILITY_ACQUIRE, {}, '480000'),
    480_000,
  );
});
