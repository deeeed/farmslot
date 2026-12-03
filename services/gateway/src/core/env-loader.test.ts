import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { type EnvLoaderLogger, loadGatewayEnvFiles, parseGatewayEnvFile } from './env-loader.js';

function createTempDirs(t: test.TestContext): { base: string; rootDir: string; homeDir: string } {
  const base = mkdtempSync(join(tmpdir(), 'farmslot-env-loader-'));
  const rootDir = join(base, 'root');
  const homeDir = join(base, 'home');
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, rootDir, homeDir };
}

function createCaptureLogger(): { logger: EnvLoaderLogger; logs: string[]; warns: string[] } {
  const logs: string[] = [];
  const warns: string[] = [];
  return {
    logger: {
      log: (msg) => logs.push(msg),
      warn: (msg) => warns.push(msg),
    },
    logs,
    warns,
  };
}

test('parseGatewayEnvFile skips comments/blanks, handles export, quotes, equals, and CRLF', () => {
  const entries = parseGatewayEnvFile(
    [
      '# comment line',
      '   ',
      'PLAIN=hello',
      'export EXPORTED="quoted value"',
      "SINGLE='single value'",
      'EMPTY=',
      'EMPTY_QUOTED=""',
      'WITH_EQ=abc=def==',
      'MISMATCHED="not-closed\'',
      'ONE_QUOTE="',
      'CRLF_VAL=windows\r',
      'NO_EQUALS_LINE',
      '=MISSING_KEY',
      '1INVALID=skip',
    ].join('\n'),
  );
  assert.deepEqual(entries, [
    ['PLAIN', 'hello'],
    ['EXPORTED', 'quoted value'],
    ['SINGLE', 'single value'],
    ['EMPTY', ''],
    ['EMPTY_QUOTED', ''],
    ['WITH_EQ', 'abc=def=='],
    ['MISMATCHED', '"not-closed\''],
    ['ONE_QUOTE', '"'],
    ['CRLF_VAL', 'windows'],
  ]);
});

test('loads root .env only and silently ignores missing home .env without warning', (t) => {
  const { rootDir, homeDir } = createTempDirs(t);
  writeFileSync(join(rootDir, '.env'), 'GATEWAY_PORT=7777\nROOT_KEY=from-root\n', 'utf-8');

  const env: NodeJS.ProcessEnv = { ROOT_KEY: 'stale-value' };
  const { logger, logs, warns } = createCaptureLogger();
  const result = loadGatewayEnvFiles({ rootDir, homeDir, env, logger });

  assert.equal(env.GATEWAY_PORT, '7777');
  assert.equal(env.ROOT_KEY, 'from-root');
  assert.deepEqual(result.loadedPaths, [resolve(rootDir, '.env')]);
  assert.deepEqual(logs, [`[env] loaded ${resolve(rootDir, '.env')}`]);
  assert.deepEqual(warns, []);
});

test('loads home .env only when root .env is missing (warns once for missing root .env)', (t) => {
  const { rootDir, homeDir } = createTempDirs(t);
  writeFileSync(join(homeDir, '.env'), 'CODEX_LB_API_KEY=dev-secret\n', 'utf-8');

  const env: NodeJS.ProcessEnv = {};
  const { logger, logs, warns } = createCaptureLogger();
  const result = loadGatewayEnvFiles({ rootDir, homeDir, env, logger });

  assert.equal(env.CODEX_LB_API_KEY, 'dev-secret');
  assert.deepEqual(result.loadedPaths, [resolve(homeDir, '.env')]);
  assert.deepEqual(logs, [`[env] loaded ${resolve(homeDir, '.env')}`]);
  assert.equal(warns.length, 1);
  assert.match(warns[0]!, /not found/);
});

test('home .env overlays root .env without wiping unrelated keys', (t) => {
  const { rootDir, homeDir } = createTempDirs(t);
  writeFileSync(
    join(rootDir, '.env'),
    'ROOT_ONLY=keep-me\nSHARED=from-root\nGATEWAY_PORT=7777\n',
    'utf-8',
  );
  writeFileSync(
    join(homeDir, '.env'),
    'SHARED=from-home\nCODEX_LB_API_KEY="lb-secret-123"\n',
    'utf-8',
  );

  const env: NodeJS.ProcessEnv = { SHARED: 'stale' };
  const { logger, logs, warns } = createCaptureLogger();
  const result = loadGatewayEnvFiles({ rootDir, homeDir, env, logger });

  assert.equal(env.ROOT_ONLY, 'keep-me');
  assert.equal(env.GATEWAY_PORT, '7777');
  assert.equal(env.SHARED, 'from-home');
  assert.equal(env.CODEX_LB_API_KEY, 'lb-secret-123');
  assert.deepEqual(result.loadedPaths, [resolve(rootDir, '.env'), resolve(homeDir, '.env')]);
  assert.deepEqual(logs, [
    `[env] loaded ${resolve(rootDir, '.env')}`,
    `[env] loaded ${resolve(homeDir, '.env')}`,
  ]);
  assert.deepEqual(warns, []);
});

test('dedupes when rootDir and homeDir resolve to the same directory or symlink', (t) => {
  const { base, rootDir } = createTempDirs(t);
  writeFileSync(join(rootDir, '.env'), 'FOO=once\n', 'utf-8');

  const envSame: NodeJS.ProcessEnv = {};
  const captureSame = createCaptureLogger();
  const resultSame = loadGatewayEnvFiles({
    rootDir,
    homeDir: `${rootDir}/`,
    env: envSame,
    logger: captureSame.logger,
  });

  assert.equal(envSame.FOO, 'once');
  assert.deepEqual(resultSame.loadedPaths, [resolve(rootDir, '.env')]);
  assert.deepEqual(captureSame.logs, [`[env] loaded ${resolve(rootDir, '.env')}`]);
  assert.deepEqual(captureSame.warns, []);

  const symlinkHome = join(base, 'home-link');
  symlinkSync(rootDir, symlinkHome);
  const envLink: NodeJS.ProcessEnv = {};
  const captureLink = createCaptureLogger();
  const resultLink = loadGatewayEnvFiles({
    rootDir,
    homeDir: symlinkHome,
    env: envLink,
    logger: captureLink.logger,
  });

  assert.equal(envLink.FOO, 'once');
  assert.deepEqual(resultLink.loadedPaths, [resolve(rootDir, '.env')]);
  assert.deepEqual(captureLink.logs, [`[env] loaded ${resolve(rootDir, '.env')}`]);
  assert.deepEqual(captureLink.warns, []);
});

test('respects pinnedFarmslotHome, pinnedGatewayHost, and pinnedGatewayPort across root and home .env', (t) => {
  const { rootDir, homeDir } = createTempDirs(t);
  writeFileSync(
    join(rootDir, '.env'),
    [
      'FARMSLOT_HOME=/evil/root-home',
      'GATEWAY_HOST=0.0.0.0',
      'GATEWAY_PORT=9991',
      'ROOT_ALLOWED=yes',
    ].join('\n'),
    'utf-8',
  );
  writeFileSync(
    join(homeDir, '.env'),
    [
      'FARMSLOT_HOME=/evil/home-override',
      'GATEWAY_HOST=192.168.1.50',
      'GATEWAY_PORT=9992',
      'CODEX_LB_API_KEY=ok-key',
    ].join('\n'),
    'utf-8',
  );

  const env: NodeJS.ProcessEnv = {
    FARMSLOT_HOME: homeDir,
    GATEWAY_HOST: '127.0.0.1',
    GATEWAY_PORT: '7801',
  };
  const { logger, warns } = createCaptureLogger();
  loadGatewayEnvFiles({
    rootDir,
    homeDir,
    env,
    pinnedFarmslotHome: homeDir,
    pinnedGatewayHost: '127.0.0.1',
    pinnedGatewayPort: '7801',
    logger,
  });

  assert.equal(env.FARMSLOT_HOME, homeDir);
  assert.equal(env.GATEWAY_HOST, '127.0.0.1');
  assert.equal(env.GATEWAY_PORT, '7801');
  assert.equal(env.ROOT_ALLOWED, 'yes');
  assert.equal(env.CODEX_LB_API_KEY, 'ok-key');
  assert.equal(warns.length, 6);
  assert.match(warns[0]!, /ignoring FARMSLOT_HOME=\/evil\/root-home/);
  assert.match(warns[1]!, /ignoring GATEWAY_HOST=0\.0\.0\.0/);
  assert.match(warns[2]!, /ignoring GATEWAY_PORT=9991/);
  assert.match(warns[3]!, /ignoring FARMSLOT_HOME=\/evil\/home-override/);
  assert.match(warns[4]!, /ignoring GATEWAY_HOST=192\.168\.1\.50/);
  assert.match(warns[5]!, /ignoring GATEWAY_PORT=9992/);
});

test('does not warn when pinned values match what .env declares and populates matching GATEWAY_PORT', (t) => {
  const { rootDir, homeDir } = createTempDirs(t);
  writeFileSync(
    join(rootDir, '.env'),
    `FARMSLOT_HOME="${homeDir}"\nGATEWAY_HOST=127.0.0.1\nGATEWAY_PORT=7801\n`,
    'utf-8',
  );

  const env: NodeJS.ProcessEnv = {
    FARMSLOT_HOME: homeDir,
    GATEWAY_HOST: '127.0.0.1',
  };
  const { logger, warns } = createCaptureLogger();
  loadGatewayEnvFiles({
    rootDir,
    homeDir,
    env,
    pinnedFarmslotHome: homeDir,
    pinnedGatewayHost: '127.0.0.1',
    pinnedGatewayPort: '7801',
    logger,
  });

  assert.equal(env.GATEWAY_PORT, '7801');
  assert.deepEqual(warns, []);
});

test('evaluates homeDir callback after root .env updates FARMSLOT_HOME and prevents home .env from redirecting instance selectors', (t) => {
  const { rootDir, homeDir } = createTempDirs(t);
  writeFileSync(join(rootDir, '.env'), `FARMSLOT_HOME=${homeDir}\nFROM_ROOT=1\n`, 'utf-8');
  writeFileSync(
    join(homeDir, '.env'),
    'FARMSLOT_HOME=/other/instance\nHOME=/other/user\nFARMSLOT_ROOT=/other/root\nFROM_HOME=2\n',
    'utf-8',
  );

  const env: NodeJS.ProcessEnv = { HOME: '/real/user', FARMSLOT_ROOT: rootDir };
  const { logger, warns } = createCaptureLogger();
  const result = loadGatewayEnvFiles({
    rootDir,
    homeDir: (currentEnv) => currentEnv.FARMSLOT_HOME ?? rootDir,
    env,
    logger,
  });

  assert.equal(env.FARMSLOT_HOME, homeDir);
  assert.equal(env.HOME, '/real/user');
  assert.equal(env.FARMSLOT_ROOT, rootDir);
  assert.equal(env.FROM_ROOT, '1');
  assert.equal(env.FROM_HOME, '2');
  assert.deepEqual(result.loadedPaths, [resolve(rootDir, '.env'), resolve(homeDir, '.env')]);
  assert.equal(warns.length, 3);
  assert.match(warns[0]!, /ignoring FARMSLOT_HOME=\/other\/instance/);
  assert.match(warns[1]!, /ignoring HOME=\/other\/user/);
  assert.match(warns[2]!, /ignoring FARMSLOT_ROOT=\/other\/root/);
});

test('throws on non-ENOENT read errors for home .env instead of silently falling back', (t) => {
  const { rootDir, homeDir } = createTempDirs(t);
  writeFileSync(join(rootDir, '.env'), 'ROOT_OK=1\n', 'utf-8');
  mkdirSync(join(homeDir, '.env')); // EISDIR when read as a file

  const env: NodeJS.ProcessEnv = {};
  const { logger } = createCaptureLogger();
  assert.throws(
    () => loadGatewayEnvFiles({ rootDir, homeDir, env, logger }),
    /\[env\] failed to load/,
  );
});

test('never imports legacy gateway auth secrets from root or home .env', (t) => {
  const { rootDir, homeDir } = createTempDirs(t);
  writeFileSync(
    join(rootDir, '.env'),
    'FARMSLOT_GATEWAY_TOKEN=root-token\nFARMSLOT_GATEWAY_PASSWORD=root-pw\nSAFE_ROOT=1\n',
    'utf-8',
  );
  writeFileSync(
    join(homeDir, '.env'),
    'FARMSLOT_GATEWAY_TOKEN=home-token\nFARMSLOT_GATEWAY_PASSWORD=home-pw\nSAFE_HOME=2\n',
    'utf-8',
  );

  const env: NodeJS.ProcessEnv = {};
  const { logger } = createCaptureLogger();
  loadGatewayEnvFiles({ rootDir, homeDir, env, logger });

  assert.equal(env.FARMSLOT_GATEWAY_TOKEN, undefined);
  assert.equal(env.FARMSLOT_GATEWAY_PASSWORD, undefined);
  assert.equal(env.SAFE_ROOT, '1');
  assert.equal(env.SAFE_HOME, '2');
});
