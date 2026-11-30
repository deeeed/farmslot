import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { RECIPE_PROTOCOL_SCHEMA_URL, type RecipeActionManifestDocument } from '@farmslot/protocol';

import { runRecipeCli } from '../src/cli.js';
import { validateRecipeAdapterAware } from '../src/harness/recipe-validation.js';
import { lintRecipe } from '../src/lint.js';

const MANIFEST = JSON.parse(
  readFileSync(
    new URL('../../../docs/examples/recipes/farmslot-v1.action-manifest.json', import.meta.url),
    'utf8',
  ),
) as RecipeActionManifestDocument;

test('recipe lint CLI accepts required fixture_path and rejects redacted root params', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'recipe-cli-lint-redacted-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fixtureRecipePath = path.join(root, 'fixture-ref.recipe.json');
  await writeFile(
    fixtureRecipePath,
    JSON.stringify({
      $schema: RECIPE_PROTOCOL_SCHEMA_URL,
      paramsSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['fixture_path'],
        properties: {
          fixture_path: { type: 'string' },
        },
      },
      workflow: {
        entry: 'read',
        nodes: {
          read: { action: 'command', cmd: 'echo ok', intent: 'Sign in with fixture', next: 'done' },
          done: { action: 'end', status: 'pass' },
        },
      },
    }),
  );

  const secretRecipePath = path.join(root, 'secret-param.recipe.json');
  await writeFile(
    secretRecipePath,
    JSON.stringify({
      $schema: RECIPE_PROTOCOL_SCHEMA_URL,
      paramsSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['password'],
        properties: {
          password: { type: 'string' },
        },
      },
      workflow: {
        entry: 'read',
        nodes: {
          read: { action: 'command', cmd: 'echo ok', intent: 'Sign in with secret', next: 'done' },
          done: { action: 'end', status: 'pass' },
        },
      },
    }),
  );

  const goodLint = await lintRecipe({ recipePath: fixtureRecipePath });
  assert.equal(goodLint.status, 'valid');

  const badLint = await lintRecipe({ recipePath: secretRecipePath });
  assert.equal(badLint.status, 'invalid');
  assert.ok(
    badLint.findings.some(
      (finding) =>
        finding.code === 'recipe.redacted_param_name' &&
        finding.path === 'paramsSchema.properties.password',
    ),
  );

  // Exercise the real CLI command (`recipe lint`) for the documented authoring command.
  const runLintCli = async (filePath: string) => {
    const lines: string[] = [];
    const originalLog = console.log;
    const originalExitCode = process.exitCode;
    process.exitCode = 0;
    console.log = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(' '));
    };
    try {
      await runRecipeCli(['lint', filePath, '--json']);
      return {
        exitCode: process.exitCode ?? 0,
        output: JSON.parse(lines.join('\n')) as {
          status?: string;
          findings?: Array<{ code?: string; path?: string }>;
        },
      };
    } finally {
      console.log = originalLog;
      process.exitCode = originalExitCode;
    }
  };

  const goodCli = await runLintCli(fixtureRecipePath);
  assert.equal(goodCli.exitCode, 0);
  assert.equal(goodCli.output.status, 'valid');

  const badCli = await runLintCli(secretRecipePath);
  assert.equal(badCli.exitCode, 1);
  assert.equal(badCli.output.status, 'invalid');
  assert.ok(
    badCli.output.findings?.some(
      (finding) =>
        finding.code === 'recipe.redacted_param_name' &&
        finding.path === 'paramsSchema.properties.password',
    ),
  );
});

test('adapter-aware proof lint checks redacted params on the recorded root recipe, not child dependencies', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'recipe-cli-dep-redacted-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'recipes'), { recursive: true });
  await writeFile(
    path.join(root, 'recipes', 'child.recipe.json'),
    JSON.stringify({
      $schema: RECIPE_PROTOCOL_SCHEMA_URL,
      paramsSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['token_count'],
        properties: {
          token_count: { type: 'string' },
        },
      },
      workflow: {
        entry: 'step',
        nodes: {
          step: {
            action: 'watch_logs',
            path: 'app.log',
            timeout_ms: 1000,
            contains: '{{params.token_count}}',
            intent: 'Read child token count',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
      },
    }),
  );

  const rootRecipe = {
    $schema: RECIPE_PROTOCOL_SCHEMA_URL,
    paramsSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        fixture_path: { type: 'string', default: 'fixtures/sign-in.json' },
      },
    },
    workflow: {
      entry: 'call-child',
      nodes: {
        'call-child': {
          action: 'call',
          ref: 'child',
          params: { token_count: '3' },
          intent: 'Call child helper with computed value',
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      },
    },
  };

  const result = await validateRecipeAdapterAware(
    'core',
    rootRecipe,
    MANIFEST,
    [{ name: 'demo', root }],
    undefined,
    { fixture_path: 'fixtures/sign-in.json' },
    false,
    true,
  );
  assert.equal(result.status, 'valid', JSON.stringify(result.findings));
});

test('adapter-aware proof lint rejects root effective parameter values that would be redacted', async () => {
  const indexRecipe = {
    $schema: RECIPE_PROTOCOL_SCHEMA_URL,
    paramsSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        api_key_index: { type: 'integer', default: 0 },
      },
    },
    workflow: {
      entry: 'done',
      nodes: {
        done: { action: 'end', status: 'pass' },
      },
    },
  };

  const negative = await validateRecipeAdapterAware(
    'core',
    indexRecipe,
    MANIFEST,
    undefined,
    undefined,
    { api_key_index: -1 },
    false,
    true,
  );
  assert.equal(negative.status, 'invalid');
  assert.ok(
    negative.findings.some(
      (finding) =>
        finding.code === 'recipe.redacted_param_value' && finding.path === 'params.api_key_index',
    ),
    JSON.stringify(negative.findings),
  );

  const nonNegative = await validateRecipeAdapterAware(
    'core',
    indexRecipe,
    MANIFEST,
    undefined,
    undefined,
    { api_key_index: 0 },
    false,
    true,
  );
  assert.equal(nonNegative.status, 'valid', JSON.stringify(nonNegative.findings));
});
