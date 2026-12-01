import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));

function workspaceFixture(t, { includeBuilderInSlot = true, includeServices = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'dev-dist-refresh-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const slotScripts = ['scripts/dev.sh', 'scripts/lib/stack-credentials.sh'];
  if (includeBuilderInSlot) {
    slotScripts.push('scripts/build-dist-atomic.mjs', 'scripts/finish-dist-build.mjs');
  }
  for (const relative of slotScripts) {
    mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    copyFileSync(path.join(repo, relative), path.join(root, relative));
  }

  mkdirSync(path.join(root, 'home'), { recursive: true });
  mkdirSync(path.join(root, 'user'), { recursive: true });
  mkdirSync(path.join(root, 'apps/command-center'), { recursive: true });
  writeFileSync(path.join(root, '.env.ports'), 'GATEWAY_PORT=0\nVITE_PORT=0\n');

  const protocolDir = path.join(root, 'packages/protocol');
  mkdirSync(path.join(protocolDir, 'src'), { recursive: true });
  writeFileSync(
    path.join(protocolDir, 'package.json'),
    JSON.stringify(
      {
        name: '@farmslot/protocol',
        version: '0.1.0',
        type: 'module',
        main: 'dist/index.js',
        types: 'dist/index.d.ts',
        exports: {
          '.': {
            types: './dist/index.d.ts',
            import: './dist/index.js',
            default: './dist/index.js',
          },
        },
        scripts: {
          build: 'rm -rf dist && tsc --project tsconfig.json',
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(protocolDir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          declaration: true,
          outDir: 'dist',
          rootDir: 'src',
          strict: true,
        },
        include: ['src/**/*'],
      },
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(protocolDir, 'src/index.ts'),
    'export function isPairingCodeShape(value: string): boolean {\n  return value.length > 0;\n}\n',
  );
  // Seed stale dist/ from an older branch that predates isPairingCodeShape.
  mkdirSync(path.join(protocolDir, 'dist'), { recursive: true });
  writeFileSync(path.join(protocolDir, 'dist/index.js'), 'export const OLD_ONLY = true;\n');

  const credDir = path.join(root, 'packages/credential-store');
  mkdirSync(path.join(credDir, 'src'), { recursive: true });
  writeFileSync(
    path.join(credDir, 'package.json'),
    JSON.stringify(
      {
        name: '@farmslot/credential-store',
        version: '0.1.0',
        type: 'module',
        main: 'dist/index.js',
        types: 'dist/index.d.ts',
        exports: {
          '.': {
            types: './dist/index.d.ts',
            import: './dist/index.js',
            default: './dist/index.js',
          },
        },
        dependencies: {
          '@farmslot/protocol': 'workspace:*',
        },
        scripts: {
          build:
            'rm -rf dist && tsc --project tsconfig.build.json && node ../../scripts/finish-dist-build.mjs',
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(credDir, 'tsconfig.build.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          declaration: true,
          outDir: 'dist',
          rootDir: 'src',
          strict: true,
        },
        include: ['src/**/*'],
      },
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(credDir, 'src/index.ts'),
    [
      "import { isPairingCodeShape } from '@farmslot/protocol';",
      'export class CredentialStoreRuntime {',
      '  isActivated(): boolean {',
      "    return !isPairingCodeShape('ok');",
      '  }',
      '}',
      '',
    ].join('\n'),
  );

  if (includeServices) {
    for (const [dir, name] of [
      ['services/gateway', '@farmslot/gateway'],
      ['services/node', '@farmslot/node'],
    ]) {
      mkdirSync(path.join(root, dir), { recursive: true });
      writeFileSync(path.join(root, dir, 'package.json'), JSON.stringify({ name }, null, 2));
    }
  }

  mkdirSync(path.join(root, 'node_modules/@farmslot'), { recursive: true });
  mkdirSync(path.join(root, 'node_modules/.bin'), { recursive: true });
  symlinkSync(protocolDir, path.join(root, 'node_modules/@farmslot/protocol'), 'dir');
  symlinkSync(credDir, path.join(root, 'node_modules/@farmslot/credential-store'), 'dir');
  symlinkSync(path.join(repo, 'node_modules/tsx'), path.join(root, 'node_modules/tsx'), 'dir');
  symlinkSync(
    path.join(repo, 'node_modules/typescript'),
    path.join(root, 'node_modules/typescript'),
    'dir',
  );
  symlinkSync(
    path.join(repo, 'node_modules/.bin/tsc'),
    path.join(root, 'node_modules/.bin/tsc'),
    'file',
  );

  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  const capture = path.join(root, 'capture.json');
  writeFileSync(
    path.join(bin, 'yarn'),
    '#!/usr/bin/env node\nconst fs=require("node:fs");fs.writeFileSync(process.env.DEV_CAPTURE,JSON.stringify({GATEWAY_HOST:process.env.GATEWAY_HOST??null}));\n',
    { mode: 0o755 },
  );

  const env = {
    ...process.env,
    HOME: path.join(root, 'user'),
    PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
    GATEWAY_PORT: '0',
    VITE_PORT: '0',
    FARMSLOT_SLOT_REPO: root,
    FARMSLOT_HOME: path.join(root, 'home'),
    DEV_CAPTURE: capture,
  };
  delete env.GATEWAY_HOST;
  delete env.FARMSLOT_SKIP_DIST_BUILD;

  return { root, protocolDir, credDir, env, capture };
}

test('scripts/dev.sh refreshes stale workspace dist/ before credential-store probe and skips fresh builds', (t) => {
  const f = workspaceFixture(t);

  const firstOut = execFileSync('bash', [path.join(f.root, 'scripts/dev.sh')], {
    env: f.env,
    encoding: 'utf8',
    timeout: 90_000,
  });
  assert.match(firstOut, /\[build-dist-atomic\] building @farmslot\/protocol/);
  assert.match(firstOut, /\[build-dist-atomic\] building @farmslot\/credential-store/);
  assert.match(
    readFileSync(path.join(f.protocolDir, 'dist/index.js'), 'utf8'),
    /isPairingCodeShape/,
  );
  assert.equal(existsSync(path.join(f.protocolDir, 'dist/.build-hash')), true);
  assert.equal(existsSync(path.join(f.credDir, 'dist/.build-hash')), true);
  assert.deepEqual(JSON.parse(readFileSync(f.capture, 'utf8')), { GATEWAY_HOST: '127.0.0.1' });

  const secondOut = execFileSync('bash', [path.join(f.root, 'scripts/dev.sh')], {
    env: f.env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.match(
    secondOut,
    /\[build-dist-atomic\] @farmslot\/protocol: dist\/ is current, not rebuilt/,
  );
  assert.match(
    secondOut,
    /\[build-dist-atomic\] @farmslot\/credential-store: dist\/ is current, not rebuilt/,
  );
  assert.doesNotMatch(secondOut, /\[build-dist-atomic\] building /);
});

test('scripts/dev.sh respects FARMSLOT_SKIP_DIST_BUILD=1 without rebuilding stale dist/', (t) => {
  const f = workspaceFixture(t);

  assert.throws(
    () =>
      execFileSync('bash', [path.join(f.root, 'scripts/dev.sh')], {
        env: { ...f.env, FARMSLOT_SKIP_DIST_BUILD: '1' },
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 60_000,
      }),
    (error) => {
      assert.match(String(error.stderr), /isPairingCodeShape/);
      return true;
    },
  );
  assert.equal(existsSync(f.capture), false);
});

test('support-bundle scripts/dev.sh falls back to DEV_FRAMEWORK_ROOT build-dist-atomic.mjs', (t) => {
  const f = workspaceFixture(t, { includeBuilderInSlot: false });
  const support = mkdtempSync(path.join(tmpdir(), 'dev-dist-support-'));
  t.after(() => rmSync(support, { recursive: true, force: true }));

  for (const relative of [
    'scripts/dev.sh',
    'scripts/lib/stack-credentials.sh',
    'scripts/build-dist-atomic.mjs',
    'scripts/finish-dist-build.mjs',
  ]) {
    mkdirSync(path.dirname(path.join(support, relative)), { recursive: true });
    copyFileSync(path.join(repo, relative), path.join(support, relative));
  }

  const out = execFileSync('bash', [path.join(support, 'scripts/dev.sh')], {
    env: f.env,
    encoding: 'utf8',
    timeout: 90_000,
  });
  assert.match(out, /\[build-dist-atomic\] building @farmslot\/protocol/);
  assert.match(
    readFileSync(path.join(f.protocolDir, 'dist/index.js'), 'utf8'),
    /isPairingCodeShape/,
  );
  assert.deepEqual(JSON.parse(readFileSync(f.capture, 'utf8')), { GATEWAY_HOST: '127.0.0.1' });
});

test('scripts/dev.sh passes credential-store, gateway, and node targets when present', (t) => {
  const f = workspaceFixture(t, { includeServices: true });
  const argsFile = path.join(f.root, 'builder-args.json');
  writeFileSync(
    path.join(f.root, 'scripts/build-dist-atomic.mjs'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\n`,
  );
  // Bypass the live credential-store import since the stub builder does not compile protocol.
  // GATEWAY_HOST is cleared from inherited env by stack-credentials.sh and loaded from .env.ports.
  writeFileSync(
    path.join(f.root, '.env.ports'),
    'GATEWAY_PORT=0\nVITE_PORT=0\nGATEWAY_HOST=127.0.0.1\n',
  );

  execFileSync('bash', [path.join(f.root, 'scripts/dev.sh')], {
    env: f.env,
    stdio: 'pipe',
    timeout: 60_000,
  });
  assert.deepEqual(JSON.parse(readFileSync(argsFile, 'utf8')), [
    f.root,
    '@farmslot/credential-store',
    '@farmslot/gateway',
    '@farmslot/node',
  ]);
});
