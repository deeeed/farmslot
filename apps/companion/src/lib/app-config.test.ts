import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { ConfigContext, ExpoConfig } from 'expo/config';

import createExpoConfig from '../../app.config';

import {
  hashOtaChangeText,
  loadOtaChanges,
  parseChangeFragmentBullets,
} from './load-ota-changes.cjs';

const require = createRequire(import.meta.url);
const noWebSocketRedirects = require('../../plugins/withNoWebSocketRedirects.cjs') as {
  applyNoWebSocketRedirects: (contents: string, language?: string) => string;
};
const androidShareIntent = require('../../plugins/withAndroidShareIntent.cjs') as {
  applyAndroidShareIntent: (manifest: Record<string, unknown>) => Record<string, unknown>;
  SHARE_ACTIONS: string[];
  SHARE_MIME_TYPES: string[];
};

test('Expo config enables the Sherpa ONNX native plugin for on-device ASR builds', () => {
  const config = createExpoConfig({
    config: {
      name: 'FarmDev',
      slug: 'farmslot',
    },
  } as ConfigContext);
  const pluginNames = (config.plugins ?? []).map(getPluginName).filter(Boolean);

  assert.ok(
    pluginNames.includes('@siteed/sherpa-onnx.rn'),
    'Sherpa ONNX plugin must be present so Expo prebuild/EAS applies native packaging config',
  );
});

test('Expo config routes microphone permission through audio-studio for voice mode builds', () => {
  const config = createExpoConfig({
    config: {
      name: 'FarmDev',
      slug: 'farmslot',
    },
  } as ConfigContext);
  const pluginEntries = config.plugins ?? [];
  const audioStudioPlugin = pluginEntries.find(
    (plugin) => Array.isArray(plugin) && plugin[0] === '@siteed/audio-studio',
  );

  assert.ok(
    config.ios?.infoPlist?.NSMicrophoneUsageDescription,
    'iOS builds must explain microphone use before voice recording can prompt',
  );
  assert.ok(
    !config.android?.permissions?.includes('android.permission.RECORD_AUDIO'),
    'Farmslot must let native audio plugins own RECORD_AUDIO instead of duplicating it in app permissions',
  );
  assert.ok(
    Array.isArray(audioStudioPlugin) &&
      typeof audioStudioPlugin[1] === 'object' &&
      audioStudioPlugin[1] != null &&
      'microphonePermission' in audioStudioPlugin[1],
    '@siteed/audio-studio must own RECORD_AUDIO and receive the microphone permission copy during prebuild',
  );
});

test('Expo config keeps audio-studio foreground-only for store builds', () => {
  const config = createExpoConfig({
    config: {
      name: 'FarmDev',
      slug: 'farmslot',
    },
  } as ConfigContext);
  const pluginEntries = config.plugins ?? [];
  const audioStudioPlugin = pluginEntries.find(
    (plugin) => Array.isArray(plugin) && plugin[0] === '@siteed/audio-studio',
  );
  assert.ok(
    Array.isArray(audioStudioPlugin) &&
      typeof audioStudioPlugin[1] === 'object' &&
      audioStudioPlugin[1] != null,
    '@siteed/audio-studio must be configured explicitly',
  );
  assert.equal(audioStudioPlugin[1].enableBackgroundAudio, false);
  assert.equal(audioStudioPlugin[1].enableDeviceDetection, false);
  assert.equal(audioStudioPlugin[1].enableNotifications, false);
  assert.equal(audioStudioPlugin[1].enablePhoneStateHandling, false);
  assert.deepEqual(audioStudioPlugin[1].iosBackgroundModes, {
    useAudio: false,
    useExternalAccessory: false,
    useLocation: false,
    useProcessing: false,
    useVoIP: false,
  });
  assert.ok(
    !pluginEntries.some(
      (plugin) => typeof plugin === 'string' && plugin.includes('withForegroundOnlyAudioStudio'),
    ),
    '@siteed/audio-studio must own foreground-only Android manifest behavior directly',
  );
});

test('Expo config uses the linked EAS project slug', () => {
  const config = createExpoConfig({
    config: { name: 'FarmDev', slug: 'ignored' },
  } as ConfigContext);
  assert.equal(config.slug, 'farmslot-companion');
});

test('Expo config uses script-provided bundle id and scheme for local native launches', () => {
  const previousBundleId = process.env.BUNDLE_ID;
  const previousScheme = process.env.SCHEME;
  process.env.BUNDLE_ID = 'net.siteed.custom.dev';
  process.env.SCHEME = 'farmslot-custom';
  try {
    const config = createExpoConfig({
      config: {
        name: 'FarmDev',
        slug: 'farmslot',
      },
    } as ConfigContext);

    assert.equal(config.android?.package, 'net.siteed.custom.dev');
    assert.equal(config.ios?.bundleIdentifier, 'net.siteed.custom.dev');
    assert.equal(config.scheme, 'farmslot-custom');
  } finally {
    restoreEnv('BUNDLE_ID', previousBundleId);
    restoreEnv('SCHEME', previousScheme);
  }
});

test('Expo config lets isolated launcher gateway settings override local dotenv defaults', () => {
  const previousGatewayUrl = process.env.EXPO_PUBLIC_GATEWAY_URL;
  const previousGatewayToken = process.env.FARMSLOT_REMOTE_GATEWAY_TOKEN;
  process.env.EXPO_PUBLIC_GATEWAY_URL = 'ws://localhost:7801/ws';
  process.env.FARMSLOT_REMOTE_GATEWAY_TOKEN = 'isolated-token';
  try {
    const config = createExpoConfig({
      config: {
        name: 'FarmDev',
        slug: 'farmslot',
      },
    } as ConfigContext);

    assert.equal(config.extra?.gatewayUrl, 'ws://localhost:7801/ws');
    assert.equal(config.extra?.gatewayAuthToken, 'isolated-token');
  } finally {
    restoreEnv('EXPO_PUBLIC_GATEWAY_URL', previousGatewayUrl);
    restoreEnv('FARMSLOT_REMOTE_GATEWAY_TOKEN', previousGatewayToken);
  }
});

test('Expo config uses the Metro port supplied by slot or worktree configuration', () => {
  const previousMetroPort = process.env.METRO_PORT;
  process.env.METRO_PORT = '41234';
  try {
    const config = createExpoConfig({
      config: {
        name: 'FarmDev',
        slug: 'farmslot',
      },
    } as ConfigContext);
    const metroPlugin = (config.plugins ?? []).find(
      (plugin) => Array.isArray(plugin) && plugin[0] === './plugins/withMetroPort.cjs',
    );

    assert.ok(Array.isArray(metroPlugin));
    assert.equal(metroPlugin[1]?.port, 41234);
    assert.equal(config.extra?.metroPort, 41234);
  } finally {
    restoreEnv('METRO_PORT', previousMetroPort);
  }
});

test('Expo config rejects an invalid configured Metro port instead of falling back', () => {
  const previousMetroPort = process.env.METRO_PORT;
  process.env.METRO_PORT = 'not-a-port';
  try {
    assert.throws(
      () =>
        createExpoConfig({
          config: {
            name: 'FarmDev',
            slug: 'farmslot',
          },
        } as ConfigContext),
      /METRO_PORT must be an integer from 1 to 65535/,
    );
  } finally {
    restoreEnv('METRO_PORT', previousMetroPort);
  }
});

test('Expo config rejects a local Farmslot development build without a slot-derived Metro port', () => {
  const previousMetroPort = process.env.METRO_PORT;
  const previousVariant = process.env.APP_VARIANT;
  const previousLocalRuntime = process.env.FARMSLOT_LOCAL_RUNTIME_CONFIG;
  delete process.env.METRO_PORT;
  process.env.APP_VARIANT = 'development';
  process.env.FARMSLOT_LOCAL_RUNTIME_CONFIG = '1';
  try {
    assert.throws(
      () =>
        createExpoConfig({
          config: {
            name: 'FarmDev',
            slug: 'farmslot',
          },
        } as ConfigContext),
      /METRO_PORT must come from the Farmslot slot\/worktree configuration/,
    );
  } finally {
    restoreEnv('METRO_PORT', previousMetroPort);
    restoreEnv('APP_VARIANT', previousVariant);
    restoreEnv('FARMSLOT_LOCAL_RUNTIME_CONFIG', previousLocalRuntime);
  }
});

test('Expo config allows remote EAS development resolution without local slot ports', () => {
  const previousMetroPort = process.env.METRO_PORT;
  const previousVariant = process.env.APP_VARIANT;
  const previousLocalRuntime = process.env.FARMSLOT_LOCAL_RUNTIME_CONFIG;
  delete process.env.METRO_PORT;
  delete process.env.FARMSLOT_LOCAL_RUNTIME_CONFIG;
  process.env.APP_VARIANT = 'development';
  try {
    const config = createExpoConfig({
      config: {
        name: 'FarmDev',
        slug: 'farmslot',
      },
    } as ConfigContext);
    const metroPlugin = (config.plugins ?? []).find(
      (plugin) => Array.isArray(plugin) && plugin[0] === './plugins/withMetroPort.cjs',
    );

    assert.ok(Array.isArray(metroPlugin));
    assert.equal(metroPlugin[1]?.port, undefined);
    assert.equal(config.extra?.metroPort, undefined);
  } finally {
    restoreEnv('METRO_PORT', previousMetroPort);
    restoreEnv('APP_VARIANT', previousVariant);
    restoreEnv('FARMSLOT_LOCAL_RUNTIME_CONFIG', previousLocalRuntime);
  }
});

test('Expo config accepts port 65535 and rejects values above the TCP range', () => {
  const previousMetroPort = process.env.METRO_PORT;
  process.env.METRO_PORT = '65535';
  try {
    assert.doesNotThrow(() =>
      createExpoConfig({
        config: { name: 'FarmDev', slug: 'farmslot' },
      } as ConfigContext),
    );
    process.env.METRO_PORT = '65536';
    assert.throws(
      () =>
        createExpoConfig({
          config: { name: 'FarmDev', slug: 'farmslot' },
        } as ConfigContext),
      /METRO_PORT must be an integer from 1 to 65535/,
    );
  } finally {
    restoreEnv('METRO_PORT', previousMetroPort);
  }
});

test('Expo config disables Android OkHttp WebSocket redirects so wss:// cannot downgrade to ws://', () => {
  const config = createExpoConfig({
    config: { name: 'FarmDev', slug: 'farmslot' },
  } as ConfigContext);
  const pluginNames = (config.plugins ?? []).map(getPluginName).filter(Boolean);
  assert.ok(
    pluginNames.includes('./plugins/withNoWebSocketRedirects.cjs'),
    'withNoWebSocketRedirects plugin must be registered in app.config.ts',
  );
  // Both iOS and Android share the bumped APP_VERSION runtimeVersion (0.13.0+) so fresh native
  // binaries with withNoWebSocketRedirects receive matching OTA updates and pre-0.13.0 binaries do not.
  assert.equal(config.runtimeVersion, config.version);
  assert.equal(config.android?.runtimeVersion, undefined);

  const sampleKotlin = [
    'package net.siteed.farmslot',
    '',
    'import android.app.Application',
    'import com.facebook.react.PackageList',
    '',
    'class MainApplication : Application() {',
    '  val packages = PackageList(this).packages.apply {',
    '  }',
    '  override fun onCreate() {',
    '    super.onCreate()',
    '  }',
    '}',
  ].join('\n');

  const patched = noWebSocketRedirects.applyNoWebSocketRedirects(sampleKotlin, 'kt');
  assert.match(patched, /import com\.facebook\.react\.modules\.websocket\.WebSocketModule/);
  assert.match(patched, /WebSocketModule\.setCustomClientBuilder/);
  assert.match(patched, /builder\.followRedirects\(false\)/);
  assert.match(patched, /builder\.followSslRedirects\(false\)/);
  assert.match(patched, /FarmslotWebSocketSecurity\.redirectsDisabled = true/);
  assert.match(patched, /add\(FarmslotWebSocketSecurityPackage\(\)\)/);
  assert.match(patched, /class FarmslotWebSocketSecurityModule/);
  // Applying twice must be idempotent.
  assert.equal(noWebSocketRedirects.applyNoWebSocketRedirects(patched, 'kt'), patched);
});

test('Expo config configures expo-image-picker without broad Android storage permissions', () => {
  const config = createExpoConfig({
    config: { name: 'FarmDev', slug: 'farmslot' },
  } as ConfigContext);
  const pluginEntries = config.plugins ?? [];
  const imagePickerPlugin = pluginEntries.find(
    (plugin) => Array.isArray(plugin) && plugin[0] === 'expo-image-picker',
  );

  assert.ok(
    config.ios?.infoPlist?.NSPhotoLibraryUsageDescription,
    'iOS builds must explain photo library access before opening the photo picker',
  );
  assert.ok(
    Array.isArray(imagePickerPlugin) &&
      typeof imagePickerPlugin[1] === 'object' &&
      imagePickerPlugin[1] != null &&
      'photosPermission' in imagePickerPlugin[1],
    'expo-image-picker must be configured with photosPermission',
  );
  for (const forbidden of [
    'android.permission.READ_MEDIA_IMAGES',
    'android.permission.READ_MEDIA_VIDEO',
    'android.permission.READ_EXTERNAL_STORAGE',
    'android.permission.WRITE_EXTERNAL_STORAGE',
  ]) {
    assert.ok(
      !config.android?.permissions?.includes(forbidden),
      `Companion must avoid broad Android storage permission ${forbidden}`,
    );
  }
});

test('Expo config registers Android Share Sheet intent filters idempotently', () => {
  const config = createExpoConfig({
    config: { name: 'FarmDev', slug: 'farmslot' },
  } as ConfigContext);
  const pluginNames = (config.plugins ?? []).map(getPluginName).filter(Boolean);
  assert.ok(
    pluginNames.includes('./plugins/withAndroidShareIntent.cjs'),
    'withAndroidShareIntent plugin must be registered in app.config.ts',
  );

  const manifest: Record<string, unknown> = {
    manifest: {
      application: [
        {
          $: { 'android:name': '.MainApplication' },
          activity: [
            {
              $: { 'android:name': '.MainActivity', 'android:launchMode': 'standard' },
              'intent-filter': [
                {
                  action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }],
                  category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }],
                },
              ],
            },
          ],
        },
      ],
    },
  };

  androidShareIntent.applyAndroidShareIntent(manifest);
  const firstSnapshot = JSON.stringify(manifest);

  const app = (
    manifest.manifest as { application: Array<{ activity: Array<Record<string, unknown>> }> }
  ).application[0]!;
  const mainActivity = app.activity[0]!;
  assert.equal((mainActivity.$ as Record<string, string>)['android:launchMode'], 'singleTask');

  const filters = mainActivity['intent-filter'] as Array<{
    action?: Array<{ $: Record<string, string> }>;
    category?: Array<{ $: Record<string, string> }>;
    data?: Array<{ $: Record<string, string> }>;
  }>;

  for (const action of androidShareIntent.SHARE_ACTIONS) {
    const filter = filters.find((item) =>
      item.action?.some((entry) => entry.$['android:name'] === action),
    );
    assert.ok(filter, `Expected intent-filter for ${action}`);
    assert.ok(
      filter.category?.some(
        (entry) => entry.$['android:name'] === 'android.intent.category.DEFAULT',
      ),
    );
    const mimes = (filter.data ?? []).map((entry) => entry.$['android:mimeType']);
    assert.deepEqual(mimes, androidShareIntent.SHARE_MIME_TYPES);
  }

  // Applying a second time must be strictly idempotent.
  androidShareIntent.applyAndroidShareIntent(manifest);
  assert.equal(JSON.stringify(manifest), firstSnapshot);
});

test('Expo config embeds deterministic OTA release notes from .changes fragments in extra', () => {
  const config = createExpoConfig({
    config: { name: 'FarmDev', slug: 'farmslot' },
  } as ConfigContext);

  const otaNotes = config.extra?.otaReleaseNotes as Array<{ id: string; text: string }> | undefined;
  assert.ok(Array.isArray(otaNotes), 'extra.otaReleaseNotes must be an array');
  assert.equal(config.runtimeVersion, config.version);
  for (const item of otaNotes) {
    assert.match(item.id, /^[^/]+\.md:[0-9a-f]{8}$/);
    assert.ok(item.text.length > 0);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-ota-changes-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'b-second.md'),
      '- Second feature line one\n  continued on line two.\n\n- Third bullet.\n',
    );
    fs.writeFileSync(path.join(tmpDir, 'a-first.md'), '- First feature.\n');
    fs.writeFileSync(path.join(tmpDir, 'README.md'), '- Ignored readme bullet.\n');
    fs.writeFileSync(path.join(tmpDir, 'notes.txt'), '- Ignored text file.\n');
    fs.mkdirSync(path.join(tmpDir, 'nested.md'));
    fs.utimesSync(path.join(tmpDir, 'a-first.md'), 2_000, 2_000);
    fs.utimesSync(path.join(tmpDir, 'b-second.md'), 1_000, 1_000);

    const loaded = loadOtaChanges(tmpDir);
    assert.deepEqual(loaded, [
      {
        id: `a-first.md:${hashOtaChangeText('First feature.')}`,
        text: 'First feature.',
      },
      {
        id: `b-second.md:${hashOtaChangeText('Second feature line one continued on line two.')}`,
        text: 'Second feature line one continued on line two.',
      },
      {
        id: `b-second.md:${hashOtaChangeText('Third bullet.')}`,
        text: 'Third bullet.',
      },
    ]);

    assert.deepEqual(
      parseChangeFragmentBullets(
        '- Active-development baseline; add user-facing changes here.\n- Real bullet\n  with wrapped line.\n',
      ),
      ['Real bullet with wrapped line.'],
    );
    assert.deepEqual(loadOtaChanges(path.join(tmpDir, 'missing')), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}

function getPluginName(plugin: NonNullable<ExpoConfig['plugins']>[number]): string | null {
  if (typeof plugin === 'string') return plugin;
  if (Array.isArray(plugin) && typeof plugin[0] === 'string') return plugin[0];
  return null;
}
