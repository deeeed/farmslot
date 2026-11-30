import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { RECIPE_PROTOCOL_SCHEMA_URL } from '@farmslot/protocol';

import { validateRecipeCliInput } from '../src/cli/support.js';
import { buildHudNode } from '../src/core/hud.js';

test('the recipe CLI exposes authoring warnings and errors at the 80/120 boundaries', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hud-intent-lint-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const length of [80, 81, 120, 121]) {
    const file = path.join(root, `${length}.json`);
    await writeFile(
      file,
      JSON.stringify({
        $schema: RECIPE_PROTOCOL_SCHEMA_URL,
        workflow: {
          entry: 'read',
          nodes: {
            read: { action: 'demo.read', intent: 'x'.repeat(length), next: 'done' },
            done: { action: 'end', status: 'pass' },
          },
        },
      }),
    );
    const result = await validateRecipeCliInput({ recipePath: file });
    const finding = result.findings.find((item) => item.code === 'workflow.intent_too_long');
    assert.equal(finding?.severity, length > 120 ? 'error' : length > 80 ? 'warning' : undefined);
    assert.equal(result.summary.errors, length > 120 ? 1 : 0);
  }
});

test('automatic HUD payload preserves long intent for the renderer instead of cutting it', () => {
  const intent = `Inspect ${'the full visible proof '.repeat(15)}and its final result.`;
  const hud = buildHudNode(
    'running',
    {
      nodeId: 'read',
      action: 'demo.read',
      node: { intent },
      recipe: {},
      index: 1,
      total: 1,
    },
    undefined,
  );
  assert.equal(hud.intent, intent);
  assert.equal(hud.text, intent);
});

test('recipe CLI validate rejects redacted parameter names before execution and accepts fixture references', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'recipe-redacted-param-lint-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const badFile = path.join(root, 'bad.recipe.json');
  await writeFile(
    badFile,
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
          read: { action: 'demo.read', intent: 'Check sign in', next: 'done' },
          done: { action: 'end', status: 'pass' },
        },
      },
    }),
  );
  const badResult = await validateRecipeCliInput({ recipePath: badFile, deferRuntimeParams: true });
  assert.equal(badResult.status, 'invalid');
  assert.ok(
    badResult.findings.some(
      (finding) =>
        finding.code === 'recipe.redacted_param_name' &&
        finding.path === 'paramsSchema.properties.password',
    ),
  );

  const goodFile = path.join(root, 'good.recipe.json');
  await writeFile(
    goodFile,
    JSON.stringify({
      $schema: RECIPE_PROTOCOL_SCHEMA_URL,
      paramsSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['fixture_path'],
        properties: {
          fixture_path: { type: 'string' },
          api_key_index: { type: 'integer' },
        },
      },
      workflow: {
        entry: 'read',
        nodes: {
          read: { action: 'demo.read', intent: 'Check sign in', next: 'done' },
          done: { action: 'end', status: 'pass' },
        },
      },
    }),
  );
  const goodResult = await validateRecipeCliInput({
    recipePath: goodFile,
    deferRuntimeParams: true,
  });
  assert.equal(goodResult.status, 'valid');

  // Known parameter values (defaults or supplied inputs) that redact at runtime must also fail
  // authoring lint, including negative api_key_index defaults and undeclared keys in open objects.
  const badDefaultFile = path.join(root, 'bad-default.recipe.json');
  await writeFile(
    badDefaultFile,
    JSON.stringify({
      $schema: RECIPE_PROTOCOL_SCHEMA_URL,
      paramsSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          api_key_index: { type: 'integer', default: -1 },
          extra: {
            type: 'object',
            additionalProperties: true,
            default: { 'ws://alice:top-secret@127.0.0.1:7801/api_key': 'value' },
          },
          mixed: {
            type: ['array', 'object'],
            items: { type: 'string' },
            additionalProperties: true,
            default: { '482910': 'token=secret-pin-value' },
          },
          itemsList: {
            type: 'array',
            items: { type: 'string' },
            default: ['ok', 'token=array-secret'],
          },
        },
      },
      workflow: {
        entry: 'read',
        nodes: {
          read: { action: 'demo.read', intent: 'Check defaults', next: 'done' },
          done: { action: 'end', status: 'pass' },
        },
      },
    }),
  );
  const badDefaultResult = await validateRecipeCliInput({
    recipePath: badDefaultFile,
    deferRuntimeParams: true,
  });
  assert.equal(badDefaultResult.status, 'invalid');
  const redactedFindings = badDefaultResult.findings.filter(
    (finding) => finding.code === 'recipe.redacted_param_value',
  );
  const redactedValuePaths = redactedFindings.map((finding) => finding.path).sort();
  assert.deepEqual(redactedValuePaths, [
    'params.api_key_index',
    'params.extra.<redacted-key>',
    'params.itemsList.1',
    'params.mixed.<redacted-key>',
  ]);
  for (const finding of redactedFindings) {
    assert(!finding.path.includes('top-secret'));
    assert(!finding.message.includes('top-secret'));
    assert(!finding.path.includes('482910'));
    assert(!finding.message.includes('482910'));
  }
});
