import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  digestRecipeDocument,
  isRecord,
  RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  validateRecipeArtifactPackage,
} from '@farmslot/protocol';

import { createStandardCoreAdapters } from '../src/adapters/core.js';
import { createStandardUiAdapters } from '../src/adapters/ui.js';
import { RecipeExecutionError, RUNTIME_CONNECTION_CLOSED } from '../src/core/failure.js';
import { createRecipeRunner } from '../src/core/runner.js';
import { readRecordedEvidencePackage } from '../src/evidence/read-package.js';
import { loneCaptureInterruption } from '../src/recording/capture-helper-interruption.js';

import { framePng } from './fixtures/png.js';

const manifest = {
  $schema: RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  actions: {
    end: { description: 'Finish.', examples: [{ action: 'end', status: 'pass' }] },
    'app.hud': {
      description: 'Show progress.',
      schema: { type: 'object', properties: {}, additionalProperties: false },
      examples: [{ action: 'app.hud', intent: 'Show progress.', next: 'done' }],
    },
  },
};
const recipe = {
  $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
  title: 'Recording completion',
  description: 'Completion waits for recording finalization.',
  workflow: { entry: 'done', nodes: { done: { action: 'end', status: 'pass' } } },
};

for (const outcome of [
  'complete',
  'interrupted',
  'unmeasured',
  'failed',
  'release-failed',
  'hud-failed',
  'interrupted-hud-closed',
  'interrupted-hud-failed',
  'product-failed-hud-closed',
] as const) {
  test(`completion HUD remains inside the recording boundary: ${outcome}`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'record-hud-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const events: string[] = [];
    const interrupted =
      outcome === 'interrupted' ||
      outcome === 'unmeasured' ||
      outcome === 'interrupted-hud-closed' ||
      outcome === 'interrupted-hud-failed' ||
      outcome === 'product-failed-hud-closed';
    const runner = createRecipeRunner({
      actionManifest: manifest,
      hud: { display: { position: 'top' } },
      defaultSource: { kind: 'project', trust: 'trusted', name: 'test' },
      adapters: [
        ...createStandardCoreAdapters({ actions: ['end'] }),
        ...createStandardUiAdapters({
          actions: ['app.hud'],
          transport: {
            async execute(_action, node) {
              if (node.phase === 'complete') {
                assert.deepEqual(node.display, { position: 'top' });
                events.push(`hud:${node.status}`);
                if (outcome === 'hud-failed') throw new Error('HUD unavailable');
                if (outcome === 'interrupted-hud-failed')
                  throw new Error('Independent HUD render failure');
                if (
                  outcome === 'interrupted-hud-closed' ||
                  outcome === 'product-failed-hud-closed'
                ) {
                  throw new RecipeExecutionError('environment', 'CDP websocket closed.', {
                    code: RUNTIME_CONNECTION_CLOSED,
                  });
                }
              }
              return {};
            },
          },
        }),
      ],
      recording: {
        admission: {
          async acquire(context) {
            events.push('acquire');
            assert.equal(Object.isFrozen(context.target), true);
            assert.deepEqual(context.target, { kind: 'pid', pid: 123 });
            return {
              key: 'recording/test/pid-123',
              async release() {
                events.push('release');
                if (outcome === 'release-failed') throw new Error('Gateway disconnected.');
              },
            };
          },
        },
        videoRecorder: {
          name: 'test',
          async start(request) {
            events.push('start');
            assert.equal(Object.isFrozen(request.target), true);
            return {
              async stop() {
                events.push('stop');
                if (outcome === 'failed') throw new Error('Recorder finalization failed');
                await writeFile(request.outputPath, 'finalized video');
                return {
                  segments: [
                    {
                      path: request.outputPath.split(/[\\/]/u).at(-1)!,
                      ...(outcome === 'unmeasured'
                        ? { timingUnavailableReason: 'ffprobe unavailable' }
                        : {
                            timing: {
                              framesMs: [0, 33],
                              durationMs: 66,
                              clock: {
                                source: 'measured-fixture',
                                earliestZeroUnixMs: 1000,
                                latestZeroUnixMs: 1001,
                              },
                            },
                          }),
                    },
                  ],
                  ...(interrupted
                    ? {
                        interruption: {
                          frames: outcome === 'unmeasured' ? 0 : 2,
                          mediaTimeMs: outcome === 'unmeasured' ? 0 : 33,
                          cause:
                            outcome === 'unmeasured'
                              ? 'Recorder stopped; timing unavailable'
                              : 'Window closed',
                        },
                      }
                    : {}),
                };
              },
            };
          },
        },
      },
    });
    const result = await runner.run({
      recipeDocument:
        outcome === 'product-failed-hud-closed'
          ? {
              ...recipe,
              workflow: { entry: 'done', nodes: { done: { action: 'end', status: 'fail' } } },
            }
          : recipe,
      projectRoot: root,
      artifactsDir: path.join(root, 'artifacts'),
      recordVideo: { target: { kind: 'pid', pid: 123 } },
    });
    assert.deepEqual(events, [
      'acquire',
      'start',
      `hud:${outcome === 'product-failed-hud-closed' ? 'fail' : 'pass'}`,
      'stop',
      'release',
    ]);
    assert.equal(result.status, outcome === 'complete' ? 'pass' : 'fail');
    if (outcome === 'release-failed') {
      assert.equal(result.claims.recording.status, 'complete');
      assert.equal(
        await readFile(path.join(root, 'artifacts/videos/recipe-run.mp4'), 'utf8'),
        'finalized video',
      );
      const trace = JSON.parse(await readFile(result.tracePath, 'utf8'));
      assert.ok(
        trace.some(
          (entry: { error_code?: string; cause_class?: string }) =>
            entry.error_code === 'RECORDING_ADMISSION_RELEASE_FAILED' &&
            entry.cause_class === 'environment',
        ),
      );
    }
    if (outcome === 'interrupted-hud-closed') {
      assert.ok(loneCaptureInterruption(result));
      // A caller whose own read failed passes null: no second read, not lone.
      assert.equal(loneCaptureInterruption(result, null), undefined);
      const trace = JSON.parse(await readFile(result.tracePath, 'utf8'));
      assert.equal(
        trace.find((entry: { nodeId: string }) => entry.nodeId === 'recipe-complete:hud')
          .error_code,
        'CAPTURE_INTERRUPTED',
      );
    }
    if (outcome === 'interrupted-hud-failed' || outcome === 'product-failed-hud-closed') {
      assert.equal(loneCaptureInterruption(result), undefined);
    }
    if (outcome === 'unmeasured') {
      const manifest = JSON.parse(await readFile(result.artifactManifestPath, 'utf8'));
      const video = manifest.artifacts.find((entry: { type: string }) => entry.type === 'video');
      assert.equal(video.interruption.frames, 0);
      assert.equal(video.timelineUnavailableReason, 'ffprobe unavailable');
      assert.match(result.captureInterruption?.message ?? '', /timing unavailable/u);
      assert.doesNotMatch(result.captureInterruption?.message ?? '', /0 frames|0\.0 s/u);
    } else if (outcome !== 'failed') {
      const timeline = JSON.parse(
        await readFile(path.join(root, 'artifacts/videos/recipe-run.mp4.timeline.json'), 'utf8'),
      );
      const trace = JSON.parse(await readFile(result.tracePath, 'utf8'));
      assert.equal(timeline.traceDigest, digestRecipeDocument(trace));
      if (outcome === 'hud-failed') assert.equal(trace.at(-1).nodeId, 'recipe-complete:hud');
    }
  });
}

test('authored HUD placement survives automatic capture and completion without leaking to the next run', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hud-position-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hudNodes: Record<string, unknown>[] = [];
  const captures: unknown[] = [];
  const runner = createRecipeRunner({
    actionManifest: {
      ...manifest,
      actions: {
        ...manifest.actions,
        'app.hud': {
          ...manifest.actions['app.hud'],
          schema: {
            type: 'object',
            properties: { display: { type: 'object', additionalProperties: true } },
            additionalProperties: false,
          },
        },
        'ui.screenshot': {
          description: 'Capture the visible application.',
          schema: { type: 'object', properties: {}, additionalProperties: false },
          examples: [
            { action: 'ui.screenshot', intent: 'Check the visible footer.', next: 'done' },
          ],
        },
      },
    },
    hud: { display: { position: 'bottom', showTitle: true } },
    defaultSource: { kind: 'project', trust: 'trusted', name: 'test' },
    adapters: [
      ...createStandardCoreAdapters({ actions: ['end'] }),
      ...createStandardUiAdapters({
        actions: ['app.hud', 'ui.screenshot'],
        transport: {
          async execute(action, node) {
            if (action === 'app.hud') hudNodes.push(node);
            else captures.push(hudNodes.at(-1)?.display);
            return {};
          },
        },
      }),
    ],
  });
  const nodes = {
    position: {
      action: 'app.hud',
      intent: 'Move the HUD away from the footer.',
      display: { position: 'top', showDebug: true },
      next: 'capture',
    },
    capture: { action: 'ui.screenshot', intent: 'Check the visible footer.', next: 'done' },
    done: { action: 'end', status: 'pass' },
  };
  for (const entry of ['position', 'capture']) {
    const result = await runner.run({
      recipeDocument: {
        ...recipe,
        workflow: {
          entry,
          nodes: entry === 'position' ? nodes : { capture: nodes.capture, done: nodes.done },
        },
      },
      projectRoot: root,
      artifactsDir: path.join(root, entry),
      recordVideo: false,
      recordingReason: 'Transport-only regression; no proof media is claimed.',
    });
    assert.equal(result.status, 'pass');
    const expected = entry === 'position' ? 'top' : 'bottom';
    assert.deepEqual(captures.at(-1), { position: expected, showTitle: true });
    assert.deepEqual(hudNodes.at(-1)?.display, { position: expected, showTitle: true });
    assert.equal(hudNodes.at(-1)?.phase, 'complete');
  }
});

for (const outcome of ['start-failed', 'cancelled', 'headless'] as const) {
  test(`recording admission cleanup follows execution ownership: ${outcome}`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'record-admission-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const events: string[] = [];
    const controller = new AbortController();
    const runner = createRecipeRunner({
      actionManifest: { ...manifest, actions: { end: manifest.actions.end! } },
      defaultSource: { kind: 'operator', trust: 'trusted' },
      adapters: createStandardCoreAdapters({ actions: ['end'] }),
      recording: {
        admission: {
          async acquire() {
            events.push('acquire');
            return {
              key: 'owned',
              async release() {
                events.push('release');
              },
            };
          },
        },
        videoRecorder: {
          name: 'fixture',
          async start() {
            events.push('start');
            if (outcome === 'start-failed') throw new Error('Recorder unavailable.');
            controller.abort();
            return {
              async stop() {
                events.push('stop');
                return { segments: [] };
              },
            };
          },
        },
      },
    });
    const result = await runner.run({
      recipeDocument: recipe,
      projectRoot: root,
      artifactsDir: path.join(root, 'artifacts'),
      signal: controller.signal,
      ...(outcome === 'headless'
        ? {}
        : { recordVideo: { target: { kind: 'pid' as const, pid: 123 } } }),
    });
    assert.deepEqual(
      events,
      outcome === 'headless'
        ? []
        : outcome === 'start-failed'
          ? ['acquire', 'start', 'release']
          : ['acquire', 'start', 'stop', 'release'],
    );
    assert.equal(result.status, outcome === 'headless' ? 'pass' : 'fail');
    assert.equal(
      result.claims.recording.status,
      outcome === 'headless' ? 'not-required' : 'failed',
    );
  });
}

for (const hudAvailable of [true, false]) {
  test(`a recorded failing UI assertion ${hudAvailable ? 'paints failure before its still and closes timing' : 'retains a valid package after persistent HUD failure'}`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'failed-ui-hud-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const events: string[] = [];
    let lastHud = 'unavailable';
    const updates: Record<string, unknown>[] = [];
    const runner = createRecipeRunner({
      actionManifest: {
        ...manifest,
        actions: {
          ...manifest.actions,
          'ui.wait_for': {
            description: 'Check visible fixture control',
            schema: {
              type: 'object',
              properties: { selector: { type: 'string' } },
              additionalProperties: false,
            },
            examples: [
              {
                action: 'ui.wait_for',
                intent: 'Check fixture',
                selector: '#expected',
                next: 'done',
              },
            ],
          },
        },
      },
      defaultSource: { kind: 'operator', trust: 'trusted' },
      adapters: createStandardUiAdapters({
        actions: ['ui.wait_for', 'app.hud'],
        transport: {
          async execute(action, node) {
            if (action === 'ui.wait_for') throw new Error('Fixture control is absent');
            if (!hudAvailable && node.status === 'fail') {
              events.push('hud:refused');
              throw new Error('Fixture persistent HUD disconnect');
            }
            lastHud = String(node.status);
            events.push(`hud:${lastHud}${node.phase === 'complete' ? ':complete' : ''}`);
            updates.push(structuredClone(node));
            return {};
          },
        },
      }).map((adapter) => ({ ...adapter, source: { kind: 'bundled', trust: 'trusted' } })),
      recording: {
        videoRecorder: {
          name: 'unit-fixture',
          async start(request) {
            return {
              async snapshot(file) {
                events.push(`snapshot:${lastHud}`);
                await writeFile(file, framePng());
                return { provider: 'unit-fixture', sourceTimestampMs: Date.now(), segmentIndex: 0 };
              },
              async stop() {
                await writeFile(request.outputPath, 'unit-fixture-video');
                return {
                  segments: [
                    {
                      path: path.basename(request.outputPath),
                      timingUnavailableReason: 'Unit fixture has no media clock',
                    },
                  ],
                };
              },
            };
          },
        },
      },
    });
    const result = await runner.run({
      recipeDocument: {
        ...recipe,
        workflow: {
          entry: 'expect_control',
          nodes: {
            expect_control: {
              action: 'ui.wait_for',
              intent: 'Verify the fixture control',
              selector: '#expected',
              next: 'done',
            },
            done: { action: 'end', status: 'pass' },
          },
        },
      },
      projectRoot: root,
      artifactsDir: path.join(root, 'artifacts'),
      recordVideo: { target: { kind: 'pid', pid: 123 }, stillFormat: 'png' },
    });
    assert.equal(result.status, 'fail');
    if (hudAvailable)
      assert.deepEqual(events.slice(0, 4), [
        'hud:running',
        'hud:fail',
        'snapshot:fail',
        'hud:fail',
      ]);
    else assert.deepEqual(events.slice(0, 3), ['hud:running', 'hud:refused', 'snapshot:running']);
    const summary = JSON.parse(await readFile(result.summaryPath, 'utf8'));
    const trace = JSON.parse(await readFile(result.tracePath, 'utf8'));
    const entries = Array.isArray(trace) ? trace : trace.entries;
    const entryIndex = entries.findIndex(
      (entry: { nodeId: string }) => entry.nodeId === 'expect_control',
    );
    const artifacts = JSON.parse(await readFile(result.artifactManifestPath, 'utf8'));
    const still = artifacts.artifacts.find(
      (entry: { type: string; nodeId: string }) =>
        entry.type === 'screenshot' && entry.nodeId === 'expect_control',
    );
    assert.equal(still.metadata.recordedEvidence.traceIndex, entryIndex);
    if (!hudAvailable) {
      assert.equal(
        entries.filter((entry: { nodeId: string }) => entry.nodeId === 'expect_control:hud:fail')
          .length,
        1,
      );
      const read = await readRecordedEvidencePackage(path.dirname(result.summaryPath));
      const validation = validateRecipeArtifactPackage(read.input);
      assert.equal(validation.status, 'valid', JSON.stringify(validation.findings));
      assert.equal(summary.flow.timing.nodes.expect_control.qualification.inclusive, 'measured');
      return;
    }
    const completed = updates
      .filter((update) => update.status === 'fail' && update.phase !== 'complete')
      .at(-1)!;
    assert.ok(isRecord(completed.recipe_flow) && isRecord(completed.recipe_flow.timing));
    const timing = completed.recipe_flow.timing;
    assert.ok(isRecord(timing.nodes));
    assert.deepEqual(timing.nodes.expect_control, summary.flow.timing.nodes.expect_control);
    assert.equal(summary.flow.timing.nodes.expect_control.qualification.inclusive, 'measured');
  });
}
