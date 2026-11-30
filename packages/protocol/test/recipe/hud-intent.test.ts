import assert from 'node:assert/strict';
import test from 'node:test';

import { RECIPE_PROTOCOL_SCHEMA_URL } from '../../src/recipe/common.js';
import { validateRecipeDocument } from '../../src/recipe/document.js';
import {
  HUD_FINISHED_FONT_SIZE,
  HUD_FINISHED_LINE_HEIGHT,
  HUD_INTENT_FONT_SIZE,
  HUD_INTENT_LINE_HEIGHT,
  HUD_INTENT_MAX_LINES,
  HUD_NATIVE_FINISHED_FONT_SIZE,
  HUD_NATIVE_FINISHED_LINE_HEIGHT,
  HUD_NATIVE_INTENT_FONT_SIZE,
  HUD_NATIVE_INTENT_LINE_HEIGHT,
  HUD_NATIVE_INTENT_MAX_LINES,
  hudFinishedLine,
  hudIntentDisplay,
  hudPlacement,
  type HudStepResult,
  nextHudFinishedStep,
  RECIPE_INTENT_MAX_LENGTH,
  RECIPE_INTENT_WARN_LENGTH,
  waitForHudPaint,
} from '../../src/recipe/hud-intent.js';

test('HUD acknowledgement waits for a paint without a fixed timer', async () => {
  const frames: (() => void)[] = [];
  let completed = false;
  const pending = waitForHudPaint((callback) => frames.push(callback)).then(() => {
    completed = true;
  });
  assert.equal(completed, false);
  frames.shift()!();
  assert.equal(completed, false);
  frames.shift()!();
  await pending;
  assert.equal(completed, true);
});

test('HUD acknowledgement rejects a suspended renderer within its deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = assert.rejects(
    waitForHudPaint(() => {}),
    /HUD did not paint within 500ms/,
  );
  t.mock.timers.tick(500);
  await result;
});

test('HUD acknowledgement cancels pending and already-aborted paints', async () => {
  const controller = new AbortController();
  const reason = new Error('HUD provider unmounted.');
  const pending = waitForHudPaint(() => {}, controller.signal);
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  let requested = false;
  await assert.rejects(
    waitForHudPaint(() => {
      requested = true;
    }, controller.signal),
    (error) => error === reason,
  );
  assert.equal(requested, false);
});

test('HUD placement retains the vertical edge of supported display positions', () => {
  for (const position of ['top', 'top-left', 'top-right'])
    assert.equal(hudPlacement({ position }), 'top');
  for (const position of ['bottom', 'bottom-left', 'bottom-right'])
    assert.equal(hudPlacement({ position }), 'bottom');
  for (const display of [undefined, null, {}, { position: 'side' }])
    assert.equal(hudPlacement(display), undefined);
});

function recipe(intent: string) {
  return {
    $schema: RECIPE_PROTOCOL_SCHEMA_URL,
    workflow: {
      entry: 'read',
      nodes: {
        read: { action: 'demo.read', intent, next: 'done' },
        done: { action: 'end', status: 'pass' },
      },
    },
  };
}

test('HUD readability constants: a larger web intent, an unchanged native panel', () => {
  assert.deepEqual(
    [HUD_INTENT_FONT_SIZE, HUD_INTENT_LINE_HEIGHT, HUD_INTENT_MAX_LINES],
    [16, 20, 3],
  );
  assert.deepEqual(
    [HUD_NATIVE_INTENT_FONT_SIZE, HUD_NATIVE_INTENT_LINE_HEIGHT, HUD_NATIVE_INTENT_MAX_LINES],
    [13, 17, 2],
  );
  assert.deepEqual([HUD_FINISHED_FONT_SIZE, HUD_FINISHED_LINE_HEIGHT], [11, 14]);
  assert.deepEqual([HUD_NATIVE_FINISHED_FONT_SIZE, HUD_NATIVE_FINISHED_LINE_HEIGHT], [10, 13]);
  assert.deepEqual([RECIPE_INTENT_WARN_LENGTH, RECIPE_INTENT_MAX_LENGTH], [80, 120]);
});

test('intent survives transport intact; web never clamps it and native keeps two lines', () => {
  const authored = `Show ${'the full measured proof 🧪 '.repeat(15)}without cutting the end.`;
  const native = hudIntentDisplay(authored, 'native');
  const dom = hudIntentDisplay(authored);
  assert.equal(native.text, authored);
  assert.equal(dom.text, authored);
  assert.deepEqual(native.nativeProps, {
    numberOfLines: 2,
    ellipsizeMode: 'tail',
    allowFontScaling: false,
  });
  assert.deepEqual(native.nativeStyle, { lineHeight: 17, maxHeight: 34, fontSize: 13 });
  assert.deepEqual(dom.webStyle, {
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
    fontSize: '16px',
    lineHeight: '20px',
    fontWeight: '600',
  });
  for (const platform of ['card', 'bar'] as const) {
    const style: Record<string, string> = hudIntentDisplay(authored, platform).webStyle;
    for (const clip of ['WebkitLineClamp', 'textOverflow', 'maxHeight', 'overflow', 'display'])
      assert.equal(style[clip], undefined, `${platform} webStyle sets ${clip}`);
  }
  assert.deepEqual(native.panel, { maxWidth: 360, maxHeight: 88 });
  assert.deepEqual(dom.panel, { maxWidth: 500, maxHeight: 144 });
  assert.deepEqual(hudIntentDisplay(authored, 'bar').panel, { maxWidth: 960, maxHeight: 144 });
});

test('the finished line shows a result only once it left the main line', () => {
  const pass = { nodeId: 'open', intent: ' Open  the market ', status: 'pass' };
  const fail = { nodeId: 'close', intent: 'Close the position', status: 'fail' };
  assert.equal(hudFinishedLine(null, 'open'), null);
  assert.equal(hudFinishedLine(undefined), null);
  assert.equal(hudFinishedLine(pass, 'open'), null);
  assert.deepEqual(hudFinishedLine(pass, 'close'), { text: '✓ Open the market', tone: 'pass' });
  assert.deepEqual(hudFinishedLine(pass), { text: '✓ Open the market', tone: 'pass' });
  assert.equal(hudFinishedLine(fail, 'close'), null);
  assert.deepEqual(hudFinishedLine(fail, 'next'), { text: '✗ Close the position', tone: 'fail' });
  assert.equal(hudFinishedLine({ ...pass, status: 'running' }, 'other'), null);
});

test('native finished-step history resets at each new run', () => {
  const run = (updates: Array<{ status: string; intent: string; currentStep?: number } | null>) => {
    let last: HudStepResult | null = null;
    return updates.map((update) => {
      const step = nextHudFinishedStep(last, update);
      last = step.last;
      return step.finished?.intent ?? null;
    });
  };
  const first = [
    { status: 'running', intent: 'Open', currentStep: 1 },
    { status: 'pass', intent: 'Open', currentStep: 1 },
    { status: 'running', intent: 'Buy', currentStep: 2 },
    // The runner's completion update has no step number (progress: { complete: true }).
    { status: 'pass', intent: 'Recipe completed' },
  ];
  assert.deepEqual(run(first), [null, null, 'Open', 'Open']);
  // The same recipe again without a reset: the first run's last result never shows.
  assert.deepEqual(run([...first, ...first]), [
    null,
    null,
    'Open',
    'Open',
    null,
    null,
    'Open',
    'Open',
  ]);
  // A one-step run repeated, a cleared HUD and an idle HUD also start clean.
  const single = [
    { status: 'running', intent: 'Only', currentStep: 1 },
    { status: 'pass', intent: 'Only', currentStep: 1 },
  ];
  assert.deepEqual(run([...single, ...single]), [null, null, null, null]);
  assert.deepEqual(run([...first.slice(0, 2), null, first[2]]), [null, null, null, null]);
  assert.deepEqual(run([...first.slice(0, 2), { status: 'idle', intent: '' }, first[2]]), [
    null,
    null,
    null,
    null,
  ]);
  // A failing step is the main line (in the fail colour) with nothing below it, as on web.
  assert.deepEqual(run([...first.slice(0, 3), { status: 'fail', intent: 'Buy', currentStep: 2 }]), [
    null,
    null,
    'Open',
    null,
  ]);
  // The runner's real frames: an intent-less end node, then the step-less completion.
  const passing = [
    { status: 'running', intent: 'Open', currentStep: 1 },
    { status: 'pass', intent: 'Open', currentStep: 1 },
    { status: 'running', intent: 'Recipe is finishing', currentStep: 2 },
    { status: 'pass', intent: 'Recipe completed', currentStep: 2 },
    { status: 'pass', intent: 'Recipe completed' },
  ];
  const failing = [
    { status: 'running', intent: 'Open', currentStep: 1 },
    { status: 'pass', intent: 'Open', currentStep: 1 },
    { status: 'running', intent: 'Buy', currentStep: 2 },
    { status: 'fail', intent: 'Buy', currentStep: 2 },
    { status: 'fail', intent: 'Recipe failed' },
  ];
  const fresh = [null, null, 'Open', 'Open', null];
  assert.deepEqual(run([...passing, ...passing]), [...fresh, ...fresh]);
  assert.deepEqual(run([...failing, ...passing]), [null, null, 'Open', null, null, ...fresh]);
});

test('display normalizes whitespace without a character cut or broken Unicode', () => {
  assert.equal(hudIntentDisplay('  Confirm\n the\t 🧪 result. ').text, 'Confirm the 🧪 result.');
  assert.equal(hudIntentDisplay(null).text, '');
  assert.equal(hudIntentDisplay('🧪'.repeat(121)).text, '🧪'.repeat(121));
});

for (const [length, severity] of [
  [80, undefined],
  [81, 'warning'],
  [120, 'warning'],
  [121, 'error'],
] as const) {
  test(`authoring lint boundary ${length} characters`, () => {
    const result = validateRecipeDocument(recipe('x'.repeat(length)), { lintIntent: true });
    const findings = result.findings.filter(
      (finding) => finding.code === 'workflow.intent_too_long',
    );
    assert.equal(findings.length, severity ? 1 : 0);
    if (severity) assert.equal(findings[0].severity, severity);
    assert.equal(result.summary.errors, severity === 'error' ? 1 : 0);
  });
}

test('authoring counts Unicode code points after trimming; old graph/evidence validation is unchanged', () => {
  const document = recipe(`  ${'🧪'.repeat(81)}  `);
  assert.equal(validateRecipeDocument(document).summary.warnings, 0);
  assert.equal(validateRecipeDocument(document, { lintIntent: true }).summary.warnings, 1);
  assert.equal(validateRecipeDocument(recipe('x'.repeat(121))).summary.errors, 0);
});

test('authoring lint rejects redacted parameter names while allowing fixture refs and integer key indexes', () => {
  const withSecrets = {
    ...recipe('Verify sign in'),
    paramsSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        password: { type: 'string' },
        fixture_path: { type: 'string' },
        api_key_index: { type: 'integer' },
        apiKeyIndex: { type: 'string' },
        nested: {
          type: 'object',
          additionalProperties: false,
          properties: {
            token: { type: 'string' },
          },
        },
        items: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              secret: { type: 'string' },
            },
          },
        },
      },
    },
  };
  assert.equal(
    validateRecipeDocument(withSecrets).summary.errors,
    0,
    'runtime/artifact validation without lintRedactedParams stays backwards compatible',
  );
  assert.equal(
    validateRecipeDocument(withSecrets, { lintIntent: true }).summary.errors,
    0,
    'lintIntent alone (used on child dependencies) does not fail on child parameter names',
  );
  const linted = validateRecipeDocument(withSecrets, {
    lintIntent: true,
    lintRedactedParams: true,
  });
  const redactedPaths = linted.findings
    .filter((finding) => finding.code === 'recipe.redacted_param_name')
    .map((finding) => finding.path)
    .sort();
  assert.deepEqual(redactedPaths, [
    'paramsSchema.properties.apiKeyIndex',
    'paramsSchema.properties.items.items.properties.secret',
    'paramsSchema.properties.nested.properties.token',
    'paramsSchema.properties.password',
  ]);
  const negativeIndexEnum = {
    ...recipe('Verify key index enum'),
    paramsSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['api_key_index'],
      properties: {
        api_key_index: { type: 'integer', enum: [-1] },
      },
    },
  };
  const negativeLinted = validateRecipeDocument(negativeIndexEnum, {
    lintIntent: true,
    lintRedactedParams: true,
  });
  assert.equal(negativeLinted.status, 'invalid');
  assert.ok(
    negativeLinted.findings.some(
      (finding) =>
        finding.code === 'recipe.redacted_param_name' &&
        finding.path === 'paramsSchema.properties.api_key_index',
    ),
  );

  const validIndexEnum = {
    ...recipe('Verify valid key index enum'),
    paramsSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['api_key_index'],
      properties: {
        api_key_index: { type: 'integer', enum: [0, 1] },
      },
    },
  };
  assert.equal(
    validateRecipeDocument(validIndexEnum, { lintIntent: true, lintRedactedParams: true }).status,
    'valid',
  );

  const aboveSafeIntMinimum = {
    ...recipe('Verify key index minimum above safe int'),
    paramsSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['api_key_index'],
      properties: {
        api_key_index: { type: 'integer', minimum: Number.MAX_SAFE_INTEGER + 2 },
      },
    },
  };
  assert.equal(
    validateRecipeDocument(aboveSafeIntMinimum, { lintIntent: true, lintRedactedParams: true })
      .status,
    'invalid',
  );

  const enumBelowMinimum = {
    ...recipe('Verify key index enum below minimum'),
    paramsSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['api_key_index'],
      properties: {
        api_key_index: { type: 'integer', minimum: 2, enum: [0, 1] },
      },
    },
  };
  assert.equal(
    validateRecipeDocument(enumBelowMinimum, { lintIntent: true, lintRedactedParams: true }).status,
    'invalid',
  );
});
