import assert from 'node:assert/strict';
import test from 'node:test';

import { formatCheckIgnoreProblem } from './lib/prettier-ignore-path.mjs';

const check = (script, ownIgnore) =>
  formatCheckIgnoreProblem({ repoRoot: '/repo', workspaceDir: 'packages/x', script, ownIgnore });

test('a workspace format check must name the root .prettierignore', () => {
  assert.match(check('prettier --check .'), /packages\/x\/package\.json format:check/);
  assert.match(check('prettier --check --ignore-path .prettierignore .', 'dist/\n'), /dist/);
  assert.match(check('prettier --check --ignore-path ../.prettierignore .'), /dist/);
  assert.equal(check('prettier --check --ignore-path ../../.prettierignore .'), undefined);
  assert.equal(check('prettier --check --ignore-path=../../.prettierignore .'), undefined);
});

test('its own .prettierignore that ignores dist/ also covers it, and non-prettier scripts are skipped', () => {
  assert.equal(check('prettier --check --ignore-unknown .', 'node_modules/\ndist/\n'), undefined);
  assert.match(check('prettier --check .', '.omc/\n'), /dist/);
  assert.equal(check('biome format .'), undefined);
  assert.equal(check(undefined), undefined);
});
