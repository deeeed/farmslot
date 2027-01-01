import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { GatewayDoctorParams, SourceLock, SourceMaterialization } from '@farmslot/protocol';
import { configureProjectSources, type ProjectSourceContext } from '@farmslot/slot-config';
import { sourceLockDigest } from '@farmslot/slot-config/sources';

import { loadProjectConfigs } from '../fleet/state.js';

import {
  gatewayDoctor,
  providerAuthCheck,
  readinessSection,
  runBundleSpoolCheck,
} from './gateway-doctor.js';

test('gatewayDoctor returns a gateway-owned catalog without running checks', async () => {
  const result = await gatewayDoctor({ run: false });

  assert.deepEqual(
    result.availableSections.map((section) => section.id),
    [
      'gateway',
      'workspace',
      'readiness',
      'capture',
      'browser',
      'simulator',
      'android',
      'node-parity',
      'setup',
    ],
  );
  assert.deepEqual(result.requestedSectionIds, [
    'gateway',
    'workspace',
    'readiness',
    'capture',
    'browser',
    'simulator',
    'android',
    'node-parity',
    'setup',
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

test('providerAuthCheck surfaces ok, warn, and fail states with actionable hints', () => {
  const okCheck = providerAuthCheck({
    ok: true,
    defaultProvider: 'codex-lb',
    checkedProviders: ['codex-lb'],
    issues: [],
  });
  assert.equal(okCheck.id, 'provider-auth');
  assert.equal(okCheck.ok, true);
  assert.equal(okCheck.warn, undefined);
  assert.match(okCheck.detail, /auth present for codex-lb/);

  const errorCheck = providerAuthCheck({
    ok: false,
    defaultProvider: 'codex-lb',
    checkedProviders: ['codex-lb'],
    issues: [
      {
        provider: 'codex-lb',
        requiredEnvVars: ['CODEX_LB_API_KEY'],
        severity: 'error',
        detail: 'CODEX_LB_API_KEY missing in gateway environment (gateway default LLM (codex-lb))',
        hint: 'CODEX_LB_API_KEY missing in gateway environment; add to ~/dev/farmslot/.env or $FARMSLOT_HOME/.env and restart gateway',
        contexts: ['gateway default LLM (codex-lb)'],
      },
    ],
  });
  assert.equal(errorCheck.ok, false);
  assert.equal(errorCheck.warn, undefined);
  assert.match(errorCheck.detail, /CODEX_LB_API_KEY missing/);
  assert.match(errorCheck.hint ?? '', /~\/dev\/farmslot\/\.env or \$FARMSLOT_HOME\/\.env/);

  const warnCheck = providerAuthCheck({
    ok: true,
    defaultProvider: 'anthropic',
    checkedProviders: ['anthropic', 'litellm'],
    issues: [
      {
        provider: 'litellm',
        requiredEnvVars: ['LITELLM_API_KEY'],
        severity: 'warn',
        detail: 'LITELLM_API_KEY missing in gateway environment (app-farm review (pi/litellm/glm))',
        hint: 'LITELLM_API_KEY missing in gateway environment; add to ~/dev/farmslot/.env or $FARMSLOT_HOME/.env and restart gateway',
        contexts: ['app-farm review (pi/litellm/glm)'],
      },
    ],
  });
  assert.equal(warnCheck.ok, true);
  assert.equal(warnCheck.warn, true);
  assert.match(warnCheck.hint ?? '', /LITELLM_API_KEY missing/);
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

/** A verified materialization binding project `bound` to `<root>/bound`. */
function boundSources(root: string): ProjectSourceContext {
  const content: Omit<SourceLock, 'digest'> = {
    schemaVersion: 1,
    context: { project: 'bound' },
    generation: 1,
    declarationRevision: 1,
    pinRevision: 0,
    resolvedAt: '2026-12-01T00:00:00.000Z',
    packBindings: { bound: { sourceId: 'pack', entry: 'bound' } },
    entries: [
      {
        sourceId: 'pack',
        kind: 'pack',
        repo: 'https://example.test/owner/bound',
        declaredRef: 'main',
        effectiveRef: 'main',
        commit: 'a'.repeat(40),
        objectFormat: 'sha1',
        treeDigest: 'b'.repeat(64),
        resolutionGeneration: 1,
        scope: 'farm',
        dependencies: [],
      },
    ],
  };
  const lock = { ...content, digest: sourceLockDigest(content) };
  const materialization: SourceMaterialization = {
    lock,
    roots: { pack: root },
    receiptPath: `/receipts/${lock.digest}.json`,
    receipt: {
      schemaVersion: 1,
      id: 'receipt',
      nodeId: 'gateway',
      lockDigest: lock.digest,
      verifiedAt: content.resolvedAt,
      sources: [],
    },
  };
  return { project: 'bound', pack: lock.packBindings.bound, materialization };
}

test('source-bound readiness grades the observed current source and starts no source work', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'fs-gw-bound-'));
  const previous = process.env.FARMSLOT_PROJECTS_DIR;
  process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_PROJECTS_DIR;
    else process.env.FARMSLOT_PROJECTS_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const projectJson = path.join(root, 'bound', 'project.json');
  mkdirSync(path.dirname(projectJson), { recursive: true });
  const config = JSON.stringify({ name: 'bound', requires: { tools: [{ command: 'git' }] } });
  writeFileSync(projectJson, config);
  let sourceReads = 0;
  let sourceFails = false;
  // Declared after the legacy tests: configured sources stay set for the rest of this file.
  configureProjectSources(
    async () => {
      sourceReads++;
      if (sourceFails) throw new Error('source transition failed');
      return boundSources(realpathSync(root));
    },
    () => ['bound'],
  );
  const rows = async () =>
    (await readinessSection()).checks.map((check) => [check.label, check.ok, check.detail]);

  // Never loaded: reported, not dropped.
  assert.match(String((await rows())[0][2]), /no loaded config for bound's current source/);
  assert.equal(sourceReads, 0);

  await loadProjectConfigs();
  const reads = sourceReads;
  assert.deepEqual(
    (await rows()).map((row) => row.slice(0, 2)),
    [['bound: tool git', true]],
  );
  assert.equal(sourceReads, reads, 'readiness reused the observation');

  // The observed root lost project.json: red, never readiness:none.
  rmSync(projectJson);
  assert.match(String((await rows())[0][2]), /no longer has project\.json/);

  // A failed load of the current source drops the older observation.
  writeFileSync(projectJson, config);
  sourceFails = true;
  await loadProjectConfigs();
  assert.match(String((await rows())[0][2]), /no loaded config for bound's current source/);
});

test('source transition invalidates prior readiness immediately and ignores stale overlapping loads', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'fs-gw-transition-'));
  const previous = process.env.FARMSLOT_PROJECTS_DIR;
  process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_PROJECTS_DIR;
    else process.env.FARMSLOT_PROJECTS_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const v1Root = path.join(root, 'v1');
  const v2Root = path.join(root, 'v2');
  mkdirSync(path.join(v1Root, 'bound'), { recursive: true });
  mkdirSync(path.join(v2Root, 'bound'), { recursive: true });
  writeFileSync(
    path.join(v1Root, 'bound', 'project.json'),
    JSON.stringify({ name: 'bound', requires: { tools: [{ command: 'git' }] } }),
  );
  writeFileSync(
    path.join(v2Root, 'bound', 'project.json'),
    JSON.stringify({
      name: 'bound',
      requires: { tools: [{ command: 'definitely-missing-tool-manual-000232' }] },
    }),
  );

  let currentSelection = 'sel-v1';
  let currentRoot = v1Root;
  let nextResolver: ((value: ProjectSourceContext) => void) | undefined;
  let nextRejecter: ((reason?: unknown) => void) | undefined;
  let holdNext = false;
  let failNow = false;

  configureProjectSources(
    async () => {
      if (holdNext) {
        holdNext = false;
        return new Promise<ProjectSourceContext>((resolve, reject) => {
          nextResolver = resolve;
          nextRejecter = reject;
        });
      }
      if (failNow) throw new Error('transition load failed');
      return boundSources(realpathSync(currentRoot));
    },
    () => ['bound'],
    () => currentSelection,
  );
  const rows = async () =>
    (await readinessSection()).checks.map((check) => [check.label, check.ok, check.detail]);

  // Load v1 (green).
  await loadProjectConfigs();
  assert.deepEqual(
    (await rows()).map((row) => row.slice(0, 2)),
    [['bound: tool git', true]],
  );

  // Transition selection to v2 BEFORE v2 has loaded: readiness must immediately stop grading v1.
  currentSelection = 'sel-v2';
  currentRoot = v2Root;
  assert.match(String((await rows())[0][2]), /no loaded config for bound's current source/);

  // Start an overlapping load for v2 while it is still pending, then start and finish a newer
  // failing load, then resolve the older slow load with v1: the stale completion must NOT publish.
  holdNext = true;
  const slowV1 = loadProjectConfigs();
  const resolveSlowV1 = nextResolver!;
  assert.ok(resolveSlowV1);

  failNow = true;
  await loadProjectConfigs();
  assert.match(String((await rows())[0][2]), /no loaded config for bound's current source/);

  resolveSlowV1(boundSources(realpathSync(v1Root)));
  await slowV1;
  assert.match(String((await rows())[0][2]), /no loaded config for bound's current source/);

  // Start a slow load that will later fail, complete a newer v2 load, then reject the older load:
  // the stale failure must NOT evict v2's observation.
  holdNext = true;
  const slowFail = loadProjectConfigs();
  const rejectSlowFail = nextRejecter!;
  assert.ok(rejectSlowFail);

  failNow = false;
  await loadProjectConfigs();
  assert.deepEqual(
    (await rows()).map((row) => row.slice(0, 2)),
    [['bound: tool definitely-missing-tool-manual-000232', false]],
  );

  rejectSlowFail(new Error('stale failure'));
  await slowFail;
  assert.deepEqual(
    (await rows()).map((row) => row.slice(0, 2)),
    [['bound: tool definitely-missing-tool-manual-000232', false]],
  );
});

test('a capture-helper that another capture is using warns; one that cannot capture fails', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-doctor-capture-'));
  const held = process.env.CAPTURE_HELPER_PATH;
  t.after(() => {
    if (held === undefined) delete process.env.CAPTURE_HELPER_PATH;
    else process.env.CAPTURE_HELPER_PATH = held;
    rmSync(root, { recursive: true, force: true });
  });
  const run = async (...codes: string[]) => {
    const checks = codes.map((code) => ({ code, message: `${code} text`, ok: false }));
    const helper = path.join(root, 'capture-helper');
    writeFileSync(helper, `#!/bin/sh\necho '${JSON.stringify({ checks })}'\nexit 1\n`, {
      mode: 0o755,
    });
    process.env.CAPTURE_HELPER_PATH = helper;
    const { sections } = await gatewayDoctor({ sectionId: 'capture' });
    return sections[0].checks[0];
  };
  const busy = await run('capture_busy');
  assert.deepEqual([busy.ok, busy.warn, busy.detail], [true, true, 'capture_busy text']);
  const denied = await run('capture_busy', 'permission_denied');
  assert.equal(denied.ok, false);
  assert.equal(denied.detail, 'capture_busy text; permission_denied text');
});
