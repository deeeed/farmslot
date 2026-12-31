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

test("the recipe panel titles each attempt's files from that attempt's own manifest", () => {
  const hud = { traceIndex: 1, stepIndex: 2, stepTotal: 3, nodeId: 'pay', ok: true, durationMs: 9 };
  const shots = [{ path: 'shot.png', type: 'screenshot', hud: { ...hud, intent: 'Pay' } }];
  const own = attemptScreenshotCaptions(JSON.stringify({ artifacts: shots }));
  assert.equal(own?.screenshotCaption('artifacts/shot.png')?.title, 'Pay');
  assert.equal(own?.screenshotCaption('artifacts/other.png'), null);
  assert.equal(attemptScreenshotCaptions('{'), null);
  assert.equal(attemptScreenshotCaptions(''), null);
});
