import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { RECIPE_ACTION_MANIFEST_SCHEMA_URL } from '@farmslot/protocol';

import { createStandardCoreAdapters } from '../src/adapters/core.js';
import { createStandardUiAdapters } from '../src/adapters/ui.js';
import { createRecipeRunner } from '../src/core/runner.js';
import type { RecipeRunRequest } from '../src/core/types.js';
import { validateRecordedEvidencePackage } from '../src/evidence/package.js';
import { readRecordedEvidencePackage } from '../src/evidence/read-package.js';

import { framePng } from './fixtures/png.js';

const UNSUPPORTED = 'Physical iOS video capture is not supported.';
const screenshot = {
  action: 'ui.screenshot',
  intent: 'Show the market',
  path: 'market.png',
  next: 'done',
};
const waitFor = {
  action: 'ui.wait_for',
  intent: 'The market is shown',
  selector: '#market',
  text: 'BTC',
  proves: ['AC-1'],
  next: 'capture',
};
const press = { action: 'ui.press', intent: 'Open the market', selector: '#open', next: 'market' };
const end = { action: 'end', status: 'pass' };
const properties = {
  selector: { type: 'string' },
  text: { type: 'string' },
  path: { type: 'string' },
};
const schema = { type: 'object', properties, additionalProperties: false };
const recipe = {
  $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
  title: 'Open a market',
  description: 'Open a market and keep a screenshot of it.',
  proofTargets: [{ id: 'AC-1', claim: 'The market opens.', proofMode: 'state' }],
  workflow: {
    entry: 'open',
    nodes: { open: press, market: waitFor, capture: screenshot, done: end },
  },
};

async function runUiRecipe(
  t: test.TestContext,
  unsupportedReason: string | undefined,
  request: Pick<RecipeRunRequest, 'recordVideo' | 'recordingReason'>,
) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'record-unsupported-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const events: string[] = [];
  const runner = createRecipeRunner({
    actionManifest: {
      $schema: RECIPE_ACTION_MANIFEST_SCHEMA_URL,
      actions: {
        end: { description: 'Finish.', examples: [end] },
        'ui.press': { description: 'Tap the app.', schema, examples: [press] },
        'ui.wait_for': { description: 'Check the app.', schema, examples: [waitFor] },
        'ui.screenshot': { description: 'Capture the app.', schema, examples: [screenshot] },
      },
    },
    hud: false,
    defaultSource: { kind: 'project', trust: 'trusted', name: 'fixture' },
    adapters: [
      ...createStandardCoreAdapters({ actions: ['end'] }),
      ...createStandardUiAdapters({
        actions: ['ui.press', 'ui.wait_for', 'ui.screenshot'],
        transport: {
          async execute(action, _node, context) {
            events.push(action);
            if (action !== 'ui.screenshot') return { found: true, text: 'BTC' };
            await mkdir(context.artifactsDir, { recursive: true });
            await writeFile(path.join(context.artifactsDir, 'market.png'), framePng());
            return { path: 'market.png' };
          },
        },
      }),
    ],
    recording: {
      ...(unsupportedReason === undefined ? {} : { unsupportedReason }),
      targetProvider: {
        async resolveRecordingTarget() {
          events.push('target');
          return { kind: 'pid', pid: 123 };
        },
      },
      videoRecorder: {
        name: 'fixture',
        async doctor() {
          events.push('doctor');
          return { ok: true, code: 'ok', message: 'Fixture ready' };
        },
        async start() {
          events.push('start');
          throw new Error('No recorder may start in this fixture.');
        },
      },
    },
  });
  const artifactsDir = path.join(root, 'artifacts');
  const run = () =>
    runner.run({ recipeDocument: recipe, projectRoot: root, artifactsDir, ...request });
  return { artifactsDir, events, run };
}

const readStatus = async (artifactsDir: string) =>
  JSON.parse(await readFile(path.join(artifactsDir, 'acceptance-status.json'), 'utf8'));

const unsupportedCases: {
  name: string;
  request: Pick<RecipeRunRequest, 'recordVideo' | 'recordingReason'>;
  reason: string;
}[] = [
  { name: 'no recording option', request: {}, reason: UNSUPPORTED },
  { name: 'off without a caller reason', request: { recordVideo: 'off' }, reason: UNSUPPORTED },
  { name: 'false without a caller reason', request: { recordVideo: false }, reason: UNSUPPORTED },
  {
    name: 'off with a caller reason',
    request: { recordVideo: false, recordingReason: 'Performance baseline.' },
    reason: 'Performance baseline.',
  },
];
for (const { name, request, reason } of unsupportedCases) {
  test(`a UI recipe needs no video on a target that cannot record: ${name}`, async (t) => {
    const { artifactsDir, events, run } = await runUiRecipe(t, UNSUPPORTED, request);
    const result = await run();
    assert.equal(result.status, 'pass');
    assert.deepEqual(events, ['ui.press', 'ui.wait_for', 'ui.screenshot']);
    const claims = await readStatus(artifactsDir);
    assert.deepEqual(claims.recording, { status: 'not-required', reason, segments: [] });
    assert.equal(claims.criteria[0].verdict, 'proven');
    const { input } = await readRecordedEvidencePackage(artifactsDir);
    const validation = validateRecordedEvidencePackage(input);
    assert.equal(validation.status, 'valid', JSON.stringify(validation.findings));
  });
}

test('an unknown recording mode is still refused on a target that cannot record', async (t) => {
  const recordVideo = JSON.parse('"proof-window"');
  const { run } = await runUiRecipe(t, UNSUPPORTED, { recordVideo });
  await assert.rejects(run(), /proof-window mode is reserved/u);
});

for (const recordVideo of [
  true,
  'full-run',
  { mode: 'full-run' },
  // Options without a mode have always meant full-run.
  { maxFps: 5 },
] as const) {
  test(`explicit video on a target that cannot record is refused: ${JSON.stringify(recordVideo)}`, async (t) => {
    const { events, run } = await runUiRecipe(t, UNSUPPORTED, { recordVideo });
    await assert.rejects(run(), /cannot record it: Physical iOS video capture is not supported\./u);
    assert.deepEqual(events, []);
  });
}

for (const unsupportedReason of [undefined, '  ']) {
  test(`a target without an unsupported reason keeps recording required: ${JSON.stringify(unsupportedReason)}`, async (t) => {
    const off = await runUiRecipe(t, unsupportedReason, {
      recordVideo: 'off',
      recordingReason: 'Operator turned it off.',
    });
    await off.run();
    assert.deepEqual((await readStatus(off.artifactsDir)).recording, {
      status: 'explicit-off',
      reason: 'Operator turned it off.',
      segments: [],
    });

    const noReason = await runUiRecipe(t, unsupportedReason, { recordVideo: 'off' });
    await assert.rejects(noReason.run(), /Disabling UI recording requires recordingReason/u);

    const byDefault = await runUiRecipe(t, unsupportedReason, {});
    const result = await byDefault.run();
    assert.equal(result.status, 'fail');
    assert.ok(byDefault.events.includes('start'));
  });
}
