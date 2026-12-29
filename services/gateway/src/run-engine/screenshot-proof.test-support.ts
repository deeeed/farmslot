import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

import { RECIPE_ACTION_MANIFEST_SCHEMA_URL } from '@farmslot/protocol';
import {
  createRecipeRunner,
  createStandardCoreAdapters,
  createStandardUiAdapters,
  readRecordedEvidencePackage,
} from '@farmslot/recipe-runner';

export const UNSUPPORTED_REASON = 'Physical iOS video capture is not supported.';
const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const press = { action: 'ui.press', intent: 'Open the market', selector: '#open', next: 'shown' };
const shown = {
  action: 'ui.wait_for',
  intent: 'The market is shown',
  selector: '#market',
  proves: ['AC-1'],
  next: 'capture',
};
const capture = {
  action: 'ui.screenshot',
  intent: 'Keep the market view',
  path: 'market.png',
  ac: 'AC-1',
  next: 'done',
};
const end = { action: 'end', status: 'pass' };
const schema = {
  type: 'object',
  properties: { selector: { type: 'string' }, path: { type: 'string' } },
  additionalProperties: false,
};

/** Run a UI recipe with the real engine, recording off, and read back the package it wrote. */
export async function runScreenshotProof(
  t: TestContext,
  options: { unsupportedReason?: string; screenshot?: boolean; proofMode?: 'state' },
) {
  const { unsupportedReason, screenshot = true, proofMode } = options;
  const root = await mkdtemp(path.join(os.tmpdir(), 'screenshot-proof-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runner = createRecipeRunner({
    actionManifest: {
      $schema: RECIPE_ACTION_MANIFEST_SCHEMA_URL,
      actions: {
        end: { description: 'Finish.', examples: [end] },
        'ui.press': { description: 'Tap the app.', schema, examples: [press] },
        'ui.wait_for': { description: 'Check the app.', schema, examples: [shown] },
        'ui.screenshot': { description: 'Capture the app.', schema, examples: [capture] },
      },
    },
    hud: false,
    defaultSource: { kind: 'operator', trust: 'trusted' },
    adapters: [
      ...createStandardCoreAdapters({ actions: ['end'] }),
      ...createStandardUiAdapters({
        actions: ['ui.press', 'ui.wait_for', 'ui.screenshot'],
        transport: {
          async execute(action, _node, context) {
            if (action !== 'ui.screenshot') return { found: true };
            await mkdir(context.artifactsDir, { recursive: true });
            await writeFile(
              path.join(context.artifactsDir, 'market.png'),
              Buffer.from(PIXEL, 'base64'),
            );
            // As the CDP transport does: the capture node owns the file it wrote.
            const artifact = {
              path: 'market.png',
              type: 'screenshot',
              nodeId: context.nodeId,
              mimeType: 'image/png',
            };
            context.registerArtifact(artifact);
            return {
              kind: 'ui-transport-result',
              output: { captured: true, path: artifact.path, artifact },
              control: { artifacts: [artifact] },
            };
          },
        },
      }),
    ],
    recording: { ...(unsupportedReason ? { unsupportedReason } : {}) },
  });
  const directory = path.join(root, 'artifacts');
  const result = await runner.run({
    recipeDocument: {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      title: 'Open a market',
      proofTargets: [
        { id: 'AC-1', claim: 'The market opens.', ...(proofMode ? { proofMode } : {}) },
      ],
      workflow: {
        entry: 'open',
        nodes: {
          open: press,
          shown: screenshot ? shown : { ...shown, next: 'done' },
          ...(screenshot ? { capture } : {}),
          done: end,
        },
      },
    },
    projectRoot: root,
    artifactsDir: directory,
    recordVideo: 'off',
    ...(unsupportedReason ? {} : { recordingReason: 'Operator turned it off.' }),
  });
  const { input } = await readRecordedEvidencePackage(directory);
  if (!input.claims) throw new Error('The recipe wrote no claims.');
  return { directory, result, input, claims: input.claims };
}
