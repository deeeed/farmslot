import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  discoverTypecheckWorkspaces,
  expandWorkspaceTypecheckScript,
  parseCliArgs,
  runWithConcurrency,
} from './run-typecheck.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('discoverTypecheckWorkspaces finds all 25 TypeScript workspaces including previously skipped packages', () => {
  const workspaces = discoverTypecheckWorkspaces(REPO_ROOT);
  const names = workspaces.map((ws) => ws.name);
  assert.equal(
    workspaces.length,
    25,
    `expected all 25 TS workspaces, found ${workspaces.length}: ${names.join(', ')}`,
  );
  for (const required of [
    '@farmslot/gateway',
    '@farmslot/node',
    '@farmslot/mobile',
    '@farmslot/command-center-ui',
    '@farmslot/protocol',
    '@farmslot/agent-runtime',
    '@farmslot/review-dispatch',
    '@farmslot/slot-config',
    '@farmslot/run-bundle',
    '@farmslot/adapter-web',
    '@farmslot/adapter-node',
    '@farmslot/adapter-rn',
    '@farmslot/adapter-sdk',
    '@farmslot/capabilities',
    '@farmslot/credential-store',
    '@farmslot/evidence-viewer',
    '@farmslot/handoff',
    '@farmslot/local-store',
    '@farmslot/pi-extension',
    '@farmslot/recipe-cli',
    '@farmslot/recipe-runner',
    '@farmslot/skills',
    '@farmslot/theme',
    '@farmslot/trace-scrubber',
    '@farmslot/cli',
  ]) {
    assert.ok(names.includes(required), `missing workspace ${required}`);
  }
  assert.ok(
    !names.includes('@farmslot/command-center'),
    'legacy meta-aggregator should not be duplicated',
  );
});

test('expandWorkspaceTypecheckScript hoists workspace and self builds to atomic prereqs', () => {
  const expanded = expandWorkspaceTypecheckScript({
    name: '@farmslot/adapter-web',
    scripts: {
      typecheck:
        'yarn workspace @farmslot/adapter-sdk build && tsc --noEmit --project tsconfig.json && yarn build && tsc --project tsconfig.consumer.json',
      build:
        'yarn workspace @farmslot/adapter-sdk build && rm -rf dist && tsc --project tsconfig.build.json',
    },
  });
  assert.deepEqual(expanded.buildPrereqs, ['@farmslot/adapter-sdk', '@farmslot/adapter-web']);
  assert.deepEqual(expanded.steps, [
    'tsc --noEmit --project tsconfig.json',
    'tsc --project tsconfig.consumer.json',
  ]);
});

test('runWithConcurrency bounds in-flight tasks and preserves result ordering', async () => {
  let active = 0;
  let peak = 0;
  const items = [1, 2, 3, 4, 5, 6];
  const results = await runWithConcurrency(items, 2, async (value) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return value * 10;
  });
  assert.equal(peak, 2);
  assert.deepEqual(results, [10, 20, 30, 40, 50, 60]);
});

test('parseCliArgs parses --concurrency, --list, --skip-prereqs, and --only', () => {
  const parsed = parseCliArgs([
    '--concurrency',
    '6',
    '--list',
    '--skip-prereqs',
    '--only=@farmslot/protocol,@farmslot/node',
  ]);
  assert.equal(parsed.concurrency, 6);
  assert.equal(parsed.list, true);
  assert.equal(parsed.skipPrereqs, true);
  assert.deepEqual(parsed.only, ['@farmslot/protocol', '@farmslot/node']);
});
