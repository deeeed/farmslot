import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import signMac from '../build/sign-mac.cjs';
import { stageCaptureHelper } from '../scripts/stage-capture-helper.mjs';
import { bundledHelperPath, verifyBundle } from '../scripts/verify-bundle.mjs';

const require = createRequire(import.meta.url);
const { build } = require('../package.json');

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'farmslot-bundle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('every app profile bundles the helper and the capture usage texts', () => {
  for (const config of [
    build,
    require('../build/development.cjs'),
    require('../build/validation.cjs'),
  ]) {
    assert.deepEqual(config.extraFiles, [
      { from: 'staged-helpers/capture-helper', to: 'Helpers/capture-helper' },
    ]);
    assert.ok(config.mac.extendInfo.NSScreenCaptureDescription);
    assert.ok(config.mac.extendInfo.NSAccessibilityUsageDescription);
  }
});

test('signing changes the options of the helper only', () => {
  const app = '/x/Farmslot.app';
  const base = { entitlements: 'app.plist', hardenedRuntime: true, additionalArguments: ['--a'] };
  const { optionsForFile } = signMac.withHelperOptions({ app, optionsForFile: () => base });
  assert.equal(optionsForFile(app), base);
  assert.equal(optionsForFile(`${app}/Contents/Frameworks/capture-helper`), base);
  assert.deepEqual(optionsForFile(bundledHelperPath(app)), {
    entitlements: [],
    hardenedRuntime: true,
    additionalArguments: ['--a', '--identifier', 'io.farmslot.capture-helper'],
  });
});

test('staging builds the helper, makes it executable for everyone and signs it ad-hoc', (t) => {
  const root = tempDir(t);
  const products = join(root, 'products');
  mkdirSync(products);
  writeFileSync(join(products, 'capture-helper'), 'built', { mode: 0o700 });
  const calls = [];
  const run = (command, args, options) => {
    calls.push({ command, args, options });
    return args.includes('--show-bin-path') ? `${products}\n` : '';
  };
  const staged = stageCaptureHelper(join(root, 'apps/desktop'), run);
  assert.equal(staged, join(root, 'apps/desktop/staged-helpers/capture-helper'));
  assert.equal(statSync(staged).mode & 0o777, 0o755);
  assert.deepEqual(
    calls.map(({ command }) => command),
    ['swift', 'swift', 'bash'],
  );
  assert.equal(calls[0].options.cwd, join(root, 'packages/capture-helper'));
  assert.equal(calls[2].args.at(-1), staged);
  assert.equal(calls[2].options.env.CAPTURE_HELPER_CODESIGN_IDENTITY, '-');
});

test('a package without a usable helper or usage texts is refused', (t) => {
  const app = join(tempDir(t), 'Farmslot.app');
  const helper = bundledHelperPath(app);
  const run = (command) => (command === helper ? '{"version":"2.2.0"}' : 'Why Farmslot asks\n');
  assert.throws(() => verifyBundle(app, run), /ENOENT/);
  mkdirSync(dirname(helper), { recursive: true });
  writeFileSync(helper, '');
  chmodSync(helper, 0o700);
  assert.throws(() => verifyBundle(app, run), /mode 700, expected 755/);
  chmodSync(helper, 0o755);
  assert.equal(verifyBundle(app, run), '2.2.0');
  assert.throws(() => verifyBundle(app, () => '{}'), /did not print its version/);
  const noTexts = (command, args) => (command === helper ? run(command, args) : '\n');
  assert.throws(() => verifyBundle(app, noTexts), /empty NSScreenCaptureDescription/);
});
