import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseBaseline, RULES, scanFileForBoundaryViolations } from './check-layer-boundaries.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./check-layer-boundaries.mjs', import.meta.url));

function runScript(rootDir, extraArgs = []) {
  return spawnSync(process.execPath, [SCRIPT_PATH, '--root', rootDir, ...extraArgs], {
    encoding: 'utf8',
  });
}

test('AST scanner enforces all 4 layer-boundary rules without false positives', () => {
  const gatewayFindings = scanFileForBoundaryViolations(
    'services/gateway/src/run-engine/demo.ts',
    `
// import { x } from '../methods/run.js';
const doc = "../methods/slot.js";
import { ok } from './sibling.js';
import { bad1 } from '../methods/run.js';
export { bad2 } from '../methods/slot/shared.js';
type Bad3 = import('../methods/dispatch.js').DispatchResult;
async function load() {
  const mod = await import('../methods/pr.js');
  const alias = await import('@farmslot/gateway/src/methods/fleet.js');
  return [ok, bad1, mod, alias];
}
`,
  );
  assert.equal(gatewayFindings.length, 5);
  assert.ok(gatewayFindings.every((f) => f.rule === RULES.GATEWAY_DOMAIN_NO_METHODS));

  for (const domainFile of [
    'services/gateway/src/dispatch/demo.ts',
    'services/gateway/src/prepare/demo.ts',
    'services/gateway/src/runtime-capabilities/demo.ts',
  ]) {
    const domainFindings = scanFileForBoundaryViolations(
      domainFile,
      "import { bad } from '../methods/slot.js';\nexport const x = bad;\n",
    );
    assert.equal(domainFindings.length, 1, `expected violation for ${domainFile}`);
    assert.equal(domainFindings[0].rule, RULES.GATEWAY_DOMAIN_NO_METHODS);
  }

  const companionFindings = scanFileForBoundaryViolations(
    'apps/companion/src/app/(tabs)/demo.tsx',
    `
// '@react-native-async-storage/async-storage'
import AsyncStorage from '@react-native-async-storage/async-storage';
import { savePref } from '../../features/settings/settings-storage';
export const x = [AsyncStorage, savePref];
`,
  );
  assert.equal(companionFindings.length, 1);
  assert.equal(companionFindings[0].rule, RULES.COMPANION_ROUTE_NO_ASYNC_STORAGE);

  const ccFindings = scanFileForBoundaryViolations(
    'apps/command-center/ui/src/components/demo/panel.ts',
    `
// localStorage.setItem('a', 'b'); location.hash = '#foo';
const msg = "localStorage and window.location.hash = '#bar'";
const obj = { localStorage: 'prop-name-ok' };
const propOk = obj.localStorage;
if (typeof localStorage === 'undefined') {}
const readHashOk = location.hash === '#runs';
const a = localStorage.getItem('k');
window.localStorage.setItem('k', 'v');
globalThis['localStorage'].removeItem('k');
const { localStorage: ls } = window;
location.hash = '#runs';
window.location.hash += '&x=1';
`,
  );
  assert.deepEqual(
    ccFindings.map((f) => f.detail),
    [
      'localStorage',
      'localStorage',
      'localStorage',
      'localStorage',
      'location.hash=',
      'location.hash=',
    ],
  );
  assert.ok(ccFindings.every((f) => f.rule === RULES.CC_COMPONENT_NO_BROWSER_GLOBALS));

  const protocolFindings = scanFileForBoundaryViolations(
    'packages/protocol/src/demo.ts',
    `
import { ok } from './other.js';
import type { Event } from 'node:events';
import React from 'react';
import { View } from 'react-native';
import { html } from 'lit';
import * as FS from 'expo-file-system';
import { gw } from '@farmslot/gateway';
import { app } from '../../../apps/companion/src/app/index.js';
export const keep = [ok, React, View, html, FS, gw, app];
`,
  );
  assert.equal(protocolFindings.length, 6);
  assert.ok(protocolFindings.every((f) => f.rule === RULES.PROTOCOL_PURE));
});

test('parseBaseline rejects any attempt to exempt protocol-pure-no-ui-or-services', () => {
  assert.throws(
    () =>
      parseBaseline(
        JSON.stringify({
          version: 1,
          entries: {
            'protocol-pure-no-ui-or-services:packages/protocol/src/bad.ts:react': 1,
          },
        }),
        'baseline.json',
      ),
    /does not allow baseline exemptions/,
  );
});

test('CLI freezes legacy violations, blocks new/grown violations, flags stale/shrunk under --strict-stale, and hard-fails protocol violations', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'layer-boundaries-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(path.join(dir, 'services/gateway/src/run-engine'), { recursive: true });
  mkdirSync(path.join(dir, 'apps/companion/src/app/(tabs)'), { recursive: true });
  mkdirSync(path.join(dir, 'apps/command-center/ui/src/components/demo'), { recursive: true });
  mkdirSync(path.join(dir, 'packages/protocol/src'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts/quality'), { recursive: true });

  writeFileSync(
    path.join(dir, 'services/gateway/src/run-engine/legacy.ts'),
    "import { runStep } from '../methods/run.js';\nexport const x = runStep;\n",
  );
  writeFileSync(
    path.join(dir, 'services/gateway/src/run-engine/legacy.test.ts'),
    "import { runStep } from '../methods/run.js';\nexport const ignored = runStep;\n",
  );
  writeFileSync(
    path.join(dir, 'apps/command-center/ui/src/components/demo/legacy.ts'),
    "export const v1 = localStorage.getItem('a');\nexport const v2 = localStorage.getItem('b');\n",
  );
  writeFileSync(path.join(dir, 'packages/protocol/src/pure.ts'), 'export const OK = 1;\n');

  // Generate baseline and verify clean pass
  const writeRes = runScript(dir, ['--write-baseline']);
  assert.equal(writeRes.status, 0, writeRes.stderr + writeRes.stdout);
  const cleanRes = runScript(dir, ['--strict-stale']);
  assert.equal(cleanRes.status, 0, cleanRes.stderr + cleanRes.stdout);

  // Adding a new Companion route AsyncStorage import fails
  writeFileSync(
    path.join(dir, 'apps/companion/src/app/(tabs)/new-tab.tsx'),
    "import AsyncStorage from '@react-native-async-storage/async-storage';\nexport default AsyncStorage;\n",
  );
  const newFail = runScript(dir);
  assert.equal(newFail.status, 1, 'new boundary violation must fail');
  assert.match(newFail.stderr, /companion-route-no-async-storage/);
  rmSync(path.join(dir, 'apps/companion/src/app/(tabs)/new-tab.tsx'));

  // Growing an existing legacy file fails
  writeFileSync(
    path.join(dir, 'apps/command-center/ui/src/components/demo/legacy.ts'),
    "export const v1 = localStorage.getItem('a');\nexport const v2 = localStorage.getItem('b');\nexport const v3 = localStorage.getItem('c');\n",
  );
  const growFail = runScript(dir);
  assert.equal(growFail.status, 1, 'grown legacy violation must fail');
  assert.match(growFail.stderr, /count 3 > baseline 2/);

  // Shrinking passes by default and fails under --strict-stale
  writeFileSync(
    path.join(dir, 'apps/command-center/ui/src/components/demo/legacy.ts'),
    "export const v1 = localStorage.getItem('a');\n",
  );
  const shrinkPass = runScript(dir);
  assert.equal(shrinkPass.status, 0, shrinkPass.stderr + shrinkPass.stdout);
  assert.match(shrinkPass.stderr, /shrunk:/);
  const strictFail = runScript(dir, ['--strict-stale']);
  assert.equal(strictFail.status, 1, '--strict-stale must fail when baseline shrinks');

  // Restore legacy file, then test protocol hard-fail (cannot be baselined!)
  writeFileSync(
    path.join(dir, 'apps/command-center/ui/src/components/demo/legacy.ts'),
    "export const v1 = localStorage.getItem('a');\nexport const v2 = localStorage.getItem('b');\n",
  );
  writeFileSync(
    path.join(dir, 'packages/protocol/src/bad.ts'),
    "import React from 'react';\nexport const bad = React;\n",
  );
  const protoFail = runScript(dir);
  assert.equal(protoFail.status, 1, 'protocol UI import must hard fail');
  assert.match(protoFail.stderr, /HARD protocol-pure-no-ui-or-services/);
  const baselineBefore = readFileSync(
    path.join(dir, 'scripts/quality/layer-boundaries-baseline.json'),
    'utf8',
  );
  const refuseBaseline = runScript(dir, ['--write-baseline']);
  assert.equal(refuseBaseline.status, 1, '--write-baseline must refuse hard-fail rules');
  assert.equal(
    readFileSync(path.join(dir, 'scripts/quality/layer-boundaries-baseline.json'), 'utf8'),
    baselineBefore,
  );
});
