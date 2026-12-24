import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { gatewayNativeOwnerConfigured } from './gateway-native-owner.js';
import { type GatewayInstance, gatewayPlistPath } from './gateway-service.js';
import { fakeLaunchd } from './gateway-service.test-support.js';

test('the owner of another home says nothing about this one', (t) => {
  const { host } = fakeLaunchd(t);
  const root = mkdtempSync(join(tmpdir(), 'native-owner-'));
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  });
  const job = (instance: GatewayInstance, home: string, owner: string) =>
    writeFileSync(
      gatewayPlistPath(host, instance),
      `<key>WorkingDirectory</key><string>${root}</string>
       <key>FARMSLOT_HOME</key><string>${join(root, home)}</string>
       <key>FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID</key><string>${owner}</string>`,
    );
  job('prod', 'prod-home', 'owner');
  job('dev', 'dev-home', '');
  process.env.FARMSLOT_HOME = join(root, 'dev-home');
  // The shell's own value is not what the installed development gateway was started with.
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'from-the-shell';
  assert.equal(gatewayNativeOwnerConfigured(host), false);
  process.env.FARMSLOT_HOME = join(root, 'prod-home');
  assert.equal(gatewayNativeOwnerConfigured(host), true);
});
