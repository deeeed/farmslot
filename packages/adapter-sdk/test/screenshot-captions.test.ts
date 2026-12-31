import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import {
  type RecordedEvidencePackageInput,
  validateArtifactManifestDocument,
} from '@farmslot/protocol';

import {
  createEvidenceReviewModel,
  runEvidenceView,
  screenshotCaption,
  screenshotCaptionDetail,
  withoutAgentPreviews,
} from '../src/evidence.js';

const HUD = {
  traceIndex: 6,
  stepIndex: 7,
  stepTotal: 12,
  nodeId: 'total',
  intent: 'See the total',
  ok: false,
  durationMs: 1_240,
  criteria: ['AC-1'],
};

test('a generated name is read when no facts were recorded; no other name is guessed at', () => {
  assert.deepEqual(screenshotCaption('a/005-pass-wait-for-usdc.png'), {
    title: 'Wait for usdc',
    ok: true,
    stepIndex: 5,
  });
  const caption = screenshotCaption('a/005-pass-stale-name.png', HUD);
  assert.ok(caption);
  assert.equal(caption.title, 'See the total');
  assert.equal(caption.ok, false, 'the recorded outcome beats the one in the name');
  assert.equal(screenshotCaptionDetail(caption), 'Step 7/12 · 1.2 s · total · AC-1');
  for (const file of ['home.png', '05-pass-x.png', '005-maybe-x.png', '005-pass-x.mp4'])
    assert.equal(screenshotCaption(file), null);
});

test('a preview is hidden only while its own full screenshot is listed', () => {
  const list = (files: string[]) => withoutAgentPreviews(files, (file) => file);
  assert.deepEqual(list(['s/a.png', 's/agent-previews/a.webp', 't/agent-previews/a.webp']), [
    's/a.png',
    't/agent-previews/a.webp',
  ]);
  assert.deepEqual(list(['agent-previews/a.webp']), ['agent-previews/a.webp']);
});

test('the run view captions a package’s screenshots from its manifest, under the package root', () => {
  const { input } = JSON.parse(
    fs.readFileSync(
      new URL('../../recipe-runner/test/fixtures/visual-review-package.json', import.meta.url),
      'utf8',
    ),
  ) as { input: RecordedEvidencePackageInput & { manifest: { artifacts: { path: string }[] } } };
  const shot = input.manifest.artifacts.find(({ path }) => path.endsWith('.png'));
  assert.ok(shot);
  Object.assign(shot, { type: 'screenshot', hud: HUD });
  const model = createEvidenceReviewModel({ package: input, artifactPrefix: 'artifacts/run-2/' });
  assert.equal(model.screenshotCaption(`artifacts/run-2/${shot.path}`)?.title, 'See the total');
  assert.equal(model.screenshotCaption(`artifacts/run-1/${shot.path}`), null);
  const view = runEvidenceView(createEvidenceReviewModel({ package: input }));
  const files = view.criteria.flatMap((criterion) => criterion.files);
  assert.ok(files.some((file) => file.caption?.title === 'See the total'));
});

test('malformed facts are refused by the manifest contract and ignored for display', () => {
  const codes = (hud: unknown, type = 'screenshot') =>
    validateArtifactManifestDocument({
      version: 1,
      artifacts: [{ path: 'a.png', type, hud }],
    }).findings.map(({ code }) => code);
  assert.deepEqual(codes(HUD), []);
  for (const bad of [
    { stepTotal: 1 },
    { ok: 'yes' },
    { nodeId: '' },
    { criteria: [1] },
    { previewPath: '../x.webp' },
  ])
    assert.deepEqual(codes({ ...HUD, ...bad }), ['artifact_manifest.invalid_screenshot_hud']);
  assert.deepEqual(codes(HUD, 'video'), ['artifact_manifest.invalid_screenshot_hud']);
});
