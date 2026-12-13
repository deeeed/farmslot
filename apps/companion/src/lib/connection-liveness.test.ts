import assert from 'node:assert/strict';
import test from 'node:test';

import {
  connectionHealthCanRetry,
  connectionHealthLabel,
  connectionProbeTeachingError,
  formatLastGatewayResponse,
  healthToShow,
  INITIAL_CONNECTION_LIVENESS,
  livenessAfterFailure,
  livenessAfterSuccess,
  livenessForTransportState,
} from './connection-liveness';

test('transport connection remains unproven until an authenticated probe succeeds', () => {
  const socketUp = livenessForTransportState(INITIAL_CONNECTION_LIVENESS, 'connected');
  assert.equal(socketUp.status, 'socket-up-not-proven');

  const healthy = livenessAfterSuccess(socketUp, 2_000, 42);
  assert.deepEqual(healthy, {
    status: 'healthy',
    lastSuccessAt: 2_000,
    lastLatencyMs: 42,
    lastError: null,
    consecutiveFailures: 0,
  });
});

test('a failed probe removes healthy state without erasing the last success', () => {
  const healthy = livenessAfterSuccess(INITIAL_CONNECTION_LIVENESS, 2_000, 42);
  const degraded = livenessAfterFailure(healthy, 'connected', new Error('request timed out'));
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.lastSuccessAt, 2_000);
  assert.match(degraded.lastError ?? '', /host.*LAN or Tailscale/i);

  const disconnected = livenessForTransportState(degraded, 'disconnected');
  assert.equal(disconnected.status, 'disconnected');
  assert.equal(disconnected.lastSuccessAt, 2_000);
});

test('a short drop keeps the proven health until it is mentioned or a check fails', () => {
  const brief = { brief: true, shown: false };
  const over = { brief: false, shown: false };
  for (const current of ['disconnected', 'connecting', 'socket-up-not-proven'] as const)
    assert.equal(healthToShow(current, true, brief), 'healthy');
  assert.equal(healthToShow('socket-up-not-proven', true, over), 'healthy', 'check in flight');

  assert.equal(healthToShow('disconnected', true, { brief: false, shown: true }), 'disconnected');
  assert.equal(healthToShow('degraded', true, over), 'degraded', 'the check failed');
  assert.equal(healthToShow('disconnected', true, over), 'disconnected', 'recovery stopped');
  assert.equal(healthToShow('connecting', false, brief), 'connecting', 'never proven');
});

test('probe errors teach auth, timeout, and host recovery', () => {
  assert.match(connectionProbeTeachingError(new Error('Unauthorized')), /credential/i);
  assert.match(connectionProbeTeachingError(new Error('Request timed out')), /Tailscale/i);
  assert.match(connectionProbeTeachingError(new Error('Socket closed')), /bind address/i);
  assert.match(
    connectionProbeTeachingError(new Error('Gateway closed before authenticated status completed')),
    /unreachable/i,
  );
});

test('response time and health labels remain readable', () => {
  assert.equal(formatLastGatewayResponse(null, 10_000), 'Never proven');
  assert.equal(formatLastGatewayResponse(5_000, 10_000), '5s ago');
  assert.equal(connectionHealthLabel('socket-up-not-proven'), 'Socket connected · proving');
  assert.equal(connectionHealthLabel('healthy'), 'Healthy');
});

test('manual retry is limited to actionable connection failures', () => {
  assert.equal(connectionHealthCanRetry('disconnected', 'disconnected', false), true);
  assert.equal(connectionHealthCanRetry('degraded', 'connected', false), true);
  assert.equal(connectionHealthCanRetry('healthy', 'connected', false), false);
  assert.equal(connectionHealthCanRetry('connecting', 'connecting', false), false);
  assert.equal(connectionHealthCanRetry('socket-up-not-proven', 'connected', true), false);
  assert.equal(connectionHealthCanRetry('socket-up-not-proven', 'disconnected', false), false);
  assert.equal(connectionHealthCanRetry('socket-up-not-proven', 'disconnected', true), true);
  assert.equal(connectionHealthCanRetry('socket-up-not-proven', 'connecting', true), true);
});
