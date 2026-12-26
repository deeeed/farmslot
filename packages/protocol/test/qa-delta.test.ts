import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decideQaDelta,
  highImpactChange,
  type PriorQaReference,
  type QaDeltaFacts,
  renderQaDeltaPolicy,
  renderQaVerdicts,
} from '../src/index.js';

test('shared, core, config, lockfile, build and submodule changes are high impact', () => {
  for (const [path, kind] of [
    ['yarn.lock', 'lockfile'],
    ['ios/Podfile.lock', 'lockfile'],
    ['package-lock.json', 'lockfile'],
    ['pnpm-lock.yaml', 'lockfile'],
    ['bun.lockb', 'lockfile'],
    ['Package.resolved', 'lockfile'],
    ['go.sum', 'lockfile'],
    ['package.json', 'build'],
    ['Dockerfile', 'build'],
    ['pom.xml', 'build'],
    ['src/App.csproj', 'build'],
    ['turbo.json', 'build'],
    ['android/app/build.gradle', 'build'],
    ['ios/App/AppDelegate.swift', 'build'],
    ['scripts/run.mjs', 'build'],
    ['.github/workflows/ci.yml', 'config'],
    ['.eslintrc.js', 'config'],
    ['tsconfig.base.json', 'config'],
    ['metro.config.js', 'config'],
    ['src/settings/index.ts', 'config'],
    ['app/core/Engine.ts', 'shared or core'],
    ['src/shared-ui/button.tsx', 'shared or core'],
    ['src/orders/orderUtils.ts', 'shared or core'],
    ['packages/api/src/index.ts', 'shared or core'],
  ] as const)
    assert.equal(highImpactChange({ path }), kind, path);
  assert.equal(highImpactChange({ path: 'theme', submodule: true }), 'submodule');
  for (const path of ['src/orders/Order.tsx', 'app/clock/Block.ts', 'docs/orders.md'])
    assert.equal(highImpactChange({ path }), undefined, path);
});

test('the decision names the changed files and renders apart from a fresh pass', () => {
  const facts: QaDeltaFacts = {
    headSha: 'a'.repeat(40),
    deltaRelation: 'fast-forward',
    deltaFiles: [{ path: 'src/Order.ts' }],
    provedCases: [{ caseId: 'one', recipeDigest: 'digest' }],
    sameInputs: true,
    sameTemplate: true,
    sameCriteria: true,
  };
  const kept = decideQaDelta(facts);
  assert.equal(kept.policy, 'delta-only');
  assert.deepEqual(kept.carryForwardCases, facts.provedCases);
  const deltaFiles = Array.from({ length: 7 }, (_, index) => ({ path: `lib/${index}.ts` }));
  const upgraded = decideQaDelta({ ...facts, deltaFiles });
  assert.equal(upgraded.policy, 'replay-all');
  assert.match(upgraded.upgradeReason!.detail, /lib\/0\.ts \(shared or core\).* and 2 more\.$/);

  const prior: PriorQaReference = {
    version: 1,
    runId: 'prior',
    headSha: 'c'.repeat(40),
    baseSha: 'b'.repeat(40),
    stagedDir: 'inputs/prior-qa',
    draftsDigest: 'digest',
    priorStatus: 'done',
  };
  assert.equal(renderQaDeltaPolicy(prior), undefined);
  const requested = { ...prior, requestedDeltaPolicy: 'delta-only' as const };
  assert.equal(renderQaDeltaPolicy(requested), 'delta-only');
  assert.match(renderQaDeltaPolicy({ ...requested, delta: upgraded })!, /^replay-all \(upgraded/);
  assert.equal(renderQaVerdicts(2, facts.headSha!), 'QA: 2 PASS at aaaaaaaaa');
});
