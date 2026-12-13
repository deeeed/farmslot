import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatDiagnosticsRowSummary,
  formatProfilesRowSummary,
  formatVoiceAsrRowSummary,
  readsAsConnected,
  shouldHighlightConnectionSetup,
  summarizeGatewayHeroStatus,
  summarizeVoiceAsrRow,
} from './settings-summary-model';

test('summarizeGatewayHeroStatus formats Connected with probe latency', () => {
  const now = 1_700_000_060_000;
  const result = summarizeGatewayHeroStatus({
    healthStatus: 'healthy',
    connectionStatus: 'connected',
    signedOut: false,
    workspaceAccess: 'farm',
    hasActiveProfile: true,
    lastSuccessfulProbeAt: now - 15_000,
    lastProbeLatencyMs: 38,
    lastSyncError: null,
    now,
  });

  assert.equal(result.label, 'Connected');
  assert.equal(result.tone, 'ok');
  assert.equal(result.pulsing, true);
  assert.equal(result.subtitle, 'Last proven 15s ago · 38ms');
});

test('a drop too short to mention still reads as connected; a lasting one does not', () => {
  assert.equal(
    readsAsConnected({ connectionStatus: 'disconnected', healthStatus: 'healthy' }),
    true,
  );
  assert.equal(
    readsAsConnected({ connectionStatus: 'disconnected', healthStatus: 'disconnected' }),
    false,
  );
  assert.equal(
    readsAsConnected({ connectionStatus: 'connected', healthStatus: 'socket-up-not-proven' }),
    true,
  );
});

test('summarizeGatewayHeroStatus formats Reconnecting, Offline, and Sign in needed states', () => {
  const reconnecting = summarizeGatewayHeroStatus({
    healthStatus: 'socket-up-not-proven',
    connectionStatus: 'connected',
    signedOut: false,
    workspaceAccess: 'farm',
    hasActiveProfile: true,
    lastSuccessfulProbeAt: null,
    lastProbeLatencyMs: null,
    lastSyncError: null,
  });
  assert.equal(reconnecting.label, 'Reconnecting');
  assert.equal(reconnecting.tone, 'warn');
  assert.equal(reconnecting.pulsing, true);

  const offline = summarizeGatewayHeroStatus({
    healthStatus: 'disconnected',
    connectionStatus: 'disconnected',
    signedOut: false,
    workspaceAccess: 'farm',
    hasActiveProfile: true,
    lastSuccessfulProbeAt: null,
    lastProbeLatencyMs: null,
    lastSyncError: 'Gateway timed out.',
  });
  assert.equal(offline.label, 'Offline');
  assert.equal(offline.tone, 'fail');
  assert.equal(offline.pulsing, false);
  assert.equal(offline.subtitle, 'Gateway timed out.');

  const signedOut = summarizeGatewayHeroStatus({
    healthStatus: 'disconnected',
    connectionStatus: 'disconnected',
    signedOut: true,
    workspaceAccess: 'none',
    hasActiveProfile: true,
    lastSuccessfulProbeAt: null,
    lastProbeLatencyMs: null,
    lastSyncError: null,
  });
  assert.equal(signedOut.label, 'Sign in needed');
  assert.equal(signedOut.tone, 'warn');
  assert.equal(signedOut.pulsing, false);

  const noAccess = summarizeGatewayHeroStatus({
    healthStatus: 'disconnected',
    connectionStatus: 'disconnected',
    signedOut: false,
    workspaceAccess: 'none',
    hasActiveProfile: false,
    lastSuccessfulProbeAt: null,
    lastProbeLatencyMs: null,
    lastSyncError: null,
  });
  assert.equal(noAccess.label, 'Sign in needed');
  assert.equal(noAccess.tone, 'warn');
});

test('shouldHighlightConnectionSetup auto-surfaces inline setup when disconnected, signed out, or access is none', () => {
  assert.equal(
    shouldHighlightConnectionSetup({
      healthStatus: 'healthy',
      connectionStatus: 'connected',
      signedOut: false,
      workspaceAccess: 'farm',
      profileCount: 2,
      hasActiveProfile: true,
    }),
    false,
  );

  assert.equal(
    shouldHighlightConnectionSetup({
      healthStatus: 'healthy',
      connectionStatus: 'connected',
      signedOut: true,
      workspaceAccess: 'farm',
      profileCount: 2,
      hasActiveProfile: true,
    }),
    true,
  );

  assert.equal(
    shouldHighlightConnectionSetup({
      healthStatus: 'connecting',
      connectionStatus: 'connecting',
      signedOut: false,
      workspaceAccess: 'none',
      profileCount: 1,
      hasActiveProfile: true,
    }),
    true,
  );

  assert.equal(
    shouldHighlightConnectionSetup({
      healthStatus: 'disconnected',
      connectionStatus: 'disconnected',
      signedOut: false,
      workspaceAccess: 'farm',
      profileCount: 1,
      hasActiveProfile: true,
    }),
    true,
  );

  assert.equal(
    shouldHighlightConnectionSetup({
      healthStatus: 'connecting',
      connectionStatus: 'connecting',
      signedOut: false,
      workspaceAccess: 'farm',
      profileCount: 0,
      hasActiveProfile: false,
    }),
    true,
  );
});

test('formatProfilesRowSummary formats profile counts and active selection', () => {
  assert.equal(
    formatProfilesRowSummary({
      profileCount: 0,
      activeProfileName: null,
      signedOut: false,
      hasManualUrl: false,
    }),
    'No gateway configured',
  );
  assert.equal(
    formatProfilesRowSummary({
      profileCount: 0,
      activeProfileName: null,
      signedOut: false,
      hasManualUrl: true,
    }),
    'Manual URL',
  );
  assert.equal(
    formatProfilesRowSummary({
      profileCount: 3,
      activeProfileName: 'Tailscale Home',
      signedOut: false,
      hasManualUrl: false,
    }),
    '3 saved · Tailscale Home',
  );
  assert.equal(
    formatProfilesRowSummary({
      profileCount: 2,
      activeProfileName: 'Tailscale Home',
      signedOut: true,
      hasManualUrl: false,
    }),
    '2 saved · Signed out',
  );
});

test('summarizeVoiceAsrRow and formatVoiceAsrRowSummary handle Gateway STT availability and local models', () => {
  assert.deepEqual(
    summarizeVoiceAsrRow({
      engine: 'gateway',
      gatewayVoiceSttReady: false,
      voiceModelName: 'Moonshine Tiny',
      voiceModelStatus: 'not_downloaded',
      voiceRuntimeAvailable: true,
      voiceRuntimePending: false,
    }),
    { label: 'Gateway STT · unavailable', tone: 'warn' },
  );

  assert.deepEqual(
    summarizeVoiceAsrRow({
      engine: 'gateway',
      gatewayVoiceSttReady: true,
      voiceModelName: 'Moonshine Tiny',
      voiceModelStatus: 'not_downloaded',
      voiceRuntimeAvailable: true,
      voiceRuntimePending: false,
    }),
    { label: 'Gateway STT', tone: 'ok' },
  );

  assert.equal(
    formatVoiceAsrRowSummary({
      engine: 'auto',
      gatewayVoiceSttReady: true,
      voiceModelName: 'Moonshine Tiny',
      voiceModelStatus: 'not_downloaded',
      voiceRuntimeAvailable: true,
      voiceRuntimePending: false,
    }),
    'Gateway STT',
  );

  assert.deepEqual(
    summarizeVoiceAsrRow({
      engine: 'device',
      gatewayVoiceSttReady: true,
      voiceModelName: 'Moonshine Tiny',
      voiceModelStatus: 'ready',
      voiceRuntimeAvailable: true,
      voiceRuntimePending: false,
    }),
    { label: 'Ready · Moonshine Tiny', tone: 'ok' },
  );

  assert.deepEqual(
    summarizeVoiceAsrRow({
      engine: 'auto',
      gatewayVoiceSttReady: false,
      voiceModelName: 'Moonshine Tiny',
      voiceModelStatus: 'not_downloaded',
      voiceRuntimeAvailable: true,
      voiceRuntimePending: false,
    }),
    { label: 'Download needed', tone: 'warn' },
  );
});

test('formatDiagnosticsRowSummary reserves Up to date strictly for up-to-date and distinguishes disabled/idle', () => {
  assert.equal(
    formatDiagnosticsRowSummary({ appVersion: '0.15.0', updateStatus: 'downloaded' }),
    'v0.15.0 · Update ready',
  );
  assert.equal(
    formatDiagnosticsRowSummary({ appVersion: 'v0.15.0', updateStatus: 'up-to-date' }),
    'v0.15.0 · Up to date',
  );
  assert.equal(
    formatDiagnosticsRowSummary({ appVersion: '0.15.0', updateStatus: 'idle' }),
    'v0.15.0',
  );
  assert.equal(
    formatDiagnosticsRowSummary({ appVersion: '0.15.0', updateStatus: 'disabled' }),
    'v0.15.0 · OTA off',
  );
  assert.equal(
    formatDiagnosticsRowSummary({ appVersion: '0.15.0', updateStatus: 'checking' }),
    'v0.15.0 · Checking…',
  );
});
