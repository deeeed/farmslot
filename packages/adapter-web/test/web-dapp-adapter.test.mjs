// The web-dapp adapter: runtime resolution, launch helpers, readiness read from
// the venue policy, and the venue policy binding. Ported from mm-harness's
// web-dapp-adapter tests; the action tests (page selection, ui.navigate, input
// read-back, the manifest) stay with the actions.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { defineAdapter } from '@farmslot/adapter-sdk';

import {
  accountName,
  appPort,
  bindWebDappPolicy,
  chromeForTestingCandidates,
  createWebDappAdapter,
  DEV_SERVER_PID_FILE,
  devServerTestnetDiagnostic,
  fixtureAccount,
  LAUNCH_SERVICES,
  parseLaunchArgs,
  resolveAccountAddress,
  resolveBrowser,
  resolveSigner,
  SPAWN,
  webDappLaunchAccount,
  webDappLaunchArgv,
  webDappPolicy,
  webDappReadiness,
  webDappRuntimeDir,
} from '../src/web-dapp/index.mjs';

import { policy } from './fixtures/web-dapp-policy.mjs';

const require = createRequire(import.meta.url);
const { assertMatch, contains } = require('./fixtures/match.cjs');

process.env.RECIPE_WEB_DAPP_POLICY = policy.module;
const TEST_SIGNER_MODULE = fileURLToPath(
  new URL('./fixtures/web-dapp-test-signer.mjs', import.meta.url),
);

describe('web-dapp adapter shape', () => {
  it('never detects a checkout: an app is a web-dapp through the adapter that extends it', () => {
    const adapter = createWebDappAdapter({ hooks: {} });
    assert.equal(adapter.detect, undefined);
    assert.equal(adapter.id, 'web-dapp');
    assert.equal(adapter.sdkVersion, 1);
    assert.equal(createWebDappAdapter({ id: 'venue' }).id, 'venue');
  });

  it('takes the signer module as the one source of the signer hooks', async () => {
    assert.throws(
      () => createWebDappAdapter({ signers: { extension: {} } }),
      /pass `signerModule`/,
    );
    const target = mkdtempSync(path.join(os.tmpdir(), 'web-dapp-signer-module-'));
    const withModule = createWebDappAdapter({ signerModule: TEST_SIGNER_MODULE });
    const checks = await withModule.readiness.liveChecks(target);
    assertMatch(
      checks.find((entry) => entry.id.endsWith('-test-signer')),
      { status: 'pass', required: true },
    );
    // No module: the default signer is injected, which needs none.
    const without = await createWebDappAdapter().readiness.liveChecks(target);
    assert.equal(
      without.some((entry) => /-(test-signer|extension-signer)$/u.test(entry.id)),
      false,
    );
  });

  it('takes the host actions as a hook and refuses to invent a manifest', () => {
    const actions = {
      manifestPath: () => '/host/web-dapp.json',
      semantic: [],
      cdpTarget: { transport: 'chrome-cdp', probePath: 'json/version' },
    };
    assert.equal(createWebDappAdapter({ hooks: { actions } }).actions, actions);
    assert.throws(() => createWebDappAdapter().actions.manifestPath(), /ships no action manifest/);
  });

  it('merges host diagnostics and readiness over the generic members, and replaces the rest', () => {
    const console = {
      start: async () => {},
      files: () => ({}),
      cdpPort: () => undefined,
      verifyControl: async () => ({ ok: true, detail: '' }),
    };
    const adapter = createWebDappAdapter({
      hooks: {
        diagnostics: { console },
        readiness: { captureProviders: ['cdp', 'extra'] },
        harness: { restart: 'host launch' },
        reload: async () => 0,
      },
    });
    assert.equal(adapter.diagnostics.console, console);
    assert.equal(typeof adapter.diagnostics.requestLog.findings, 'function');
    assert.deepEqual(adapter.readiness.captureProviders, ['cdp', 'extra']);
    assert.equal(typeof adapter.readiness.liveChecks, 'function');
    assert.equal(adapter.harness.restart, 'host launch');
    assert.equal(typeof adapter.harness.install.entry, 'string');
    assert.equal(typeof adapter.reload, 'function');
  });

  it('registers a built-in bridge without inheriting overlay installer leaves', () => {
    const verify = () => ({ command: 'host-verify', prefixArgs: [] });
    const adapter = defineAdapter(
      createWebDappAdapter({ hooks: { harness: { kind: 'built-in', verify } } }),
    );
    assert.equal(adapter.harness.kind, 'built-in');
    assert.equal(adapter.harness.verify, verify);
    assert.equal('install' in adapter.harness, false);
    assert.equal('cleanup' in adapter.harness, false);
  });
});

describe('web-dapp runtime resolution', () => {
  it('resolves ports, signer and account names', () => {
    assert.equal(appPort({ node: {} }, { TERMINAL_APP_PORT: '9341' }), 9341);
    assert.equal(appPort({ node: {} }, { WATCHER_PORT: '9342' }), 9342);
    assert.throws(() => appPort({ node: {} }, {}), /dev-server port/);
    // No signer given: extension only when a signer module is configured.
    const { RECIPE_WEB_DAPP_SIGNER_MODULE: saved } = process.env;
    try {
      delete process.env.RECIPE_WEB_DAPP_SIGNER_MODULE;
      assert.equal(resolveSigner(undefined), 'injected');
      process.env.RECIPE_WEB_DAPP_SIGNER_MODULE = '/hosts/signer.mjs';
      assert.equal(resolveSigner(undefined), 'extension');
    } finally {
      if (saved === undefined) delete process.env.RECIPE_WEB_DAPP_SIGNER_MODULE;
      else process.env.RECIPE_WEB_DAPP_SIGNER_MODULE = saved;
    }
    assert.equal(resolveSigner('extension'), 'extension');
    assert.throws(() => resolveSigner('ledger'), /extension \| injected/);
    assert.equal(accountName({ node: { account: 'Trading' } }), 'Trading');
    assert.equal(
      accountName(
        { node: { account: '0x8Dc623E964475D4d669da601Fd15ea9125469003' } },
        { account: { name: 'dev1' } },
      ),
      'dev1',
    );
  });
});

describe('wallet fixture accounts', () => {
  // The public Hardhat test mnemonic and its first three addresses: no funds, no secret.
  const MNEMONIC = 'test test test test test test test test test test test junk';
  const ADDRESSES = [
    '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  ];
  async function fixtureEnv(accounts) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'web-dapp-fixture-'));
    const file = path.join(dir, 'wallet-fixture.json');
    await writeFile(file, JSON.stringify({ password: 'pw', accounts }), { mode: 0o600 });
    return { dir, env: { RECIPE_WALLET_FIXTURE: file } };
  }

  it("uses the fixture's first account when no account is named, whatever its name", async () => {
    const { dir, env } = await fixtureEnv([
      { name: 'alice', type: 'mnemonic', value: MNEMONIC, count: 2 },
    ]);
    assert.equal((await fixtureAccount(dir, '', env)).address, ADDRESSES[0]);
    assert.equal((await fixtureAccount(dir, undefined, env)).address, ADDRESSES[0]);
  });

  it('derives every account a mnemonic entry counts, selectable by name or address', async () => {
    const { dir, env } = await fixtureEnv([
      { name: 'dev1', type: 'mnemonic', value: MNEMONIC, count: 3 },
    ]);
    assert.equal((await fixtureAccount(dir, 'dev1', env)).address, ADDRESSES[0]);
    assert.equal((await fixtureAccount(dir, 'dev3', env)).address, ADDRESSES[2]);
    assert.equal(
      (await fixtureAccount(dir, ADDRESSES[1].toLowerCase(), env)).address,
      ADDRESSES[1],
    );
    assert.deepEqual(
      await resolveAccountAddress(
        { node: { account: 'dev2' }, context: { projectRoot: dir } },
        env,
      ),
      { name: 'dev2', address: ADDRESSES[1] },
    );
    await assert.rejects(
      fixtureAccount(dir, 'dev4', env),
      /no account named "dev4"\. Available: dev1, dev2, dev3\./,
    );
  });

  it('ignores a dead browser record and passes no account to the public launch by default', async () => {
    const { dir, env } = await fixtureEnv([
      { name: 'alice', type: 'mnemonic', value: MNEMONIC, count: 2 },
    ]);
    const runtime = webDappRuntimeDir(dir);
    await mkdir(runtime, { recursive: true });
    // A record left by a browser that is no longer running (pid 2^22 + 1 is never ours).
    await writeFile(
      path.join(runtime, 'browser.json'),
      JSON.stringify({ browserPid: 4194305, account: { name: 'alice2', address: ADDRESSES[1] } }),
    );
    assert.deepEqual(
      await resolveAccountAddress({ node: {}, context: { projectRoot: dir } }, env),
      { name: 'alice1', address: ADDRESSES[0] },
    );
    assert.equal(webDappLaunchAccount({}, {}), '');
    // The argv the public launch runs names no account unless one is given.
    const argv = webDappLaunchArgv(
      { target: dir, cdpPort: '9541', appPort: '9341', options: {} },
      {},
    );
    assert.equal(argv[argv.indexOf('--account') + 1], '');
    assert.ok(!argv.includes('dev1'));
    const named = webDappLaunchArgv(
      { target: dir, cdpPort: '9541', appPort: '9341', options: { account: 'alice2' } },
      {},
    );
    assert.equal(named[named.indexOf('--account') + 1], 'alice2');
    // A label shaped like another address never selects it: an address selects by address only,
    // and the wallet host is handed the address, so a label cannot redirect signing.
    const { dir: odd, env: oddEnv } = await fixtureEnv([
      { name: ADDRESSES[1], type: 'mnemonic', value: MNEMONIC },
    ]);
    assert.equal((await fixtureAccount(odd, ADDRESSES[0], oddEnv)).address, ADDRESSES[0]);
    await assert.rejects(fixtureAccount(odd, ADDRESSES[1], oddEnv), /no account named/u);
    assert.equal(webDappLaunchAccount({}, { TERMINAL_ACCOUNT: 'alice2' }), 'alice2');
    assert.equal(webDappLaunchAccount({ account: 'bob' }, { TERMINAL_ACCOUNT: 'alice2' }), 'bob');
  });

  it("adds the host's named derivations of a fixture secret and checks their address", async () => {
    // Hardhat accounts #6 and #7 of the same public mnemonic.
    const SIXTH = '0x976EA74026E726554dB657fA54763abd0C3a0aa9';
    const SEVENTH = '0x14dC79964da2C08b23698B3D3cc7Ca32193d9955';
    const { dir, env } = await fixtureEnv([{ name: 'dev1', type: 'mnemonic', value: MNEMONIC }]);
    const derived = (overrides = {}) => ({
      ...env,
      RECIPE_WALLET_DERIVED_ACCOUNTS: JSON.stringify([
        { name: 'vip', secret: 'dev1', index: 7, address: SEVENTH, ...overrides },
      ]),
    });
    assert.equal((await fixtureAccount(dir, 'vip', derived())).address, SEVENTH);
    assert.equal((await fixtureAccount(dir, SEVENTH.toLowerCase(), derived())).address, SEVENTH);
    assert.deepEqual(
      await resolveAccountAddress(
        { node: { account: 'vip' }, context: { projectRoot: dir } },
        derived(),
      ),
      { name: 'vip', address: SEVENTH },
    );
    await assert.rejects(
      fixtureAccount(dir, 'vip', derived({ index: 6 })),
      new RegExp(`"vip" derives to ${SIXTH} from "dev1" index 6, not the declared ${SEVENTH}`),
    );
    // A derivation of a secret this fixture does not hold is not offered.
    await assert.rejects(
      fixtureAccount(dir, 'vip', derived({ secret: 'team' })),
      /no account named "vip"\. Available: dev1\./,
    );
  });

  it('keeps one account per name, keeps aliases, and refuses two accounts with one name', async () => {
    const { dir, env } = await fixtureEnv([
      { name: 'dev1', type: 'mnemonic', value: MNEMONIC, count: 3 },
    ]);
    const derived = (items) => ({ ...env, RECIPE_WALLET_DERIVED_ACCOUNTS: JSON.stringify(items) });
    // A registry entry for the fixture's own dev1 is the same account, not a second one.
    await assert.rejects(
      fixtureAccount(
        dir,
        'none',
        derived([{ name: 'dev1', secret: 'dev1', index: 0, address: ADDRESSES[0] }]),
      ),
      /Available: dev1, dev2, dev3\./,
    );
    // Another name for a listed index is an alias: both names select the same account.
    const alias = derived([{ name: 'smoke', secret: 'dev1', index: 1 }]);
    assert.equal((await fixtureAccount(dir, 'smoke', alias)).address, ADDRESSES[1]);
    assert.equal((await fixtureAccount(dir, 'dev2', alias)).address, ADDRESSES[1]);
    // Two aliases for one index both stay selectable.
    const twoAliases = derived([
      { name: 'smoke', secret: 'dev1', index: 1 },
      { name: 'qa', secret: 'dev1', index: 1 },
    ]);
    assert.equal((await fixtureAccount(dir, 'smoke', twoAliases)).address, ADDRESSES[1]);
    assert.equal((await fixtureAccount(dir, 'qa', twoAliases)).address, ADDRESSES[1]);
    await assert.rejects(
      fixtureAccount(dir, 'dev1', derived([{ name: 'dev2', secret: 'dev1', index: 0 }])),
      /wallet fixture has 2 accounts named "dev2": "dev1" index 1 and "dev1" index 0; rename one/,
    );
  });
});

describe('web-dapp launch helpers', () => {
  it('parses launch flags and requires ports', () => {
    assertMatch(
      parseLaunchArgs([
        '--target',
        '/t',
        '--cdp-port',
        '9541',
        '--app-port',
        '9341',
        '--signer',
        'injected',
        '--fresh-profile',
      ]),
      {
        target: '/t',
        'cdp-port': '9541',
        signer: 'injected',
        'fresh-profile': true,
      },
    );
    // No account named: the launch picks the current or first fixture account, never dev1.
    assert.equal(
      parseLaunchArgs(['--target', '/t', '--cdp-port', '9541', '--app-port', '9341']).account,
      '',
    );
    assert.throws(() => parseLaunchArgs(['--target', '/t']), /--cdp-port/);
  });

  it('exports the launch methods a signer branches on', () => {
    assert.equal(LAUNCH_SERVICES, 'launch-services');
    assert.equal(SPAWN, 'spawn');
  });

  it('defaults to the extension signer only when a signer module is configured', () => {
    const base = ['--target', '/t', '--cdp-port', '9541', '--app-port', '9341'];
    assert.equal(parseLaunchArgs(base, {}).signer, 'injected');
    assert.equal(
      parseLaunchArgs(base, { RECIPE_WEB_DAPP_SIGNER_MODULE: '/m.mjs' }).signer,
      'extension',
    );
    assert.equal(parseLaunchArgs([...base, '--signer-module', '/m.mjs'], {}).signer, 'extension');
    assert.equal(
      parseLaunchArgs([...base, '--signer', 'injected'], {
        RECIPE_WEB_DAPP_SIGNER_MODULE: '/m.mjs',
      }).signer,
      'injected',
    );
  });

  it('accepts the signer module flag the leaves pass on', () => {
    assertMatch(
      parseLaunchArgs([
        '--target',
        '/t',
        '--cdp-port',
        '9541',
        '--app-port',
        '9341',
        '--signer-module',
        '/host/signers.mjs',
      ]),
      {
        'signer-module': '/host/signers.mjs',
      },
    );
  });

  it('uses the explicit override, else the first installed Chrome for Testing, else explains', async () => {
    await assert.rejects(
      resolveBrowser({ TERMINAL_CHROME_BIN: '/does/not/exist' }),
      /does not exist/,
    );
    const self = process.execPath;
    assertMatch(await resolveBrowser({ TERMINAL_CHROME_BIN: self }, []), {
      bin: self,
      source: 'TERMINAL_CHROME_BIN',
    });
    assertMatch(await resolveBrowser({}, ['/does/not/exist', self]), {
      bin: self,
      source: 'chrome-for-testing',
    });
    await assert.rejects(
      resolveBrowser({}, ['/does/not/exist']),
      /Chrome for Testing is not installed/,
    );
    assert.deepEqual(chromeForTestingCandidates('/nowhere', 'darwin', 'arm64'), []);
    assert.deepEqual(chromeForTestingCandidates('/nowhere', 'linux', 'x64'), []);
  });
});

describe('injected strict wallet with a real fixture signer', () => {
  it('signs typed data and a message with a viem account, recoverable to its address', async (t) => {
    let viem;
    try {
      viem = { accounts: require('viem/accounts'), core: require('viem') };
    } catch {
      t.skip('viem is not installed');
      return;
    }
    const { createStrictWallet } = require('../src/dapp/index.cjs');
    const { privateKeyToAccount } = viem.accounts;
    const { verifyMessage, verifyTypedData } = viem.core;
    // Public, well-known test key (anvil #0); never a funded fixture.
    const account = privateKeyToAccount(
      '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
    );
    const wallet = createStrictWallet({ account, chainId: 42161 });
    const typed = {
      domain: {
        name: 'HyperliquidSignTransaction',
        version: '1',
        chainId: 42161,
        verifyingContract: '0x0000000000000000000000000000000000000000',
      },
      types: {
        EIP712Domain: [],
        'HyperliquidTransaction:ApproveAgent': [
          { name: 'agentName', type: 'string' },
          { name: 'nonce', type: 'uint64' },
        ],
      },
      primaryType: 'HyperliquidTransaction:ApproveAgent',
      message: { agentName: 'mm-terminal', nonce: 1 },
    };
    const signature = await wallet.request({
      method: 'eth_signTypedData_v4',
      params: [account.address, JSON.stringify(typed)],
    });
    // The wallet signs without the EIP712Domain entry; verify the same way.
    const { EIP712Domain: _domain, ...types } = typed.types;
    assert.equal(
      await verifyTypedData({
        address: account.address,
        domain: typed.domain,
        types,
        primaryType: typed.primaryType,
        message: { agentName: 'mm-terminal', nonce: 1n },
        signature,
      }),
      true,
    );
    const personal = await wallet.request({
      method: 'personal_sign',
      params: ['0x68656c6c6f', account.address],
    });
    assert.equal(
      await verifyMessage({
        address: account.address,
        message: { raw: '0x68656c6c6f' },
        signature: personal,
      }),
      true,
    );
  });
});

describe('web-dapp readiness reads the venue from its policy', () => {
  it('checks the policy dependencies, start page and testnet variable, not hardcoded ones', async () => {
    const target = await mkdtemp(path.join(os.tmpdir(), 'terminal-policy-'));
    await mkdir(path.join(target, 'node_modules/venue-sdk'), { recursive: true });
    await writeFile(path.join(target, 'node_modules/venue-sdk/package.json'), '{}');
    const paths = [];
    const server = http.createServer((request, response) => {
      paths.push(request.url);
      response.statusCode = request.url === '/start' ? 200 : 404;
      response.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const stubPolicy = {
        checkout: { matches: () => true, label: 'a stub app checkout', name: 'Stub' },
        dependencies: ['venue-sdk', 'venue-ui'],
        startPath: '/start',
        testnetVariable: 'VENUE_TESTNET',
      };
      const report = await webDappReadiness({
        policy: stubPolicy,
        target,
        appPort: server.address().port,
        env: {},
      });
      const check = (id) => report.checks.find((entry) => entry.id === id);
      assertMatch(check('checkout'), { status: 'pass', detail: 'a stub app checkout' });
      assertMatch(check('dependencies'), {
        status: 'fail',
        detail: 'missing: venue-ui (run npm ci on Node 22)',
      });
      assertMatch(check('app-dev-server'), { status: 'pass', detail: contains('/start -> 200') });
      assert.deepEqual(paths, ['/start']);
    } finally {
      server.close();
    }
  });

  it('judges the dev server by the policy testnet variable', async () => {
    const target = await mkdtemp(path.join(os.tmpdir(), 'terminal-policy-dev-'));
    await mkdir(path.join(target, path.dirname(DEV_SERVER_PID_FILE)), { recursive: true });
    await writeFile(path.join(target, DEV_SERVER_PID_FILE), `${process.pid}\n`);
    // One `next dev` process serving the app port from the checkout, with VENUE_TESTNET=true.
    const probe = {
      listeners: () => [process.pid],
      parents: () => new Map(),
      cwd: () => target,
      procArgs: () => ({ argv: ['node', 'next', 'dev'], env: ['VENUE_TESTNET=true'] }),
    };
    assertMatch(
      devServerTestnetDiagnostic(target, { appPort: 9341, variable: 'VENUE_TESTNET', probe }),
      { known: true, forced: true },
    );
    assertMatch(
      devServerTestnetDiagnostic(target, { appPort: 9341, variable: 'OTHER_TESTNET', probe }),
      {
        known: true,
        forced: false,
        detail: contains('OTHER_TESTNET=<unset>'),
      },
    );
  });

  it('hands a signer=extension run to the extension signer hook, and fails it when there is none', async () => {
    const target = await mkdtemp(path.join(os.tmpdir(), 'terminal-signer-ready-'));
    const stubPolicy = {
      checkout: { matches: () => true, label: 'stub', name: 'Stub' },
      dependencies: [],
      startPath: '/',
      testnetVariable: 'VENUE_TESTNET',
    };
    const none = await webDappReadiness({
      policy: stubPolicy,
      target,
      env: {},
      signer: 'extension',
    });
    assertMatch(
      none.checks.find((entry) => entry.id === 'extension-signer'),
      { status: 'fail', required: true },
    );
    assert.ok(none.failed.includes('extension-signer'));
    const calls = [];
    const signers = {
      extension: {
        readinessChecks: async (input) => {
          calls.push(input);
          return [{ id: 'test-extension', status: 'pass', required: input.required, detail: 'ok' }];
        },
      },
    };
    const hooked = await webDappReadiness({
      policy: stubPolicy,
      target,
      env: {},
      signer: 'extension',
      signers,
    });
    assertMatch(
      hooked.checks.find((entry) => entry.id === 'test-extension'),
      { status: 'pass', required: true },
    );
    assert.equal(
      hooked.checks.some((entry) => entry.id === 'extension-signer'),
      false,
    );
    await webDappReadiness({ policy: stubPolicy, target, env: {}, signer: 'injected', signers });
    assertMatch(
      calls.map((call) => call.required),
      [true, false],
    );
  });
});

describe('web-dapp venue policy binding', () => {
  it('binds the policy of an adapter that extends web-dapp, and only that', () => {
    const saved = process.env.RECIPE_WEB_DAPP_POLICY;
    try {
      delete process.env.RECIPE_WEB_DAPP_POLICY;
      const other = { id: 'echo', extends: 'core', policy: { module: '/elsewhere.mjs' } };
      assert.equal(bindWebDappPolicy(other), other);
      assert.equal(process.env.RECIPE_WEB_DAPP_POLICY, undefined);
      const terminal = { id: 'terminal', extends: 'web-dapp', policy };
      assert.equal(bindWebDappPolicy(terminal), terminal);
      assert.equal(process.env.RECIPE_WEB_DAPP_POLICY, policy.module);
    } finally {
      process.env.RECIPE_WEB_DAPP_POLICY = saved;
    }
  });

  it('refuses to run without a policy, while doctor reports it', async () => {
    const adapter = createWebDappAdapter({ hooks: {} });
    const saved = process.env.RECIPE_WEB_DAPP_POLICY;
    try {
      delete process.env.RECIPE_WEB_DAPP_POLICY;
      assert.throws(() => webDappPolicy(), /web-dapp needs a venue policy/);
      assertMatch(await adapter.runtimeStatus('/nowhere'), {
        decision: 'blocked',
        reasonCode: 'web-dapp-venue-policy',
      });
      assertMatch(await adapter.readiness.liveChecks('/nowhere'), [
        { id: 'web-dapp-venue-policy', status: 'fail', required: true },
      ]);
    } finally {
      process.env.RECIPE_WEB_DAPP_POLICY = saved;
    }
  });

  it('refuses a policy that misses a member or targets another contract version', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'web-dapp-policy-'));
    const write = (name, body) => {
      const file = path.join(dir, name);
      writeFileSync(file, `export const policy = ${body};\n`);
      return file;
    };
    const { policyVersion, signatureLog, ...rest } = policy;
    const members = (extra) =>
      `{ ...JSON.parse(${JSON.stringify(JSON.stringify(rest))}), venueHosts() { return { blocked: [], served: [] }; }, pagePath() { return '/'; }, checkout: { ...JSON.parse(${JSON.stringify(JSON.stringify(rest.checkout))}), matches() { return true; } }, refuseTypedData: { ...JSON.parse(${JSON.stringify(JSON.stringify(rest.refuseTypedData))}), reason() { return null; } }, ${extra} }`;
    const noLog = write('no-log.mjs', members(`policyVersion: ${policyVersion}`));
    const oldVersion = write('v0.mjs', members('policyVersion: 0, signatureLog: {}'));
    assert.throws(
      () => webDappPolicy({ RECIPE_WEB_DAPP_POLICY: noLog }),
      /no-log\.mjs: signatureLog must be an object\./,
    );
    assert.throws(
      () => webDappPolicy({ RECIPE_WEB_DAPP_POLICY: oldVersion }),
      /policyVersion is 0, this web-dapp reads 1/,
    );
    const emptyLog = write(
      'empty-log.mjs',
      members(`policyVersion: ${policyVersion}, signatureLog: {}`),
    );
    assert.throws(
      () => webDappPolicy({ RECIPE_WEB_DAPP_POLICY: emptyLog }),
      /signatureLog\.typedDataClasses must be an object; signatureLog\.forbiddenEntries must be an object/,
    );
    assert.deepEqual(
      Object.keys(webDappPolicy({ RECIPE_WEB_DAPP_POLICY: policy.module }).signatureLog),
      Object.keys(signatureLog),
    );
  });
});

describe('injected strict wallet identity', () => {
  it('is generic unless the signer module names one', async () => {
    const { injectedWalletIdentity, GENERIC_INJECTED_IDENTITY } =
      await import('../src/web-dapp/lib/signers.mjs');
    assert.equal(injectedWalletIdentity({}), GENERIC_INJECTED_IDENTITY);
    assert.equal(GENERIC_INJECTED_IDENTITY.isMetaMask, false);
    assert.equal(GENERIC_INJECTED_IDENTITY.info.rdns, 'io.farmslot.strict-wallet');
    const metamask = {
      info: { uuid: 'u', name: 'MetaMask (strict test wallet)', icon: '', rdns: 'io.metamask' },
      isMetaMask: true,
    };
    assert.equal(injectedWalletIdentity({ injected: { identity: metamask } }), metamask);
    assert.throws(
      () => injectedWalletIdentity({ injected: { identity: { info: { name: 'x' } } } }),
      /injected\.identity needs info\.uuid, info\.name and info\.rdns/u,
    );
  });
});
