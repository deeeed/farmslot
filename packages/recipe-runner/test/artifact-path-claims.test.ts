import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  RECIPE_PROTOCOL_SCHEMA_URL,
  type RecipeActionManifestDocument,
  type RecipeArtifactManifestEntry,
} from '@farmslot/protocol';

import { createStandardUiAdapters } from '../src/adapters/ui.js';
import { RecipeArtifactPaths } from '../src/core/artifact-paths.js';
import { createRecipeRunner } from '../src/core/runner.js';
import { validateRecordedEvidencePackage } from '../src/evidence/package.js';
import { readRecordedEvidencePackage } from '../src/evidence/read-package.js';
import { JsonArtifactWriter } from '../src/node/writers.js';

const source = { kind: 'operator', trust: 'trusted', name: 'artifact-path-test' } as const;
const captureSchema = {
  type: 'object',
  properties: { path: { type: 'string' } },
  additionalProperties: false,
};
const actionManifest: RecipeActionManifestDocument = {
  $schema: RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  actions: {
    'ui.screenshot': {
      description: 'Capture the window.',
      schema: captureSchema,
      examples: [
        { action: 'ui.screenshot', path: 'a.png', intent: 'Keep the window.', next: 'done' },
      ],
    },
    'ui.capture_surface': {
      description: 'Capture the document.',
      schema: captureSchema,
      examples: [
        { action: 'ui.capture_surface', path: 'a.png', intent: 'Keep the page.', next: 'done' },
      ],
    },
    call: {
      description: 'Run a library recipe.',
      examples: [{ action: 'call', ref: 'child', intent: 'Run the child.', next: 'done' }],
    },
    end: { description: 'Finish.', examples: [{ action: 'end', status: 'pass' }] },
  },
};

const capture = (action: string, file: string, next: string) => ({
  action,
  path: file,
  intent: `Keep ${file}.`,
  next,
});
const call = (next: string) => ({
  action: 'call',
  ref: 'observe-perps',
  intent: 'Observe the perps screen.',
  next,
});

// TAT-5145: one library recipe called three times with hardcoded capture paths.
const observePerps = {
  $schema: RECIPE_PROTOCOL_SCHEMA_URL,
  description: 'Capture the perps window and document.',
  workflow: {
    entry: 'capture-window',
    nodes: {
      'capture-window': capture('ui.screenshot', 'screenshots/perps-smoke.png', 'capture-document'),
      'capture-document': capture(
        'ui.capture_surface',
        'evidence/perps-smoke-document.png',
        'done',
      ),
      done: { action: 'end', status: 'pass' },
    },
  },
};
const root = {
  $schema: RECIPE_PROTOCOL_SCHEMA_URL,
  description: 'Observe the perps screen around two guards.',
  workflow: {
    entry: 'before-open',
    nodes: {
      'before-open': call('guard-1'),
      'guard-1': call('guard-2'),
      'guard-2': call('foo'),
      foo: capture('ui.screenshot', 'screenshots/foo.png', 'foo-authored'),
      'foo-authored': capture('ui.screenshot', 'screenshots/foo-2.png', 'foo-again'),
      'foo-again': capture('ui.screenshot', 'screenshots/foo.png', 'done'),
      done: { action: 'end', status: 'pass' },
    },
  },
};

test('repeated library captures keep one file and one manifest owner per node', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'artifact-path-claims-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const library = path.join(dir, 'library');
  await mkdir(path.join(library, 'recipes'), { recursive: true });
  await writeFile(
    path.join(library, 'recipes', 'observe-perps.recipe.json'),
    JSON.stringify(observePerps),
  );
  const artifactsDir = path.join(dir, 'artifacts');
  const runner = createRecipeRunner({
    actionManifest,
    hud: false,
    defaultSource: source,
    adapters: createStandardUiAdapters({
      actions: ['ui.screenshot', 'ui.capture_surface'],
      transport: {
        // A device transport writes exactly where the node asks and reports that file.
        async execute(action, node, context) {
          const file = String(node.path);
          await mkdir(path.dirname(context.resolveArtifactPath(file)), { recursive: true });
          await writeFile(context.resolveArtifactPath(file), `${action} ${context.nodeId}`);
          const artifact = { path: file, type: 'screenshot', nodeId: context.nodeId };
          context.registerArtifact(artifact);
          return {
            kind: 'ui-transport-result',
            output: { path: file },
            control: { artifacts: [artifact] },
          };
        },
      },
    }),
  });
  const result = await runner.run({
    recipeDocument: root,
    projectRoot: dir,
    artifactsDir,
    librarySources: [{ root: library, provenance: source }],
    recordVideo: false,
    recordingReason: 'Fixture has no recorder.',
  });
  assert.equal(result.status, 'pass');

  const expected: Record<string, string> = {
    'before-open/capture-window': 'screenshots/perps-smoke.png',
    'guard-1/capture-window': 'screenshots/perps-smoke-2.png',
    'guard-2/capture-window': 'screenshots/perps-smoke-3.png',
    'before-open/capture-document': 'evidence/perps-smoke-document.png',
    'guard-1/capture-document': 'evidence/perps-smoke-document-2.png',
    'guard-2/capture-document': 'evidence/perps-smoke-document-3.png',
    foo: 'screenshots/foo.png',
    'foo-authored': 'screenshots/foo-2.png',
    'foo-again': 'screenshots/foo-3.png',
  };
  const manifest: { artifacts: RecipeArtifactManifestEntry[] } = JSON.parse(
    await readFile(path.join(artifactsDir, 'artifact-manifest.json'), 'utf8'),
  );
  const trace: { nodeId: string; output?: { path?: string }; artifacts?: { path: string }[] }[] =
    JSON.parse(await readFile(path.join(artifactsDir, 'trace.json'), 'utf8'));
  for (const [nodeId, file] of Object.entries(expected)) {
    const action = nodeId.endsWith('capture-document') ? 'ui.capture_surface' : 'ui.screenshot';
    // Each capture keeps its own bytes; no later call overwrote an earlier file.
    assert.equal(await readFile(path.join(artifactsDir, file), 'utf8'), `${action} ${nodeId}`);
    assert.deepEqual(
      manifest.artifacts.filter((entry) => entry.path === file).map((entry) => entry.nodeId),
      [nodeId],
    );
    const entry = trace.find((candidate) => candidate.nodeId === nodeId);
    assert.equal(entry?.output?.path, file);
    assert.deepEqual(
      entry?.artifacts?.map((artifact) => artifact.path),
      [file],
    );
  }
  const loaded = await readRecordedEvidencePackage(artifactsDir);
  const validation = validateRecordedEvidencePackage(loaded.input);
  assert.deepEqual(
    validation.findings.filter((finding) => finding.severity === 'error'),
    [],
  );
});

test('a node keeps its claimed path, numbered siblings skip taken files and bad paths stay authored', () => {
  const writer = new JsonArtifactWriter(os.tmpdir());
  writer.register({ path: 'summary.png', type: 'json', category: 'system' });
  const paths = new RecipeArtifactPaths(writer, new Map());
  const claim = (nodeId: string, file: string, action = 'ui.screenshot') => {
    const node: Record<string, unknown> = { action, path: file };
    paths.claim(nodeId, node);
    return node.path;
  };
  assert.equal(claim('first', 'shots/a.png'), 'shots/a.png');
  // A retried attempt of the same node keeps its authored path.
  assert.equal(claim('first', 'shots/a.png'), 'shots/a.png');
  assert.equal(claim('second', './shots/a.png'), 'shots/a-2.png');
  assert.equal(claim('second', 'shots/a.png'), 'shots/a-2.png');
  assert.equal(claim('rootless', 'a.png'), 'a.png');
  assert.equal(claim('rootless-again', 'a.png'), 'a-2.png');
  // Engine files registered without a node are never overwritten by a capture.
  assert.equal(claim('engine-name', 'summary.png'), 'summary-2.png');
  for (const authored of ['../escape.png', '/abs.png', ' '])
    assert.equal(claim('invalid', authored), authored);
  assert.equal(claim('not-capture', 'shots/a.png', 'assert_file'), 'shots/a.png');
  // A default capture path registered by one node reserves it against later nodes.
  paths.register({ path: 'screenshots/default.png', type: 'screenshot' }, 'default-owner');
  assert.equal(claim('later', 'screenshots/default.png'), 'screenshots/default-2.png');
});

test('the manifest refuses a second node registering a path another node owns', () => {
  const writer = new JsonArtifactWriter(os.tmpdir());
  writer.register({ path: 'shot.png', type: 'screenshot', nodeId: 'call-1/capture' });
  writer.register({ path: 'shot.png', type: 'screenshot', nodeId: 'call-1/capture' });
  writer.register({ path: 'shot.png', type: 'screenshot' });
  assert.equal(writer.list().length, 1);
  assert.throws(
    () => writer.register({ path: 'shot.png', type: 'screenshot', nodeId: 'call-2/capture' }),
    /shot\.png is already registered by node call-1\/capture; node call-2\/capture/,
  );
  assert.equal(writer.list()[0]?.nodeId, 'call-1/capture');
});
