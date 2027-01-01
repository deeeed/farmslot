import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildUiAtomic, uiBuildState } from '../build-ui-atomic.mjs';

// Stands in for Vite: writes the app's source into --outDir after `.during` (if any) ran, or fails.
const FAKE_VITE = `const fs=require('fs'),path=require('path');
const out=process.argv[process.argv.indexOf('--outDir')+1];
fs.mkdirSync(out);
fs.writeFileSync(path.join(out,'partial'),'');
fs.writeFileSync('../seen',JSON.stringify({live:fs.existsSync('dist/index.html')&&fs.readFileSync('dist/index.html','utf8'),env:['FARMSLOT_CC_BASE','VITE_FARMSLOT_GATEWAY_URL','GATEWAY_HOST','FARMSLOT_BUILD_MAX_OLD_SPACE_MB'].filter((name)=>name in process.env),nodeOptions:process.env.NODE_OPTIONS??null}));
if(fs.existsSync('../during.cjs'))require(path.resolve('../during.cjs'));
if(fs.existsSync('../fails'))process.exit(1);
fs.writeFileSync(path.join(out,'index.html'),fs.readFileSync('src/main.ts','utf8'));`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-ui-atomic-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (relative, content) => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), content);
  };
  const ui = path.join(root, 'apps/command-center/ui');
  const manifest = (name, dependencies = {}) => JSON.stringify({ name, dependencies });
  write('node_modules/vite/package.json', '{"bin":{"vite":"vite.cjs"}}');
  write('node_modules/vite/vite.cjs', FAKE_VITE);
  write(
    'apps/command-center/ui/package.json',
    manifest('@farmslot/command-center-ui', { '@farmslot/theme': 'workspace:*' }),
  );
  write('apps/command-center/ui/src/main.ts', 'one');
  write('packages/theme/package.json', manifest('@farmslot/theme', { '@farmslot/base': '*' }));
  write('packages/theme/src/index.ts', '');
  write('packages/base/package.json', manifest('@farmslot/base'));
  write('packages/base/src/index.ts', '');
  const build = (options) => buildUiAtomic(root, { log: () => {}, ...options });
  const index = () => fs.readFileSync(path.join(ui, 'dist/index.html'), 'utf8');
  const seen = () => JSON.parse(fs.readFileSync(path.join(ui, '../seen'), 'utf8'));
  const leftovers = () => fs.readdirSync(ui).filter((name) => name.startsWith('.dist-'));
  return { root, ui, write, index, seen, leftovers, build };
}

test('build-ui-atomic builds a missing UI, then rebuilds only when an input changes', async (t) => {
  const f = fixture(t);
  assert.equal(uiBuildState(f.root), 'missing');
  assert.equal(await f.build(), true);
  assert.equal(f.index(), 'one');
  assert.match(fs.readFileSync(path.join(f.ui, 'dist/.build-hash'), 'utf8'), /^[0-9a-f]{64}\n$/);
  assert.equal(uiBuildState(f.root), 'current');
  assert.equal(await f.build(), false);
  // A checkout that rewrites the same content leaves it current.
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(f.ui, 'src/main.ts'), later, later);
  assert.equal(await f.build(), false);

  for (const [file, content] of [
    ['apps/command-center/ui/src/main.ts', 'two'],
    ['apps/command-center/ui/index.html', '<html>'],
    ['packages/theme/src/index.ts', 'edited'],
    ['packages/base/src/index.ts', 'a dependency of a dependency'],
    ['yarn.lock', 'upgraded'],
  ]) {
    f.write(file, content);
    assert.equal(uiBuildState(f.root), 'stale', file);
    assert.equal(await f.build(), true, file);
    assert.equal(uiBuildState(f.root), 'current', file);
  }
  assert.equal(f.index(), 'two');
  assert.equal(await f.build({ force: true }), true);
  assert.deepEqual(f.leftovers(), []);
});

test('build-ui-atomic keeps the old UI in place until the new one is complete', async (t) => {
  const f = fixture(t);
  await f.build();
  f.write('apps/command-center/ui/src/main.ts', 'two');
  await f.build();
  assert.equal(f.seen().live, 'one', 'the old UI was served while the new one was built');
  assert.equal(f.index(), 'two');
});

test('build-ui-atomic leaves the UI as it was when a build fails or its inputs change meanwhile', async (t) => {
  const f = fixture(t);
  await f.build();
  f.write('apps/command-center/ui/src/main.ts', 'two');
  f.write('apps/command-center/fails', '');
  await assert.rejects(f.build(), /build failed; its dist\/ is unchanged/);
  assert.equal(f.index(), 'one');
  assert.deepEqual(f.leftovers(), []);

  fs.rmSync(path.join(f.root, 'apps/command-center/fails'));
  f.write('apps/command-center/during.cjs', "require('fs').writeFileSync('src/main.ts','three')");
  await assert.rejects(f.build(), /inputs changed while it built/);
  assert.equal(f.index(), 'one');
  assert.deepEqual(f.leftovers(), []);
  assert.equal(uiBuildState(f.root), 'stale');
});

test('build-ui-atomic replaces a build without a receipt, and bakes nothing in from the calling shell', async (t) => {
  const f = fixture(t);
  // What a plain `vite build` leaves: newer than its sources, but for any base path.
  f.write('apps/command-center/ui/dist/index.html', 'hosted');
  assert.equal(uiBuildState(f.root), 'current');
  for (const [name, value] of [
    ['FARMSLOT_CC_BASE', '/cc/'],
    ['VITE_FARMSLOT_GATEWAY_URL', 'ws://elsewhere'],
    ['GATEWAY_HOST', 'elsewhere'],
  ]) {
    const saved = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    });
  }
  assert.equal(await f.build(), true);
  assert.equal(f.index(), 'one');
  assert.deepEqual(f.seen().env, []);
  f.write('apps/command-center/ui/.env', 'VITE_FARMSLOT_GATEWAY_URL=ws://kept');
  assert.equal(uiBuildState(f.root), 'stale', 'a setting in .env is an input');
});

test('build-ui-atomic upgrades low inherited heap limits and honors FARMSLOT_BUILD_MAX_OLD_SPACE_MB without leaking it', async (t) => {
  const f = fixture(t);
  const savedNodeOptions = process.env.NODE_OPTIONS;
  const savedOverride = process.env.FARMSLOT_BUILD_MAX_OLD_SPACE_MB;
  t.after(() => {
    if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = savedNodeOptions;
    if (savedOverride === undefined) delete process.env.FARMSLOT_BUILD_MAX_OLD_SPACE_MB;
    else process.env.FARMSLOT_BUILD_MAX_OLD_SPACE_MB = savedOverride;
  });

  process.env.NODE_OPTIONS = '--max-old-space-size=2048';
  delete process.env.FARMSLOT_BUILD_MAX_OLD_SPACE_MB;
  assert.equal(await f.build({ force: true }), true);
  assert.equal(f.seen().nodeOptions, '--max-old-space-size=3072');
  assert.deepEqual(f.seen().env, []);

  process.env.FARMSLOT_BUILD_MAX_OLD_SPACE_MB = '3584';
  assert.equal(await f.build({ force: true }), true);
  assert.equal(f.seen().nodeOptions, '--max-old-space-size=3584');
  assert.deepEqual(f.seen().env, []);
});
