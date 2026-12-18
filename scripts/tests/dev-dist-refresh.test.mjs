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
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveDevDistTargets } from '../refresh-dev-dist.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));

function writeTsPackage(
  dir,
  { name, deps = {}, src, buildScript, tsconfigName = 'tsconfig.json' },
) {
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  const pkg = {
    name,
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
    ...(Object.keys(deps).length > 0 ? { dependencies: deps } : {}),
    ...(buildScript !== undefined ? { scripts: { build: buildScript } } : {}),
  };
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  writeFileSync(
    path.join(dir, tsconfigName),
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
  writeFileSync(path.join(dir, 'src/index.ts'), src);
}

function workspaceFixture(t, { includeHelpersInSlot = true, includeServices = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'dev-dist-refresh-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const slotScripts = ['scripts/dev.sh', 'scripts/lib/stack-credentials.sh'];
  if (includeHelpersInSlot) {
    slotScripts.push(
      'scripts/refresh-dev-dist.mjs',
      'scripts/build-dist-atomic.mjs',
      'scripts/finish-dist-build.mjs',
      'scripts/build-meta.mjs',
    );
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
  writeTsPackage(protocolDir, {
    name: '@farmslot/protocol',
    buildScript: 'rm -rf dist && tsc --project tsconfig.json',
    src: 'export function isPairingCodeShape(value: string): boolean {\n  return value.length > 0;\n}\n',
  });
  // Seed stale dist/ from an older branch that predates isPairingCodeShape.
  mkdirSync(path.join(protocolDir, 'dist'), { recursive: true });
  writeFileSync(path.join(protocolDir, 'dist/index.js'), 'export const OLD_ONLY = true;\n');

  const credDir = path.join(root, 'packages/credential-store');
  writeTsPackage(credDir, {
    name: '@farmslot/credential-store',
    deps: { '@farmslot/protocol': 'workspace:*' },
    buildScript:
      'rm -rf dist && tsc --project tsconfig.build.json && node ../../scripts/finish-dist-build.mjs',
    tsconfigName: 'tsconfig.build.json',
    src: [
      "import { isPairingCodeShape } from '@farmslot/protocol';",
      'export class CredentialStoreRuntime {',
      '  isActivated(): boolean {',
      "    return !isPairingCodeShape('ok');",
      '  }',
      '}',
      '',
    ].join('\n'),
  });

  let extraLibDir = null;
  if (includeServices) {
    extraLibDir = path.join(root, 'packages/extra-lib');
    writeTsPackage(extraLibDir, {
      name: '@farmslot/extra-lib',
      deps: { '@farmslot/protocol': 'workspace:*' },
      buildScript: 'rm -rf dist && tsc --project tsconfig.json',
      src: 'export const EXTRA_READY = true;\n',
    });
    mkdirSync(path.join(extraLibDir, 'dist'), { recursive: true });
    writeFileSync(path.join(extraLibDir, 'dist/index.js'), 'export const EXTRA_READY = false;\n');

    // Source-only library without a build script (e.g. older ref or source-shipped package).
    const sourceOnlyDir = path.join(root, 'packages/source-only');
    writeTsPackage(sourceOnlyDir, {
      name: '@farmslot/source-only',
      src: 'export const SOURCE_ONLY = true;\n',
    });

    // Gateway service has a deliberate type error in src/ AND a build script — dev.sh must NOT compile it.
    writeTsPackage(path.join(root, 'services/gateway'), {
      name: '@farmslot/gateway',
      deps: {
        '@farmslot/credential-store': 'workspace:*',
        '@farmslot/protocol': 'workspace:*',
        '@farmslot/source-only': 'workspace:*',
      },
      buildScript: 'rm -rf dist && tsc --project tsconfig.build.json',
      tsconfigName: 'tsconfig.build.json',
      src: 'export const brokenGatewayType: number = "intentionally-not-a-number";\n',
    });

    // Node service has NO build script at all (simulates pre-aff1e1f79 refs) and depends on @farmslot/extra-lib.
    writeTsPackage(path.join(root, 'services/node'), {
      name: '@farmslot/node',
      deps: {
        '@farmslot/extra-lib': 'workspace:*',
        '@farmslot/protocol': 'workspace:*',
      },
      src: 'export const nodeFromSource = true;\n',
    });
  }

  mkdirSync(path.join(root, 'node_modules/@farmslot'), { recursive: true });
  mkdirSync(path.join(root, 'node_modules/.bin'), { recursive: true });
  symlinkSync(protocolDir, path.join(root, 'node_modules/@farmslot/protocol'), 'dir');
  symlinkSync(credDir, path.join(root, 'node_modules/@farmslot/credential-store'), 'dir');
  if (extraLibDir) {
    symlinkSync(extraLibDir, path.join(root, 'node_modules/@farmslot/extra-lib'), 'dir');
  }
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
  // The farmslot CLI exports this for its own tsx children; it must not reach the fixture's stack.
  delete env.TSX_TSCONFIG_PATH;

  return { root, protocolDir, credDir, extraLibDir, env, capture };
}

async function allocateFreePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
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

test('support-bundle scripts/dev.sh falls back to DEV_FRAMEWORK_ROOT refresh-dev-dist.mjs', (t) => {
  const f = workspaceFixture(t, { includeHelpersInSlot: false });
  const support = mkdtempSync(path.join(tmpdir(), 'dev-dist-support-'));
  t.after(() => rmSync(support, { recursive: true, force: true }));

  for (const relative of [
    'scripts/dev.sh',
    'scripts/lib/stack-credentials.sh',
    'scripts/refresh-dev-dist.mjs',
    'scripts/build-dist-atomic.mjs',
    'scripts/finish-dist-build.mjs',
    'scripts/build-meta.mjs',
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

test('scripts/dev.sh rebuilds only buildable packages/* library deps and skips services and unbuildable packages', (t) => {
  const f = workspaceFixture(t, { includeServices: true });

  assert.deepEqual(resolveDevDistTargets(f.root), [
    '@farmslot/credential-store',
    '@farmslot/extra-lib',
    '@farmslot/protocol',
  ]);

  // Even though services/gateway has a TS type error and services/node & packages/source-only
  // have no build scripts, dev.sh refreshes only buildable library deps and boots cleanly.
  const out = execFileSync('bash', [path.join(f.root, 'scripts/dev.sh')], {
    env: f.env,
    encoding: 'utf8',
    timeout: 90_000,
  });
  assert.match(out, /\[build-dist-atomic\] building @farmslot\/protocol/);
  assert.match(out, /\[build-dist-atomic\] building @farmslot\/credential-store/);
  assert.match(out, /\[build-dist-atomic\] building @farmslot\/extra-lib/);
  assert.doesNotMatch(out, /@farmslot\/gateway/);
  assert.doesNotMatch(out, /@farmslot\/node/);
  assert.doesNotMatch(out, /@farmslot\/source-only/);
  assert.match(
    readFileSync(path.join(f.extraLibDir, 'dist/index.js'), 'utf8'),
    /EXTRA_READY = true/,
  );
  assert.equal(existsSync(path.join(f.root, 'services/gateway/dist')), false);
  assert.equal(existsSync(path.join(f.root, 'services/node/dist')), false);
  assert.deepEqual(JSON.parse(readFileSync(f.capture, 'utf8')), { GATEWAY_HOST: '127.0.0.1' });
});

test('scripts/dev.sh rechecks GATEWAY_PORT after dist refresh before exec yarn dev', async (t) => {
  let pidFile = null;
  // Register before workspaceFixture(t): node:test runs t.after hooks in FIFO order,
  // so terminate the claimer before workspaceFixture removes pidFile.
  t.after(() => {
    if (pidFile && existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      }
    }
  });

  const f = workspaceFixture(t);
  const port = await allocateFreePort();
  pidFile = path.join(f.root, 'claimer.pid');
  const readyFile = path.join(f.root, 'claimer.ready');

  writeFileSync(
    path.join(f.root, '.env.ports'),
    `GATEWAY_PORT=${port}\nVITE_PORT=0\nGATEWAY_HOST=127.0.0.1\n`,
  );
  f.env.GATEWAY_PORT = String(port);

  // Simulate another stack claiming GATEWAY_PORT while the dist refresh is running.
  const claimerScript = path.join(f.root, 'claim-port.mjs');
  writeFileSync(
    claimerScript,
    [
      "import fs from 'node:fs';",
      "import { createServer } from 'node:net';",
      `const parentPid = ${process.pid};`,
      'const server = createServer();',
      'let watchdog;',
      'let failsafe;',
      'const shutdown = () => {',
      '  clearInterval(watchdog);',
      '  clearTimeout(failsafe);',
      '  server.close();',
      '  process.exit(0);',
      '};',
      'watchdog = setInterval(() => {',
      '  try {',
      '    process.kill(parentPid, 0);',
      '  } catch {',
      '    shutdown();',
      '  }',
      '}, 1000);',
      'failsafe = setTimeout(shutdown, 65_000);',
      'failsafe.unref();',
      `server.listen(${port}, '127.0.0.1', () => {`,
      `  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      `  fs.writeFileSync(${JSON.stringify(readyFile)}, 'ok');`,
      '});',
      '',
    ].join('\n'),
  );
  writeFileSync(
    path.join(f.root, 'scripts/refresh-dev-dist.mjs'),
    [
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      `const child = spawn(process.execPath, [${JSON.stringify(claimerScript)}], { detached: true, stdio: 'ignore' });`,
      'child.unref();',
      `const deadline = Date.now() + 10_000;`,
      `while (!fs.existsSync(${JSON.stringify(readyFile)})) {`,
      '  if (Date.now() > deadline) throw new Error("timed out waiting for port claimer");',
      '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);',
      '}',
      '',
    ].join('\n'),
  );

  assert.throws(
    () =>
      execFileSync('bash', [path.join(f.root, 'scripts/dev.sh')], {
        env: f.env,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 60_000,
      }),
    (error) => {
      assert.match(String(error.stderr), new RegExp(`port ${port} is already in use`));
      return true;
    },
  );
  assert.equal(existsSync(f.capture), false);
});
