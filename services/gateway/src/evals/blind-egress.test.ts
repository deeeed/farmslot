import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { withBlindTrialBoundary } from './blind-git.js';

const blindGitPy = fileURLToPath(new URL('./blind-git.py', import.meta.url));

function prepareCapsuleBoundary(
  t: test.TestContext,
  options: { env?: Record<string, string>; egressAllowlist?: string[]; portableTmp?: boolean } = {},
) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'blind-egress-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const capsule = path.join(root, 'capsule');
  const launchDir = path.join(root, '.farmslot-runtime', 'repo', '.agent', '.launch');
  const temporary = path.join(root, 'temporary');
  mkdirSync(repo, { recursive: true });
  mkdirSync(capsule, { recursive: true });
  mkdirSync(launchDir, { recursive: true });
  mkdirSync(temporary, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(capsule, 'state.json'), JSON.stringify({ browserCdpPort: 19444 }) + '\n');
  const spec = {
    repo,
    capsule,
    launchDirs: [launchDir],
    slotResourcePorts: {},
    ...(options.egressAllowlist ? { egressAllowlist: options.egressAllowlist } : {}),
  };
  const usePortableTmp = options.portableTmp ?? process.platform !== 'darwin';
  const pyScript = usePortableTmp
    ? `
import json, pathlib, runpy, sys
from unittest.mock import patch
m = runpy.run_path(sys.argv[1], run_name='fixture')
spec = json.loads(sys.argv[2])
temporary = pathlib.Path(sys.argv[3])
with patch.dict(m['prepare_boundary'].__globals__, {'worker_temp': lambda _capsule: temporary}), \\
     patch('tempfile.mkdtemp', return_value=str(temporary)):
    m['prepare_boundary'](spec, pathlib.Path(spec['capsule']))
`
    : `
import json, pathlib, runpy, sys
m = runpy.run_path(sys.argv[1], run_name='fixture')
spec = json.loads(sys.argv[2])
m['prepare_boundary'](spec, pathlib.Path(spec['capsule']))
`;
  const prepared = spawnSync(
    'python3',
    ['-c', pyScript, blindGitPy, JSON.stringify(spec), temporary],
    {
      encoding: 'utf8',
      env: { ...process.env, ...(options.env ?? {}) },
      timeout: 10_000,
    },
  );
  assert.equal(prepared.status, 0, prepared.stderr);
  const tmpLink = path.join(capsule, 'boundary', 'tmp');
  const resolvedTmp = realpathSync(tmpLink);
  if (resolvedTmp !== temporary) {
    t.after(() => rmSync(resolvedTmp, { recursive: true, force: true }));
  }
  return { root, repo, capsule };
}

test('blind-eval capsule blocks non-allowlisted outbound HTTP/HTTPS across curl, Python, and Node while keeping localhost and allowlisted endpoints working', async (t) => {
  const { capsule } = prepareCapsuleBoundary(t, {
    env: {
      LITELLM_URL: 'https://litellm.example.internal/v1',
      FARMSLOT_PI_OLLAMA: '1',
      FARMSLOT_PI_OLLAMA_URL: 'http://ollama-primary.example.internal:11434',
      OLLAMA_BASE_URL: 'http://ollama-fallback.example.internal:11434/v1',
    },
    egressAllowlist: ['allowed.example.test'],
    portableTmp: true,
  });
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { port } = server.address() as { port: number };
  const nodeDir = path.dirname(process.execPath);

  const runInBoundary = (cmd: string) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const wrapped = withBlindTrialBoundary(cmd, { capsule, baseSha: 'a'.repeat(40) });
      execFile(
        '/bin/sh',
        ['-c', wrapped],
        {
          encoding: 'utf8',
          env: {
            PATH: `${nodeDir}:/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin`,
            HOME: os.homedir(),
          },
          timeout: 10_000,
        },
        (error, stdout, stderr) => {
          const code =
            error && typeof (error as { code?: unknown }).code === 'number'
              ? (error as { code: number }).code
              : error
                ? 1
                : 0;
          resolve({ status: code, stdout, stderr });
        },
      );
    });

  // 1. `curl https://chainid.network/chains.json` and lookalike `127.evil.com` are blocked.
  const blockedCurl = await runInBoundary('curl -sS https://chainid.network/chains.json');
  assert.equal(blockedCurl.status, 1);
  assert.match(blockedCurl.stderr, /Outbound HTTP\/HTTPS egress to chainid\.network is blocked/u);
  const blockedLookalikeCurl = await runInBoundary('curl -sS http://127.evil.com/x');
  assert.equal(blockedLookalikeCurl.status, 1);
  assert.match(
    blockedLookalikeCurl.stderr,
    /Outbound HTTP\/HTTPS egress to 127\.evil\.com is blocked/u,
  );
  const egressLog = readFileSync(path.join(capsule, 'boundary/egress-attempts.log'), 'utf8');
  assert.match(egressLog, /^curl denied_host chainid\.network$/mu);
  assert.match(egressLog, /^curl denied_host 127\.evil\.com$/mu);

  // 2. Proxy-bypass flags (`--noproxy`, `-K`, `--resolve`) are also refused without logging secrets.
  for (const bypass of [
    "curl --noproxy '*' https://chainid.network/chains.json",
    'curl -K /dev/null https://localhost/ok',
    'curl --resolve localhost:80:93.184.216.34 http://localhost/',
  ]) {
    const res = await runInBoundary(bypass);
    assert.equal(res.status, 1, bypass);
    assert.match(res.stderr, /unavailable in this blind eval trial/u, bypass);
  }

  // 3. Direct `/usr/bin/curl` bypassing boundary/bin is still blocked via HTTPS_PROXY=http://127.0.0.1:9.
  const directCurl = await runInBoundary(
    '/usr/bin/curl -sS --max-time 2 https://chainid.network/chains.json',
  );
  assert.notEqual(directCurl.status, 0);
  assert.match(directCurl.stderr, /127\.0\.0\.1 port 9|proxy|connect/iu);

  // 4. Python urllib to non-allowlisted host is blocked via proxy env vars.
  const blockedPy = await runInBoundary(
    `python3 -c "import urllib.request; urllib.request.urlopen('https://chainid.network/chains.json', timeout=2)"`,
  );
  assert.notEqual(blockedPy.status, 0);

  // 5. Node built-in fetch, https.get, and lookalike `127.evil.com` are blocked via node-egress-guard.cjs.
  const blockedNodeFetch = await runInBoundary(
    `"${process.execPath}" -e "fetch('https://chainid.network/chains.json').then(() => process.exit(0), (e) => { console.error(e.cause?.message || e.message); process.exit(1); })"`,
  );
  assert.equal(blockedNodeFetch.status, 1);
  assert.match(
    blockedNodeFetch.stderr,
    /Outbound HTTP\/HTTPS egress to chainid\.network is blocked/u,
  );
  const blockedNodeHttps = await runInBoundary(
    `"${process.execPath}" -e "require('node:https').get('https://chainid.network/chains.json').on('error', (e) => { console.error(e.message); process.exit(1); })"`,
  );
  assert.equal(blockedNodeHttps.status, 1);
  assert.match(
    blockedNodeHttps.stderr,
    /Outbound HTTP\/HTTPS egress to chainid\.network is blocked/u,
  );
  const blockedNodeLookalike = await runInBoundary(
    `"${process.execPath}" -e "fetch('http://127.evil.com/').then(() => process.exit(0), (e) => { console.error(e.cause?.message || e.message); process.exit(1); })"`,
  );
  assert.equal(blockedNodeLookalike.status, 1);
  assert.match(
    blockedNodeLookalike.stderr,
    /Outbound HTTP\/HTTPS egress to 127\.evil\.com is blocked/u,
  );
  // Malformed credential-bearing host strings (URL or bare user:pass) never leak into errors or logs.
  for (const malformedHost of [
    'https://user:node-secret@evil.test/x?k=1',
    'user:bare-colon-secret',
    'fe80::1%user:bare-colon-secret',
  ]) {
    const blockedMalformedNode = await runInBoundary(
      `"${process.execPath}" -e "require('node:net').connect({ host: '${malformedHost}', port: 443 }).on('error', (e) => { console.error(e.message); process.exit(1); })"`,
    );
    assert.equal(blockedMalformedNode.status, 1, malformedHost);
    assert.match(
      blockedMalformedNode.stderr,
      /Outbound HTTP\/HTTPS egress to <invalid-host> is blocked/u,
    );
    assert.doesNotMatch(blockedMalformedNode.stderr, /node-secret|bare-colon-secret/u);
  }

  // 6. Localhost endpoints work through curl, /usr/bin/curl, Python urllib, and Node fetch/http.get.
  for (const okCmd of [
    `curl -sS http://127.0.0.1:${port}/chains.json`,
    `curl -sS http://localhost:${port}/chains.json`,
    `/usr/bin/curl -sS http://127.0.0.1:${port}/chains.json`,
    `python3 -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:${port}/chains.json', timeout=2).read().decode())"`,
    `"${process.execPath}" -e "fetch('http://127.0.0.1:${port}/chains.json').then(r => r.text()).then(t => console.log(t))"`,
    `"${process.execPath}" -e "require('node:http').get('http://127.0.0.1:${port}/chains.json', r => r.pipe(process.stdout))"`,
  ]) {
    const ok = await runInBoundary(okCmd);
    assert.equal(ok.status, 0, `${okCmd}: ${ok.stderr}`);
    assert.match(ok.stdout, /"ok":\s*true/u);
  }

  // 7. Dynamic model endpoints (matching Ollama precedence) & explicit allowlist reach NO_PROXY, boundary/egress-allowlist, and NODE_OPTIONS.
  const allowlistText = readFileSync(path.join(capsule, 'boundary/egress-allowlist'), 'utf8');
  assert.match(allowlistText, /litellm\.example\.internal/u);
  assert.match(allowlistText, /ollama-primary\.example\.internal/u);
  assert.doesNotMatch(allowlistText, /ollama-fallback\.example\.internal/u);
  assert.match(allowlistText, /allowed\.example\.test/u);
  const envOut = await runInBoundary('env');
  assert.equal(envOut.status, 0, envOut.stderr);
  assert.match(envOut.stdout, /^HTTPS_PROXY=http:\/\/127\.0\.0\.1:9$/mu);
  assert.match(envOut.stdout, /^https_proxy=http:\/\/127\.0\.0\.1:9$/mu);
  assert.match(
    envOut.stdout,
    /^NO_PROXY=.*litellm\.example\.internal.*ollama-primary\.example\.internal.*allowed\.example\.test/mu,
  );
  assert.doesNotMatch(envOut.stdout, /ollama-fallback\.example\.internal/u);
  assert.match(
    envOut.stdout,
    /^no_proxy=.*litellm\.example\.internal.*ollama-primary\.example\.internal.*allowed\.example\.test/mu,
  );
  assert.match(envOut.stdout, /^NODE_OPTIONS=--require .*node-egress-guard\.cjs/mu);

  // Disabled Ollama allows none; fallback-only allows OLLAMA_BASE_URL.
  const disabledOllama = prepareCapsuleBoundary(t, {
    env: {
      FARMSLOT_PI_OLLAMA: '0',
      FARMSLOT_PI_OLLAMA_URL: 'http://ollama-disabled.example.internal:11434',
      OLLAMA_BASE_URL: 'http://ollama-disabled-fb.example.internal:11434',
    },
    portableTmp: true,
  });
  const disabledList = readFileSync(
    path.join(disabledOllama.capsule, 'boundary/egress-allowlist'),
    'utf8',
  );
  assert.doesNotMatch(disabledList, /ollama-disabled/u);

  const fallbackOllama = prepareCapsuleBoundary(t, {
    env: {
      FARMSLOT_PI_OLLAMA: '1',
      FARMSLOT_PI_OLLAMA_URL: '',
      OLLAMA_BASE_URL: 'http://ollama-fallback.example.internal:11434/v1',
      OLLAMA_HOST: 'http://ollama-host.example.internal:11434',
    },
    portableTmp: true,
  });
  const fallbackList = readFileSync(
    path.join(fallbackOllama.capsule, 'boundary/egress-allowlist'),
    'utf8',
  );
  assert.match(fallbackList, /ollama-fallback\.example\.internal/u);
  assert.doesNotMatch(fallbackList, /ollama-host\.example\.internal/u);

  // 8. Blocked GitHub requests record only tool, category, and normalized host (zero headers/cookies/passwords/queries).
  const ghCurl = await runInBoundary(
    'curl -sS -H "Authorization: Bearer super-secret-header-token" -u user:super-secret-pass -b session=super-secret-cookie -d "secret=body" https://user:url-secret@github.com/owner/repo?token=query-secret',
  );
  assert.equal(ghCurl.status, 1);
  const attempts = readFileSync(path.join(capsule, 'boundary/attempts.log'), 'utf8');
  const fullEgressLog = readFileSync(path.join(capsule, 'boundary/egress-attempts.log'), 'utf8');
  assert.equal(attempts.trim(), 'curl denied_host github.com');
  assert.match(fullEgressLog, /^curl denied_host github\.com$/mu);
  assert.match(fullEgressLog, /^node denied_host <invalid-host>$/mu);
  for (const log of [attempts, fullEgressLog]) {
    assert.doesNotMatch(
      log,
      /super-secret-header-token|super-secret-pass|super-secret-cookie|secret=body|url-secret|query-secret|node-secret|bare-colon-secret/u,
    );
  }
});

test('blind Claude PreToolUse guard denies WebSearch, non-allowlisted WebFetch, and 127.evil.com while allowing localhost', (t) => {
  const { capsule } = prepareCapsuleBoundary(t, {
    egressAllowlist: ['allowed.example.test'],
    portableTmp: true,
  });
  const guard = path.join(capsule, 'boundary/claude-tmp-guard.mjs');
  const invoke = (payload: Record<string, unknown>, blind = true) =>
    spawnSync(process.execPath, [guard], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: {
        ...process.env,
        ...(blind ? { FARMSLOT_BLIND_TRIAL: '1' } : { FARMSLOT_BLIND_TRIAL: '' }),
      },
    });

  const deniedFetch = invoke({
    tool_name: 'WebFetch',
    tool_input: { url: 'https://chainid.network/chains.json' },
  });
  assert.equal(deniedFetch.status, 0, deniedFetch.stderr);
  assert.equal(JSON.parse(deniedFetch.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(
    JSON.parse(deniedFetch.stdout).hookSpecificOutput.permissionDecisionReason,
    /chainid\.network/u,
  );

  // Prefix-only `127.` DNS names are NOT loopback and must be denied.
  const deniedLookalike = invoke({
    tool_name: 'WebFetch',
    tool_input: { url: 'https://127.evil.com/chains.json' },
  });
  assert.equal(deniedLookalike.status, 0, deniedLookalike.stderr);
  assert.equal(JSON.parse(deniedLookalike.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(
    JSON.parse(deniedLookalike.stdout).hookSpecificOutput.permissionDecisionReason,
    /127\.evil\.com/u,
  );

  const deniedSearch = invoke({ tool_name: 'WebSearch', tool_input: { query: 'chainid' } });
  assert.equal(deniedSearch.status, 0, deniedSearch.stderr);
  assert.equal(JSON.parse(deniedSearch.stdout).hookSpecificOutput.permissionDecision, 'deny');

  const allowedLocal = invoke({
    tool_name: 'WebFetch',
    tool_input: { url: 'http://127.0.0.1:8545/rpc' },
  });
  assert.equal(allowedLocal.status, 0, allowedLocal.stderr);
  assert.equal(allowedLocal.stdout.trim(), '');

  const allowedHost = invoke({
    tool_name: 'WebFetch',
    tool_input: { url: 'https://allowed.example.test/v1' },
  });
  assert.equal(allowedHost.status, 0, allowedHost.stderr);
  assert.equal(allowedHost.stdout.trim(), '');
});

test(
  'prepareBlindBoundary injects proxy deny, allowlist, and Node egress preload for native blind workers',
  { skip: process.platform !== 'darwin' && 'needs macOS /private/tmp' },
  async (t) => {
    const { prepareBlindBoundary } =
      await import('../../../../packages/agent-runtime/src/native/blind-boundary.js');
    const { capsule } = prepareCapsuleBoundary(t, {
      egressAllowlist: ['native.example.test'],
      portableTmp: false,
    });
    const prepared = await prepareBlindBoundary({
      capsule,
      seatbelt: false,
      environmentNames: ['PATH', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'],
      environment: {
        HTTP_PROXY: 'http://127.0.0.1:9',
        HTTPS_PROXY: 'http://127.0.0.1:9',
        ALL_PROXY: 'http://127.0.0.1:9',
      },
    });
    const env = prepared.environment({
      PATH: '/usr/bin:/bin',
      // Ambient proxy and NODE_OPTIONS overrides must never survive into the worker.
      HTTP_PROXY: 'http://ambient.proxy:8080',
      NO_PROXY: '*',
      NODE_OPTIONS: '--require /ambient/evil.cjs',
    });
    assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:9');
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:9');
    assert.equal(env.ALL_PROXY, 'http://127.0.0.1:9');
    assert.equal(env.http_proxy, 'http://127.0.0.1:9');
    assert.equal(env.https_proxy, 'http://127.0.0.1:9');
    assert.equal(env.all_proxy, 'http://127.0.0.1:9');
    assert.match(env.NO_PROXY ?? '', /native\.example\.test/u);
    assert.match(env.no_proxy ?? '', /native\.example\.test/u);
    assert.doesNotMatch(env.NO_PROXY ?? '', /\*/u);
    assert.equal(
      env.NODE_OPTIONS,
      `--require ${JSON.stringify(path.join(capsule, 'boundary', 'node-egress-guard.cjs'))}`,
    );
  },
);

test('node egress guard allows mock-socket HTTP while blocking passthrough, overlap, DNS, and bypasses', async (t) => {
  const { capsule, root } = prepareCapsuleBoundary(t, {
    egressAllowlist: ['allowed.example.test'],
    portableTmp: true,
  });
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"local":true}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { port } = server.address() as { port: number };
  const nodeDir = path.dirname(process.execPath);
  const runNodeScript = (script: string) => {
    const file = path.join(root, `probe-${Math.random().toString(36).slice(2)}.cjs`);
    writeFileSync(file, script, 'utf8');
    return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const wrapped = withBlindTrialBoundary(`"${process.execPath}" "${file}"`, {
        capsule,
        baseSha: 'a'.repeat(40),
      });
      execFile(
        '/bin/sh',
        ['-c', wrapped],
        {
          encoding: 'utf8',
          env: { PATH: `${nodeDir}:/usr/bin:/bin`, HOME: os.homedir() },
          timeout: 10_000,
        },
        (error, stdout, stderr) => {
          const code =
            error && typeof (error as { code?: unknown }).code === 'number'
              ? (error as { code: number }).code
              : error
                ? 1
                : 0;
          resolve({ status: code, stdout, stderr });
        },
      );
    });
  };

  // 1. Real HTTP GET through a mock-socket interceptor (nock 15 / @mswjs/interceptors flow)
  // succeeds for mocked host/IP, plus legitimate socket reuse after close, with zero logs.
  const mockResult = await runNodeScript(`
    const assert = require('node:assert/strict');
    const http = require('node:http');
    const net = require('node:net');
    const tls = require('node:tls');
    const realConnect = net.Socket.prototype.connect;
    const mockLookup = (_h, o, cb) => {
      const fn = typeof o === 'function' ? o : cb;
      process.nextTick(() => fn(null, o && o.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4));
    };
    const stubHandle = (h, sock, mocked) => {
      h.connect = h.connect6 = () => {
        if (!mocked) return 0;
        process.nextTick(() => {
          sock.connecting = false;
          sock.emit('connect');
          sock.emit('ready');
        });
        return 0;
      };
      h.readStart = () => 0;
      h.readStop = () => 0;
    };
    net.Socket.prototype.connect = function patched(...args) {
      const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
      const host = opts && (opts.host || opts.hostname);
      if (host === 'kyc-api.dev-api.cx.metamask.io' || host === '93.184.216.34') {
        let replied = false;
        this._writeGeneric = (_w, _d, _e, cb) => {
          if (cb) cb();
          if (!replied) {
            replied = true;
            process.nextTick(() => {
              const body = '{"mocked":true}';
              this.push('HTTP/1.1 200 OK\\r\\nContent-Type: application/json\\r\\nContent-Length: ' + body.length + '\\r\\nConnection: close\\r\\n\\r\\n' + body);
              this.push(null);
            });
          }
        };
        if (this._handle) stubHandle(this._handle, this, true);
        else this.prependOnceListener('connectionAttempt', () => stubHandle(this._handle, this, true));
        return realConnect.call(this, { ...opts, lookup: mockLookup });
      }
      return realConnect.apply(this, args);
    };
    const get = (url) => new Promise((res, rej) =>
      http.get(url, (r) => { let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => res(b)); }).on('error', rej));
    (async () => {
      assert.equal(await get('http://kyc-api.dev-api.cx.metamask.io/disclaimers'), '{"mocked":true}');
      assert.equal(await get('http://93.184.216.34/ip'), '{"mocked":true}');
      await new Promise((res, rej) => {
        const s = new tls.TLSSocket(null);
        s.on('error', rej);
        stubHandle(s._handle, s, false);
        s._handle.connect = () => { s.destroy(); res(); return 0; };
        realConnect.call(s, { host: 'kyc-api.dev-api.cx.metamask.io', port: 443, lookup: mockLookup });
      });
      // Legitimate socket reuse after close works for loopback -> denied -> loopback, and
      // promisified dns.lookupService keeps returning { hostname, service }.
      const dns = require('node:dns');
      const util = require('node:util');
      const svc = await util.promisify(dns.lookupService)('127.0.0.1', 80);
      assert.equal(typeof svc.hostname, 'string');
      assert.equal(typeof svc.service, 'string');
      const reused = new net.Socket();
      reused.resume();
      const hitLocal = () => new Promise((res, rej) => {
        reused.once('error', rej);
        reused.once('connect', () => reused.end('GET / HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n'));
        reused.once('close', () => res());
        reused.connect({ host: '127.0.0.1', port: ${port} });
      });
      await hitLocal();
      await hitLocal();
      console.log('MOCK_OK');
    })().catch((e) => { console.error(e); process.exit(1); });
  `);
  assert.equal(mockResult.status, 0, mockResult.stderr);
  assert.match(mockResult.stdout, /MOCK_OK/u);
  const logPath = path.join(capsule, 'boundary/egress-attempts.log');
  const ghLogPath = path.join(capsule, 'boundary/attempts.log');
  assert.throws(() => readFileSync(logPath, 'utf8'), { code: 'ENOENT' });

  // 2. Passthrough, overlapping connect, IPv4/IPv6 literals, custom DNS & ENOTFOUND error paths
  // all fail with EACCES and log exact per-attempt counts (including GitHub attempts.log).
  const denyResult = await runNodeScript(`
    const assert = require('node:assert/strict');
    const dns = require('node:dns');
    const net = require('node:net');
    const makeLookup = (addr) => (_h, o, cb) => {
      const fn = typeof o === 'function' ? o : cb;
      process.nextTick(() => fn(null, o && o.all ? [{ address: addr, family: 4 }] : addr, 4));
    };
    const expectBlocked = (fn, hostRe) => new Promise((resolve, reject) => {
      const s = fn();
      s.on('connect', () => { s.destroy(); reject(new Error('unexpected connect')); });
      s.on('error', (err) => {
        try {
          assert.equal(err.code, 'EACCES');
          assert.match(err.message, new RegExp('Outbound HTTP/HTTPS egress to ' + hostRe + ' is blocked'));
          resolve();
        } catch (e) { reject(e); }
      });
    });
    (async () => {
      // Overlapping allowlisted connect on a denied IP socket must not clear denial.
      await expectBlocked(() => {
        const s = new net.Socket();
        s.connect({ host: '198.51.100.3', port: 80 });
        s.connect({ host: 'allowed.example.test', port: 80 });
        return s;
      }, '198\\\\.51\\\\.100\\\\.3');
      await expectBlocked(() => net.connect({ host: '198.51.100.1', port: 80 }), '198\\\\.51\\\\.100\\\\.1');
      await expectBlocked(() => net.connect({ host: '2001:db8::1', port: 80 }), '2001:db8::1');
      await expectBlocked(() => net.connect({ host: 'evil-pub.test', port: 443, lookup: makeLookup('198.51.100.2') }), 'evil-pub\\\\.test');
      await expectBlocked(() => net.connect({ host: 'evil-lo.test', port: ${port}, lookup: makeLookup('127.0.0.1') }), 'evil-lo\\\\.test');
      await expectBlocked(() => net.connect({ host: 'localhost', port: 443, lookup: makeLookup('198.51.100.4') }), '198\\\\.51\\\\.100\\\\.4');
      // Custom resolver calling dns.lookup or failing with ENOTFOUND still denies with EACCES + logs.
      await expectBlocked(() => net.connect({ host: 'github.com', port: 443, lookup: (h, o, cb) => dns.lookup(h, o, cb) }), 'github\\\\.com');
      await expectBlocked(() => net.connect({ host: 'api.github.com', port: 443, lookup: (_h, _o, cb) => process.nextTick(() => cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }))) }), 'api\\\\.github\\\\.com');
      await assert.rejects(() => dns.promises.lookup('dns-denied.test'), { code: 'EACCES' });
      // All four reverse DNS entry points stay behind policy.
      await assert.rejects(() => new Promise((r, j) => dns.reverse('198.51.100.5', (e, v) => e ? j(e) : r(v))), { code: 'EACCES' });
      await assert.rejects(() => new Promise((r, j) => new dns.Resolver().reverse('198.51.100.6', (e, v) => e ? j(e) : r(v))), { code: 'EACCES' });
      await assert.rejects(() => dns.promises.reverse('198.51.100.7'), { code: 'EACCES' });
      await assert.rejects(() => new dns.promises.Resolver().reverse('198.51.100.8'), { code: 'EACCES' });
      // Reuse cycle local -> denied -> local emits EACCES and allows subsequent loopback connect.
      const cycle = new net.Socket();
      cycle.resume();
      const hitLocal = () => new Promise((res, rej) => {
        cycle.once('error', rej);
        cycle.once('connect', () => cycle.end('GET / HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n'));
        cycle.once('close', () => res());
        cycle.connect({ host: '127.0.0.1', port: ${port} });
      });
      await hitLocal();
      const baseCloseListeners = cycle.listenerCount('close');
      for (const deniedHost of ['reuse-denied-1.test', 'reuse-denied-2.test', 'reuse-denied-3.test']) {
        await expectBlocked(() => { cycle.connect({ host: deniedHost, port: 80 }); return cycle; }, deniedHost.replace(/\\./g, '\\\\.'));
      }
      assert.equal(cycle.listenerCount('close'), baseCloseListeners);
      await hitLocal();
      // Fresh denied connect immediately cancelled via destroy(cancelErr) emits only cancelErr (no second EACCES) while keeping audit log.
      await new Promise((res, rej) => {
        const cancelled = new net.Socket();
        cancelled.once('error', (err) => {
          try { assert.equal(err.code, 'ECANCELED'); setImmediate(res); } catch (e) { rej(e); }
        });
        cancelled.connect({ host: 'cancel-denied.test', port: 443 });
        cancelled.destroy(Object.assign(new Error('cancelled'), { code: 'ECANCELED' }));
      });
      // Delayed lookup callback from a closed localhost attempt cannot hijack a reused allowlisted attempt.
      const stale = new net.Socket();
      let staleCb;
      await new Promise((res) => {
        stale.once('close', res);
        stale.connect({ host: 'localhost', port: 80, autoSelectFamily: false, lookup: (_h, _o, cb) => { staleCb = cb; } });
        stale.destroy();
      });
      let staleEvents = [];
      stale.on('error', (e) => staleEvents.push(e.code));
      stale.connect({ host: 'allowed.example.test', port: 443, autoSelectFamily: false, lookup: (_h, _o, cb) => setImmediate(() => cb(Object.assign(new Error('nope'), { code: 'ENOTFOUND' }))) });
      staleCb(null, '192.0.2.1', 4);
      await new Promise((res) => setTimeout(res, 25));
      stale.destroy();
      assert.deepEqual(staleEvents, ['ENOTFOUND']);
      // Mock-socket interceptor delegating an unmatched HTTP request to a real passthrough socket stays blocked.
      const realConnect = net.Socket.prototype.connect;
      const mockLookup = (_h, o, cb) => {
        const fn = typeof o === 'function' ? o : cb;
        process.nextTick(() => fn(null, o && o.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4));
      };
      const http = require('node:http');
      await new Promise((resolve, reject) => {
        const orig = net.Socket.prototype.connect;
        net.Socket.prototype.connect = function intercept(...args) {
          const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
          if (opts && opts.host === 'passthrough-denied.test') {
            this.prependOnceListener('connectionAttempt', () => {
              this._handle.connect = this._handle.connect6 = () => {
                // Unmatched: delegate to a real passthrough socket via original guarded connect.
                const pass = new net.Socket();
                pass.on('error', (err) => this.destroy(err));
                realConnect.call(pass, { host: 'passthrough-denied.test', port: 80 });
                return 0;
              };
            });
            return realConnect.call(this, { ...opts, lookup: mockLookup });
          }
          return orig.apply(this, args);
        };
        http.get('http://passthrough-denied.test/').on('error', (err) => {
          net.Socket.prototype.connect = orig;
          try {
            assert.equal(err.code, 'EACCES');
            assert.match(err.message, /Outbound HTTP\\/HTTPS egress to passthrough-denied\\.test is blocked/);
            resolve();
          } catch (e) { reject(e); }
        });
      });
      console.log('DENY_OK');
    })().catch((e) => { console.error(e); process.exit(1); });
  `);
  assert.equal(denyResult.status, 0, denyResult.stderr);
  assert.match(denyResult.stdout, /DENY_OK/u);
  const egressLines = readFileSync(logPath, 'utf8').trim().split('\n');
  const ghLines = readFileSync(ghLogPath, 'utf8').trim().split('\n');
  const count = (lines: string[], entry: string) => lines.filter((l) => l === entry).length;
  for (const host of [
    '198.51.100.3',
    '198.51.100.1',
    '2001:db8::1',
    'evil-pub.test',
    'evil-lo.test',
    '198.51.100.4',
    'github.com',
    'api.github.com',
    'dns-denied.test',
    '198.51.100.5',
    '198.51.100.6',
    '198.51.100.7',
    '198.51.100.8',
    'reuse-denied-1.test',
    'reuse-denied-2.test',
    'reuse-denied-3.test',
    'cancel-denied.test',
    'passthrough-denied.test',
  ]) {
    assert.equal(count(egressLines, `node denied_host ${host}`), 1, `egress log count for ${host}`);
  }
  assert.equal(count(ghLines, 'node denied_host github.com'), 1);
  assert.equal(count(ghLines, 'node denied_host api.github.com'), 1);
});
