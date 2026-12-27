import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { makeVars } from '../runners/test-fixtures.js';

import { removeCheckoutRecipeHarness } from './recipe-harness-ops.js';

function checkout(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'recipe-harness-ops-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "it's a slot");
  mkdirSync(repo);
  const vars = { ...makeVars(), host: 'localhost', machine: os.hostname(), remoteRepo: repo };
  return { root, repo, remove: () => removeCheckoutRecipeHarness(vars) };
}

test('the default and the configured harness roots are both removed, and nothing else', async (t) => {
  const previous = process.env.RECIPE_HARNESS_ROOT;
  process.env.RECIPE_HARNESS_ROOT = 'temp/other/harness';
  t.after(() => {
    if (previous === undefined) delete process.env.RECIPE_HARNESS_ROOT;
    else process.env.RECIPE_HARNESS_ROOT = previous;
  });
  const { repo, remove } = checkout(t);
  const roots = ['temp/recipe/harness', 'temp/other/harness'].map((root) => path.join(repo, root));
  for (const root of roots) mkdirSync(path.join(root, 'mobile/runner/bin'), { recursive: true });
  mkdirSync(path.join(repo, 'temp/recipe/runtime'));
  await remove();
  for (const root of roots) assert.equal(existsSync(root), false);
  assert.equal(existsSync(path.join(repo, 'temp/recipe/runtime')), true);
  await remove();
});

test('a harness outside the checkout survives a symlinked parent or root', async (t) => {
  const { root, repo, remove } = checkout(t);
  const shared = path.join(root, 'shared/harness');
  mkdirSync(shared, { recursive: true });
  mkdirSync(path.join(repo, 'temp'));
  symlinkSync(path.dirname(shared), path.join(repo, 'temp/recipe'));
  await assert.rejects(remove(), /temp\/recipe is a symlink/);
  assert.equal(existsSync(shared), true);
  rmSync(path.join(repo, 'temp/recipe'));
  mkdirSync(path.join(repo, 'temp/recipe'));
  symlinkSync(shared, path.join(repo, 'temp/recipe/harness'));
  await remove();
  assert.equal(existsSync(shared), true);
  assert.equal(existsSync(path.join(repo, 'temp/recipe/harness')), false);
});
