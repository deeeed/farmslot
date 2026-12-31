import assert from 'node:assert/strict';
import test from 'node:test';

import { attemptScreenshotCaptions, runScreenshotCaptions } from './run-screenshot-captions.js';

/** A package that knows one file, by the path its own manifest uses. */
const packageWith = (known: string) => ({
  screenshotCaption: (path: string) =>
    path === known ? { title: 'Recorded', ok: true, stepIndex: 2 } : null,
});

const recorded = { artifactPrefix: 'artifacts/', packagePath: 'recipe-runs/a1' };

test("an attempt's facts title its own file, not a same-named file of the run", () => {
  const captions = runScreenshotCaptions(packageWith('artifacts/shot.png'), recorded);
  assert.equal(captions?.screenshotCaption('artifacts/recipe-runs/a1/shot.png')?.title, 'Recorded');
  assert.equal(captions?.screenshotCaption('artifacts/shot.png'), null);
  assert.equal(captions?.screenshotCaption('artifacts/recipe-runs/a2/shot.png'), null);
  assert.equal(
    captions?.screenshotCaption('artifacts/recipe-runs/a2/003-fail-pay.png')?.title,
    'Pay',
    'another attempt still reads its filenames',
  );
});

test('a frozen package that names files by the full run path keeps its facts', () => {
  const captions = runScreenshotCaptions(packageWith('artifacts/recipe-runs/a1/shot.png'), {
    ...recorded,
    artifactPrefix: 'artifacts/recipe-runs/a1/',
  });
  assert.equal(captions?.screenshotCaption('artifacts/recipe-runs/a1/shot.png')?.title, 'Recorded');
});

test("the recipe tab reads an attempt's files from that attempt's folder", () => {
  const captions = runScreenshotCaptions(packageWith('artifacts/shot.png'), recorded);
  const at = (id: string) => ({ artifactRoot: `/task/artifacts/recipe-runs/${id}` });
  const own = attemptScreenshotCaptions(captions, at('a1'));
  assert.equal(own?.screenshotCaption('shot.png')?.title, 'Recorded');
  assert.equal(own?.screenshotCaption('artifacts/shot.png')?.title, 'Recorded');
  assert.equal(attemptScreenshotCaptions(captions, at('a2'))?.screenshotCaption('shot.png'), null);
  const relative = { artifactRoot: 'artifacts/recipe-runs/a1/' };
  assert.equal(
    attemptScreenshotCaptions(captions, relative)?.screenshotCaption('shot.png')?.title,
    'Recorded',
  );
  assert.equal(attemptScreenshotCaptions(captions, null), null);
});
