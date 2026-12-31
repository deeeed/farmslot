import assert from 'node:assert/strict';
import test from 'node:test';

import { renderCapabilityManifest } from './manifest.js';

test('the driver manifest names only the profile’s apps and tools', () => {
  const manifest = renderCapabilityManifest({
    bundleIds: ['com.example.app'],
    executables: ['/work/My "App".app/Contents/MacOS/App'],
    tools: ['launch_app', 'click', 'kill_app'],
    expiresAfterMs: 900_000,
    idleTimeoutMs: 90_500,
  });
  assert.equal(
    manifest,
    `version: 3
expires_after: "900s"
idle_timeout: "91s"
allow:
  tools: ["start_session", "end_session", "check_permissions", "launch_app", "click"]
resources:
  apps:
    - bundle_id: "com.example.app"
      launch: true
      windows: all
    - executable: "/work/My \\"App\\".app/Contents/MacOS/App"
      launch: true
      windows: all
  desktop:
    display: false
`,
  );
});
