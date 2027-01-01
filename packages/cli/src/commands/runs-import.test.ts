import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { Command } from 'commander';

import { RUN_BUNDLE_IMPORT_HTTP_PATH, type RunBundleImportResult } from '@farmslot/protocol';
import { packTask, type PackTaskScrubber } from '@farmslot/run-bundle';

import { resolveGatewayTarget, saveProfiles } from '../gateway-profiles.js';
import { loadCheckoutEnv } from '../onboarding/env-file.js';
import { OutputContext } from '../output.js';

import { registerRunsCommand } from './runs.js';
import { buildRunBundleImportUrl, uploadRunBundleToGateway } from './runs-import.js';

const NOOP_SCRUBBER: PackTaskScrubber = {
  text: (content) => ({ text: content }),
  name: (name) => ({ text: name }),
};

function createFixtureBundle(dir: string): string {
  const taskDir = path.join(dir, 'task');
  mkdirSync(path.join(taskDir, 'inputs'), { recursive: true });
  writeFileSync(path.join(taskDir, 'TASK.md'), '# Task\n\n## Description\n\nCLI import.\n');
  writeFileSync(path.join(taskDir, 'CHECKLIST.md'), '- [x] Done\n');
  writeFileSync(
    path.join(taskDir, 'SIGNAL.json'),
    JSON.stringify({ status: 'complete', timestamp: '2026-12-01T12:00:00.000Z' }),
  );
  writeFileSync(
    path.join(taskDir, 'inputs', 'handoff.json'),
    JSON.stringify({
      attemptId: 'attempt-cli-import-1',
      project: 'demo',
      repo: 'owner/demo',
      flow: 'dev',
      startedAt: '2026-12-01T11:00:00.000Z',
      task: { title: 'CLI remote import fixture' },
    }),
  );
  const out = path.join(dir, 'skill.farmrun');
  packTask({ taskDir, outputPath: out, scrubber: NOOP_SCRUBBER });
  return out;
}

function createProgram(): Command {
  const program = new Command();
  program
    .option('--url <url>')
    .option('--gateway <name>')
    .option('--json')
    .option('--timeout <ms>', 'timeout', '5000');
  registerRunsCommand(program);
  return program;
}

test('runs import honors active default profile and streams archive over authenticated HTTP', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'cli-runs-import-default-'));
  const savedEnv = {
    FARMSLOT_HOME: process.env.FARMSLOT_HOME,
    FARMSLOT_URL: process.env.FARMSLOT_URL,
    GW_URL: process.env.GW_URL,
    GATEWAY_URL: process.env.GATEWAY_URL,
    FARMSLOT_NATIVE_SESSION_ID: process.env.FARMSLOT_NATIVE_SESSION_ID,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  const bundlePath = createFixtureBundle(root);
  const expectedBytes = readFileSync(bundlePath);

  let receivedAuth: string | undefined;
  let receivedUrl: string | undefined;
  let receivedBody = Buffer.alloc(0);

  const server = createServer((req, res) => {
    receivedAuth = req.headers.authorization;
    receivedUrl = req.url;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      receivedBody = Buffer.concat(chunks);
      const payload: RunBundleImportResult = {
        manifest: {
          version: 1,
          profile: 'reference',
          exportedAt: '2026-12-01T12:00:00.000Z',
          bundleId: 'bundle-remote',
          source: { farmslotRoot: 'skill-only', runIds: ['r1'] },
          remapPolicy: 'remap-ids',
          runs: [],
          entries: {},
        },
        importedRunIds: ['remote-imported-1'],
        idMap: { r1: 'remote-imported-1' },
        packagePaths: [],
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const home = path.join(root, 'home');
  mkdirSync(home, { recursive: true });
  saveProfiles(
    {
      active: 'macpro',
      gateways: {
        macpro: {
          url: `ws://127.0.0.1:${port}`,
          authMode: 'token',
          secret: 'tok-active-profile',
        },
      },
    },
    path.join(home, 'gateways.json'),
  );

  process.env.FARMSLOT_HOME = home;
  delete process.env.FARMSLOT_URL;
  delete process.env.GW_URL;
  delete process.env.GATEWAY_URL;
  delete process.env.FARMSLOT_NATIVE_SESSION_ID;

  const emitted: unknown[] = [];
  t.mock.method(OutputContext.prototype, 'writeJson', (data: unknown) => {
    emitted.push(data);
  });
  const program = createProgram();
  await program.parseAsync(['node', 'farmslot', '--json', 'runs', 'import', bundlePath]);

  assert.equal(receivedAuth, 'Bearer tok-active-profile');
  assert.equal(receivedUrl, `${RUN_BUNDLE_IMPORT_HTTP_PATH}?mode=seed`);
  assert.deepEqual(receivedBody, expectedBytes);
  assert.equal(emitted.length, 1);
  const envelope = emitted[0] as { status: string; data?: RunBundleImportResult };
  assert.equal(envelope.status, 'ok');
  assert.deepEqual(envelope.data?.importedRunIds, ['remote-imported-1']);
});

test('runs import honors GATEWAY_URL env var (over checkout-derived GW_URL) without redirecting unrelated commands', (t) => {
  const checkout = mkdtempSync(path.join(tmpdir(), 'cli-runs-import-checkout-'));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  writeFileSync(path.join(checkout, '.env.ports'), 'GATEWAY_PORT=7801\n');
  const env: NodeJS.ProcessEnv = { GATEWAY_URL: 'ws://macpro.tailnet.example:7801' };
  loadCheckoutEnv(checkout, env);
  const profiles = {
    active: 'local',
    gateways: {
      local: { url: 'ws://localhost:7777', authMode: 'token' as const, secret: 'local-tok' },
      macpro: {
        url: 'ws://macpro.tailnet.example:7801',
        authMode: 'token' as const,
        secret: 'macpro-tok',
      },
    },
  };
  // runs import opts into GATEWAY_URL and beats checkout-derived GW_URL.
  const importTarget = resolveGatewayTarget({ allowGatewayUrl: true }, env, profiles);
  assert.equal(importTarget.source, 'env');
  assert.equal(importTarget.profileName, 'macpro');
  assert.deepEqual(importTarget.credential, { token: 'macpro-tok' });

  // Unrelated commands ignore GATEWAY_URL (keep active profile when no GW_URL is set).
  const defaultTarget = resolveGatewayTarget(
    {},
    { GATEWAY_URL: 'ws://macpro.tailnet.example:7801' },
    profiles,
  );
  assert.equal(defaultTarget.source, 'active-profile');
  assert.equal(defaultTarget.profileName, 'local');
});

test('runs import preserves proxy path prefixes and query routing params, and rejects --root without --local', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'cli-runs-import-routed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bundlePath = createFixtureBundle(root);

  assert.equal(
    buildRunBundleImportUrl('wss://proxy.example/farm/ws?route=alpha', 'reference-only', true),
    `https://proxy.example/farm${RUN_BUNDLE_IMPORT_HTTP_PATH}?route=alpha&mode=reference-only&force=1`,
  );

  let serverHits = 0;
  let receivedUrl: string | undefined;
  const server = createServer((req, res) => {
    serverHits += 1;
    receivedUrl = req.url;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          manifest: {
            version: 1,
            profile: 'reference',
            exportedAt: '2026-12-01T12:00:00.000Z',
            bundleId: 'bundle-routed',
            source: { farmslotRoot: 'skill-only', runIds: ['r1'] },
            remapPolicy: 'remap-ids',
            runs: [],
            entries: {},
          },
          importedRunIds: ['routed-1'],
          idMap: {},
          packagePaths: [],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  await uploadRunBundleToGateway({
    target: { url: `ws://127.0.0.1:${port}/farm/ws?route=alpha`, credential: { token: 'tok' } },
    client: { currentCredentials: async () => ({ token: 'tok' }) },
    bundlePath,
    mode: 'seed',
  });
  assert.equal(serverHits, 1);
  assert.equal(receivedUrl, `/farm${RUN_BUNDLE_IMPORT_HTTP_PATH}?route=alpha&mode=seed`);

  // --root without --local must fail before touching any gateway or making an HTTP call.
  const emitted: unknown[] = [];
  t.mock.method(OutputContext.prototype, 'writeJson', (data: unknown) => {
    emitted.push(data);
  });
  const savedExitCode = process.exitCode;
  try {
    const program = createProgram();
    await program.parseAsync([
      'node',
      'farmslot',
      '--json',
      '--url',
      `ws://127.0.0.1:${port}`,
      'runs',
      'import',
      bundlePath,
      '--root',
      root,
    ]);
  } finally {
    process.exitCode = savedExitCode;
  }
  assert.equal(serverHits, 1, '--root without --local must not make an HTTP request');
  const envelope = emitted[0] as { status: string; error?: { message?: string } };
  assert.equal(envelope.status, 'error');
  assert.match(envelope.error?.message ?? '', /--root requires --local/);
});

test('runs import --local imports into local filesystem without touching any gateway', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'cli-runs-import-local-'));
  const savedHome = process.env.FARMSLOT_HOME;
  t.after(() => {
    if (savedHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = savedHome;
    rmSync(root, { recursive: true, force: true });
  });

  const bundlePath = createFixtureBundle(root);
  const farm = path.join(root, 'farm');
  const home = path.join(root, 'home');
  mkdirSync(path.join(farm, '.runs'), { recursive: true });
  mkdirSync(path.join(farm, 'scripts'), { recursive: true });
  mkdirSync(path.join(farm, 'services', 'gateway'), { recursive: true });
  writeFileSync(path.join(farm, 'CLAUDE.md'), '# test\n');
  writeFileSync(path.join(farm, 'scripts', 'dev.sh'), '#!/bin/sh\n');
  writeFileSync(path.join(farm, 'services', 'gateway', 'package.json'), '{}\n');
  mkdirSync(home, { recursive: true });
  // Even a corrupt gateways.json must not interfere with --local.
  writeFileSync(path.join(home, 'gateways.json'), '{corrupt');
  process.env.FARMSLOT_HOME = home;

  const emitted: unknown[] = [];
  t.mock.method(OutputContext.prototype, 'writeJson', (data: unknown) => {
    emitted.push(data);
  });
  const program = createProgram();
  await program.parseAsync([
    'node',
    'farmslot',
    '--json',
    'runs',
    'import',
    bundlePath,
    '--local',
    '--root',
    farm,
  ]);

  assert.equal(emitted.length, 1);
  const envelope = emitted[0] as {
    status: string;
    data?: RunBundleImportResult;
    error?: { message?: string };
  };
  assert.equal(envelope.status, 'ok', envelope.error?.message);
  assert.equal(envelope.data?.importedRunIds.length, 1);
  assert.ok(existsSync(path.join(farm, '.runs', `${envelope.data!.importedRunIds[0]}.json`)));

  // --local cannot be combined with --gateway or --url.
  emitted.length = 0;
  const savedExitCode = process.exitCode;
  try {
    const conflictProgram = createProgram();
    await conflictProgram.parseAsync([
      'node',
      'farmslot',
      '--json',
      '--gateway',
      'macpro',
      'runs',
      'import',
      bundlePath,
      '--local',
    ]);
  } finally {
    process.exitCode = savedExitCode;
  }
  const conflictEnvelope = emitted[0] as { status: string; error?: { message?: string } };
  assert.equal(conflictEnvelope.status, 'error');
  assert.match(conflictEnvelope.error?.message ?? '', /--local cannot be combined/);
});

test('uploadRunBundleToGateway surfaces gateway HTTP error messages cleanly', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'cli-runs-upload-err-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bundlePath = createFixtureBundle(root);

  await assert.rejects(
    uploadRunBundleToGateway({
      target: { url: 'ws://remote.example:7801', credential: { token: 'tok' } },
      client: { currentCredentials: async () => ({ token: 'tok' }) },
      bundlePath,
      mode: 'seed',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: 'Bundle archive exceeds maximum allowed upload size' }),
          {
            status: 413,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
    }),
    /exceeds maximum allowed upload size/,
  );
});
