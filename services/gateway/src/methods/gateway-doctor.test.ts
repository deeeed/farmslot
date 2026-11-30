import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { GatewayDoctorParams } from '@farmslot/protocol';
import { configureProjectSources } from '@farmslot/slot-config';

import { gatewayDoctor, readinessSection, runBundleSpoolCheck } from './gateway-doctor.js';

test('gatewayDoctor returns a gateway-owned catalog without running checks', async () => {
  const result = await gatewayDoctor({ run: false });

  assert.deepEqual(
    result.availableSections.map((section) => section.id),
    ['gateway', 'workspace', 'readiness', 'capture', 'browser', 'simulator', 'android'],
  );
  assert.deepEqual(result.requestedSectionIds, [
    'gateway',
    'workspace',
    'readiness',
    'capture',
    'browser',
    'simulator',
    'android',
  ]);
  assert.equal(result.sections.length, 0);
  assert.deepEqual(result.summary, { ok: 0, warn: 0, fail: 0 });
  assert.ok(result.availableSections.every((section) => section.label && section.description));
});

test('gatewayDoctor validates requested sections and preserves gateway catalog order', async () => {
  const result = await gatewayDoctor({ run: false, sectionIds: ['android', 'gateway', 'android'] });

  assert.deepEqual(result.requestedSectionIds, ['gateway', 'android']);
});

test('gatewayDoctor rejects unknown section ids with a clear API error', async () => {
  const params = { run: false, sectionId: 'not-a-section' } as unknown as GatewayDoctorParams;

  await assert.rejects(() => gatewayDoctor(params), /Unknown gateway\.doctor sectionId/);
});

test('the run-bundle spool check warns while bundles wait or the cold store is offline and fails at its cap', () => {
  const idle = runBundleSpoolCheck({ root: '/spool', bundles: 0, bytes: 0, maxBytes: 1024 ** 2 });
  assert.equal(idle.ok, true);
  assert.equal(idle.warn, undefined);
  const offline = runBundleSpoolCheck({
    root: '/spool',
    bundles: 2,
    bytes: 512 * 1024,
    maxBytes: 1024 ** 2,
    coldOffline: 'Storage unavailable: /Volumes/archive is not mounted.',
  });
  assert.equal(offline.ok, true);
  assert.equal(offline.warn, true);
  assert.match(offline.detail ?? '', /2 bundle\(s\) pending archive, 0\.5 MiB of 1\.0 MiB/);
  assert.match(offline.detail ?? '', /Cold store offline: .*not mounted/);
  assert.match(offline.hint ?? '', /Reconnect/);
  const full = runBundleSpoolCheck({
    root: '/spool',
    bundles: 3,
    bytes: 1024 ** 2,
    maxBytes: 1024 ** 2,
  });
  assert.equal(full.ok, false);
  const corrupt = runBundleSpoolCheck({
    root: '/spool',
    bundles: 0,
    bytes: 0,
    maxBytes: 1024 ** 2,
    error: 'Run bundle spool belongs to a different Run store.',
  });
  assert.equal(corrupt.ok, false);
  assert.match(corrupt.detail ?? '', /Spool unreadable: .*different Run store/);
});

test('the readiness section maps shared requires checks to doctor checks with fixes', async () => {
  const section = await readinessSection(async () => ({
    status: 'red',
    projectsDir: '/farm/projects',
    summary: { green: 1, yellow: 1, red: 1 },
    projects: [
      {
        project: 'app-farm',
        status: 'red',
        checks: [
          {
            id: 'app-farm:tool:git',
            kind: 'tool',
            name: 'git',
            status: 'green',
            detail: 'git 2.44.0',
          },
          {
            id: 'app-farm:env:SKILLS',
            kind: 'env',
            name: 'SKILLS',
            status: 'yellow',
            detail: 'SKILLS unset; detected /home/me/skills',
            fix: 'export SKILLS=/home/me/skills',
          },
          {
            id: 'app-farm:tool:mm-harness',
            kind: 'tool',
            name: 'mm-harness',
            status: 'red',
            detail: 'mm-harness not found on PATH',
            fix: 'npm i -g mm-harness',
            hint: 'needed for perps recipes',
          },
        ],
      },
    ],
  }));
  assert.equal(section.id, 'readiness');
  assert.deepEqual(
    section.checks.map((check) => [check.label, check.ok, check.warn ?? false, check.hint]),
    [
      ['app-farm: tool git', true, false, undefined],
      ['app-farm: env SKILLS', true, true, 'export SKILLS=/home/me/skills'],
      ['app-farm: tool mm-harness', false, false, 'npm i -g mm-harness  needed for perps recipes'],
    ],
  );
  const empty = await readinessSection(async () => ({
    status: 'green',
    projectsDir: '/farm/projects',
    summary: { green: 0, yellow: 0, red: 0 },
    projects: [],
  }));
  assert.deepEqual(
    empty.checks.map((check) => [check.id, check.ok]),
    [['readiness:none', true]],
  );
});

test('the default readiness section reads the gateway project selection and its own env only', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'fs-gw-readiness-'));
  const previous = process.env.FARMSLOT_PROJECTS_DIR;
  process.env.FARMSLOT_PROJECTS_DIR = root;
  process.env.FS_GW_READINESS_GATEWAY = 'set';
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_PROJECTS_DIR;
    else process.env.FARMSLOT_PROJECTS_DIR = previous;
    delete process.env.FS_GW_READINESS_GATEWAY;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(path.join(root, 'app-farm'));
  writeFileSync(
    path.join(root, 'app-farm', 'project.json'),
    JSON.stringify({
      name: 'app-farm',
      requires: {
        tools: [{ command: 'git' }, { command: 'fs-no-such-tool-xyz' }],
        env: [
          { name: 'FS_GW_READINESS_GATEWAY', scope: 'gateway' },
          { name: 'FS_GW_READINESS_NODE', scope: 'node' },
        ],
      },
    }),
  );
  mkdirSync(path.join(root, 'no-config'));
  const section = await readinessSection();
  assert.deepEqual(
    section.checks.map((check) => [check.label, check.ok, check.warn ?? false]),
    [
      ['app-farm: tool git', true, false],
      ['app-farm: tool fs-no-such-tool-xyz', false, false],
      ['app-farm: env FS_GW_READINESS_GATEWAY', true, false],
      ['app-farm: env FS_GW_READINESS_NODE', true, true],
    ],
  );
  assert.match(section.checks[3].detail, /unknown: the node environment is not readable here/);
});

test('readiness of a source-bound pack starts no source work of its own', async () => {
  let sourceReads = 0;
  // Declared after the legacy test: configured sources stay set for the rest of this file.
  configureProjectSources(
    async () => {
      sourceReads++;
      throw new Error('readiness must not lock or materialize sources');
    },
    () => ['bound'],
  );
  const section = await readinessSection();
  assert.equal(sourceReads, 0);
  assert.deepEqual(
    section.checks.map((check) => [check.label, check.ok]),
    [['bound: requires requires', false]],
  );
  assert.match(section.checks[0].detail, /has not loaded bound's source yet/);
});
