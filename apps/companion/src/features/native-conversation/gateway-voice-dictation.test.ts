import assert from 'node:assert/strict';
import test from 'node:test';

import type { GatewayVoiceSttCapability } from '@farmslot/protocol';

import {
  buildGatewayDictationRecordingConfig,
  extractRecordedAudioAsset,
  formatGatewayVoiceSttStatus,
  GATEWAY_DICTATION_COMPRESSED_BITRATE,
  gatewayVoiceTranscribeUrl,
  inferAudioMimeTypeFromUri,
  normalizeVoiceDictationEngine,
  resolveEffectiveVoiceDictationEngine,
  transcribeAudioViaGateway,
} from './gateway-voice-dictation';

const ENABLED_GATEWAY_STT: GatewayVoiceSttCapability = {
  enabled: true,
  maxDurationSec: 90,
  maxBytes: 2 * 1024 * 1024,
  acceptedMimeTypes: ['audio/mp4', 'audio/aac', 'audio/webm'],
  provider: 'openai-compatible',
};

test('normalizeVoiceDictationEngine defaults unknown values to auto', () => {
  assert.equal(normalizeVoiceDictationEngine(null), 'auto');
  assert.equal(normalizeVoiceDictationEngine(undefined), 'auto');
  assert.equal(normalizeVoiceDictationEngine('weird'), 'auto');
  assert.equal(normalizeVoiceDictationEngine('gateway'), 'gateway');
  assert.equal(normalizeVoiceDictationEngine('device'), 'device');
  assert.equal(normalizeVoiceDictationEngine('auto'), 'auto');
});

test('resolveEffectiveVoiceDictationEngine handles auto, gateway, and device modes', () => {
  // Auto + connected + enabled -> gateway
  assert.deepEqual(
    resolveEffectiveVoiceDictationEngine({
      preference: 'auto',
      connected: true,
      gatewayVoiceStt: ENABLED_GATEWAY_STT,
    }),
    { mode: 'gateway', unavailableReason: null },
  );

  // Auto + offline -> seamless device fallback
  assert.deepEqual(
    resolveEffectiveVoiceDictationEngine({
      preference: 'auto',
      connected: false,
      gatewayVoiceStt: ENABLED_GATEWAY_STT,
    }),
    { mode: 'device', unavailableReason: null },
  );

  // Auto + gateway disabled -> seamless device fallback
  assert.deepEqual(
    resolveEffectiveVoiceDictationEngine({
      preference: 'auto',
      connected: true,
      gatewayVoiceStt: { ...ENABLED_GATEWAY_STT, enabled: false },
    }),
    { mode: 'device', unavailableReason: null },
  );

  // Explicit device -> always device even when gateway is enabled
  assert.deepEqual(
    resolveEffectiveVoiceDictationEngine({
      preference: 'device',
      connected: true,
      gatewayVoiceStt: ENABLED_GATEWAY_STT,
    }),
    { mode: 'device', unavailableReason: null },
  );

  // Explicit gateway + offline -> reports clear unavailable reason
  const gatewayOffline = resolveEffectiveVoiceDictationEngine({
    preference: 'gateway',
    connected: false,
    gatewayVoiceStt: null,
  });
  assert.equal(gatewayOffline.mode, 'gateway');
  assert.match(gatewayOffline.unavailableReason ?? '', /active gateway connection/i);

  // Explicit gateway + disabled -> reports clear unavailable reason
  const gatewayDisabled = resolveEffectiveVoiceDictationEngine({
    preference: 'gateway',
    connected: true,
    gatewayVoiceStt: { ...ENABLED_GATEWAY_STT, enabled: false },
  });
  assert.equal(gatewayDisabled.mode, 'gateway');
  assert.match(gatewayDisabled.unavailableReason ?? '', /FARMSLOT_VOICE_STT_ENABLED=1/);
});

test('buildGatewayDictationRecordingConfig uses compressed-only AAC 32kbps without primary WAV', () => {
  const config = buildGatewayDictationRecordingConfig({
    filename: 'farmslot-voice-dictation-100-1',
    maxDurationSec: 90,
  });
  assert.equal(config.output.primary.enabled, false);
  assert.equal(config.output.compressed.enabled, true);
  assert.equal(config.output.compressed.format, 'aac');
  assert.equal(config.output.compressed.bitrate, GATEWAY_DICTATION_COMPRESSED_BITRATE);
  assert.equal(config.maxDurationMs, 90_000);
  assert.equal(config.autoStopOnMaxDuration, true);
});

test('gatewayVoiceTranscribeUrl derives HTTP endpoint from ws/wss gateway URLs', () => {
  assert.equal(
    gatewayVoiceTranscribeUrl('ws://192.168.1.10:7777/ws'),
    'http://192.168.1.10:7777/api/voice/transcribe',
  );
  assert.equal(
    gatewayVoiceTranscribeUrl('wss://farm.example.com/ws/'),
    'https://farm.example.com/api/voice/transcribe',
  );
  assert.equal(
    gatewayVoiceTranscribeUrl('https://farm.example.com'),
    'https://farm.example.com/api/voice/transcribe',
  );
  assert.equal(gatewayVoiceTranscribeUrl(''), null);
});

test('extractRecordedAudioAsset prefers compressedFileUri and infers MIME type', () => {
  const compressed = extractRecordedAudioAsset({
    fileUri: 'file:///tmp/unused.wav',
    compression: {
      compressedFileUri: 'file:///tmp/clip.m4a',
      mimeType: 'audio/aac',
      size: 12_345,
    },
  });
  assert.deepEqual(compressed, {
    fileUri: 'file:///tmp/clip.m4a',
    mimeType: 'audio/mp4',
    sizeBytes: 12_345,
  });

  assert.equal(inferAudioMimeTypeFromUri('file:///tmp/a.aac'), 'audio/aac');
  assert.equal(inferAudioMimeTypeFromUri('file:///tmp/a.opus'), 'audio/ogg');
  assert.equal(inferAudioMimeTypeFromUri('file:///tmp/a.m4a'), 'audio/mp4');
});

test('transcribeAudioViaGateway uploads compressed file with bearer auth and returns transcript', async () => {
  let capturedUrl = '';
  let capturedUri = '';
  let capturedHeaders: Record<string, string> = {};

  const outcome = await transcribeAudioViaGateway({
    recording: {
      compression: {
        compressedFileUri: 'file:///docs/farmslot-voice-dictation-1-1.m4a',
        mimeType: 'audio/mp4',
        size: 8_192,
      },
    },
    gatewayWsUrl: 'wss://gw.example.test/ws',
    authHeaders: { Authorization: 'Bearer fs_secret_token' },
    capability: ENABLED_GATEWAY_STT,
    uploadBinary: async (url, fileUri, headers) => {
      capturedUrl = url;
      capturedUri = fileUri;
      capturedHeaders = headers;
      return {
        status: 200,
        body: JSON.stringify({
          text: 'open the latest pull request',
          latencyMs: 210,
          provider: 'openai-compatible',
        }),
      };
    },
  });

  assert.equal(outcome.status, 'transcript_ready');
  assert.equal(outcome.transcript, 'open the latest pull request');
  assert.equal(capturedUrl, 'https://gw.example.test/api/voice/transcribe');
  assert.equal(capturedUri, 'file:///docs/farmslot-voice-dictation-1-1.m4a');
  assert.equal(capturedHeaders.Authorization, 'Bearer fs_secret_token');
  assert.equal(capturedHeaders['Content-Type'], 'audio/mp4');
});

test('transcribeAudioViaGateway rejects oversized clip before upload and surfaces gateway HTTP errors', async () => {
  let uploadCalled = false;
  const tooBig = await transcribeAudioViaGateway({
    recording: {
      compression: {
        compressedFileUri: 'file:///docs/clip.m4a',
        mimeType: 'audio/mp4',
        size: 5 * 1024 * 1024,
      },
    },
    gatewayWsUrl: 'http://127.0.0.1:7777/ws',
    capability: { ...ENABLED_GATEWAY_STT, maxBytes: 1024 * 1024 },
    uploadBinary: async () => {
      uploadCalled = true;
      return { status: 200, body: '{}' };
    },
  });
  assert.equal(tooBig.status, 'error');
  assert.equal(uploadCalled, false);
  assert.match(tooBig.message, /1\.0 MB/);

  const serverErr = await transcribeAudioViaGateway({
    recording: {
      compression: {
        compressedFileUri: 'file:///docs/clip.m4a',
        mimeType: 'audio/mp4',
        size: 4096,
      },
    },
    gatewayWsUrl: 'http://127.0.0.1:7777/ws',
    capability: ENABLED_GATEWAY_STT,
    uploadBinary: async () => ({
      status: 503,
      body: JSON.stringify({ error: 'VOICE_STT_DISABLED', message: 'Disabled on server.' }),
    }),
  });
  assert.equal(serverErr.status, 'error');
  assert.equal(serverErr.message, 'Disabled on server.');
});

test('formatGatewayVoiceSttStatus reports clear status labels for settings', () => {
  assert.equal(
    formatGatewayVoiceSttStatus({ connected: false, gatewayVoiceStt: ENABLED_GATEWAY_STT }).ready,
    false,
  );
  assert.equal(
    formatGatewayVoiceSttStatus({ connected: true, gatewayVoiceStt: ENABLED_GATEWAY_STT }).ready,
    true,
  );
  assert.equal(
    formatGatewayVoiceSttStatus({
      connected: true,
      gatewayVoiceStt: { ...ENABLED_GATEWAY_STT, enabled: false },
    }).ready,
    false,
  );
});
