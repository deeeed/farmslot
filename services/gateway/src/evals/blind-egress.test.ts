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
  options: { env?: Record<string, string>; egressAllowlist?: string[] } = {},
) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'blind-egress-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const capsule = path.join(root, 'capsule');
  const launchDir = path.join(root, '.farmslot-runtime', 'repo', '.agent', '.launch');
  mkdirSync(repo, { recursive: true });
  mkdirSync(capsule, { recursive: true });
  mkdirSync(launchDir, { recursive: true });
  writeFileSync(path.join(capsule, 'state.json'), JSON.stringify({ browserCdpPort: 19444 }) + '\n');
  const spec = {
    repo,
    capsule,
    launchDirs: [launchDir],
    slotResourcePorts: {},
    ...(options.egressAllowlist ? { egressAllowlist: options.egressAllowlist } : {}),
  };
  const prepared = spawnSync(
    'python3',
    [
      '-c',
      "import json, pathlib, runpy, sys; m = runpy.run_path(sys.argv[1], run_name='fixture'); spec = json.loads(sys.argv[2]); m['prepare_boundary'](spec, pathlib.Path(spec['capsule']))",
      blindGitPy,
      JSON.stringify(spec),
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, ...(options.env ?? {}) },
      timeout: 10_000,
    },
  );
  assert.equal(prepared.status, 0, prepared.stderr);
  const tmpLink = path.join(capsule, 'boundary', 'tmp');
  const resolvedTmp = realpathSync(tmpLink);
  t.after(() => rmSync(resolvedTmp, { recursive: true, force: true }));
  return { root, repo, capsule };
}

test('blind-eval capsule blocks non-allowlisted outbound HTTP/HTTPS while keeping localhost and allowlisted endpoints working', async (t) => {
  const { capsule } = prepareCapsuleBoundary(t, {
    env: { LITELLM_URL: 'https://litellm.example.internal/v1' },
    egressAllowlist: ['allowed.example.test'],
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

  const runInBoundary = (cmd: string) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const wrapped = withBlindTrialBoundary(cmd, { capsule, baseSha: 'a'.repeat(40) });
      execFile(
        '/bin/sh',
        ['-c', wrapped],
        {
          encoding: 'utf8',
          env: { PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin', HOME: os.homedir() },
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

  // 1. `curl https://chainid.network/chains.json` is blocked by boundary/bin/curl.
  const blockedCurl = await runInBoundary('curl -sS https://chainid.network/chains.json');
  assert.equal(blockedCurl.status, 1);
  assert.match(blockedCurl.stderr, /Outbound HTTP\/HTTPS egress to chainid\.network is blocked/u);
  assert.match(
    readFileSync(path.join(capsule, 'boundary/egress-attempts.log'), 'utf8'),
    /curl -sS https:\/\/chainid\.network\/chains\.json/u,
  );

  // 2. Proxy-bypass flags (`--noproxy`, `-K`, `--resolve`) are also refused.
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

  // 5. Localhost endpoints work through both `curl` on PATH and `/usr/bin/curl` and Python urllib.
  for (const okCmd of [
    `curl -sS http://127.0.0.1:${port}/chains.json`,
    `curl -sS http://localhost:${port}/chains.json`,
    `/usr/bin/curl -sS http://127.0.0.1:${port}/chains.json`,
    `python3 -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:${port}/chains.json', timeout=2).read().decode())"`,
  ]) {
    const ok = await runInBoundary(okCmd);
    assert.equal(ok.status, 0, `${okCmd}: ${ok.stderr}`);
    assert.match(ok.stdout, /"ok":\s*true/u);
  }

  // 6. Dynamic model endpoint & explicit allowlist reach NO_PROXY and boundary/egress-allowlist.
  const allowlistText = readFileSync(path.join(capsule, 'boundary/egress-allowlist'), 'utf8');
  assert.match(allowlistText, /litellm\.example\.internal/u);
  assert.match(allowlistText, /allowed\.example\.test/u);
  const envOut = await runInBoundary('env');
  assert.equal(envOut.status, 0, envOut.stderr);
  assert.match(envOut.stdout, /^HTTPS_PROXY=http:\/\/127\.0\.0\.1:9$/mu);
  assert.match(envOut.stdout, /^https_proxy=http:\/\/127\.0\.0\.1:9$/mu);
  assert.match(envOut.stdout, /^NO_PROXY=.*litellm\.example\.internal.*allowed\.example\.test/mu);
  assert.match(envOut.stdout, /^no_proxy=.*litellm\.example\.internal.*allowed\.example\.test/mu);

  // 7. Blocked GitHub URLs are also recorded in attempts.log (redacting credentials).
  const ghCurl = await runInBoundary(
    'curl -sS https://user:secret@github.com/owner/repo?token=abc',
  );
  assert.equal(ghCurl.status, 1);
  const attempts = readFileSync(path.join(capsule, 'boundary/attempts.log'), 'utf8');
  assert.match(attempts, /https:\/\/github\.com\/owner\/repo/u);
  assert.doesNotMatch(attempts, /secret|token=abc/u);
});

test('blind Claude PreToolUse guard denies WebSearch and non-allowlisted WebFetch while allowing localhost', (t) => {
  const { capsule } = prepareCapsuleBoundary(t, { egressAllowlist: ['allowed.example.test'] });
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

test('prepareBlindBoundary injects proxy deny and allowlist for native blind workers', async (t) => {
  const { prepareBlindBoundary } =
    await import('../../../../packages/agent-runtime/src/native/blind-boundary.js');
  const { capsule } = prepareCapsuleBoundary(t, { egressAllowlist: ['native.example.test'] });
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
    // Ambient proxy overrides must never survive into the worker.
    HTTP_PROXY: 'http://ambient.proxy:8080',
    NO_PROXY: '*',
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
});
