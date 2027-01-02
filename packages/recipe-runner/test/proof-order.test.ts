// When a ui.wait_for counts as proof, how planning follows graph order to check it, and which
// rule a saved package replays. Mirrors metamask-harness tests/unit/proof-order.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  digestRecipeDocument,
  RECIPE_PROTOCOL_SCHEMA_URL,
  type RecipeClaimDeclaration,
  type RecordedEvidencePackageInput,
} from '@farmslot/protocol';

import { createRecipeInvocation } from '../src/core/invocation.js';
import { proofDocument, type ProofNode } from '../src/evidence/assertions.js';
import { validateRecordedEvidencePackage } from '../src/evidence/package.js';
import { deriveClaimsFromInput } from '../src/evidence/package-claims.js';
import { planRecipeEvidence } from '../src/evidence/plan.js';

type Step = readonly [string, ProofNode];
interface Workflow {
  entry: string;
  teardown?: string;
  nodes: Record<string, ProofNode>;
}
type Child = { workflow: Workflow };

const end: ProofNode = { action: 'end', status: 'pass' };
const recipe = (
  nodes: Record<string, ProofNode>,
  extra: Partial<Workflow> = {},
  proofMode: 'state' | 'undeclared' = 'state',
) => ({
  $schema: RECIPE_PROTOCOL_SCHEMA_URL,
  title: 'Proof order',
  proofTargets: [
    { id: 'AC-1', claim: 'The banner is absent.', ...(proofMode === 'state' ? { proofMode } : {}) },
  ],
  workflow: { entry: Object.keys(nodes)[0]!, nodes: { ...nodes, done: end }, ...extra },
});
type Recipe = ReturnType<typeof recipe>;
/** Nodes in execution order, each leading to the next. */
const chain = (...steps: Step[]): Record<string, ProofNode> =>
  Object.fromEntries(
    steps.map(([id, node], index) => [
      id,
      { intent: `Step ${id}`, ...node, next: steps[index + 1]?.[0] ?? 'done' },
    ]),
  );
const wait = (expected?: string): ProofNode => ({
  action: 'ui.wait_for',
  test_id: 'banner',
  ...(expected ? { expected } : {}),
});
const proof = (expected: string): Step => ['ac1', { ...wait(expected), proves: ['AC-1'] }];
const pressNode: ProofNode = { action: 'ui.press', test_id: 'open' };
const press: Step = ['press', pressNode];
const navigate: Step = ['navigate', { action: 'ui.navigate', target: 'home' }];
const status: Step = ['log', { action: 'app.status' }];
const anchor = (extra: Record<string, unknown> = {}): Step => [
  'anchor',
  { ...extra, action: 'ui.wait_for', test_id: 'home' },
];
const REFUSED = /declares proof without an observation-bound expectation\. .*earlier ui\.navigate/u;

function assertPlan(document: Recipe, counts: boolean, child?: Child): void {
  const documents = new Map(child ? [['proof.child', proofDocument(child)]] : []);
  const plan = () => planRecipeEvidence(proofDocument(document), documents);
  if (counts) assert.doesNotThrow(plan);
  else assert.throws(plan, REFUSED);
}

function executed(
  document: Recipe,
  options: {
    version?: unknown;
    failed?: string[];
    order?: string[];
    resolved?: Record<string, Child>;
    claims?: RecipeClaimDeclaration[];
  } = {},
) {
  const { failed = [], resolved = {} } = options;
  const version = 'version' in options ? options.version : 3;
  const actions = new Map<string, string>();
  for (const [id, node] of Object.entries(document.workflow.nodes)) {
    const child = typeof node.ref === 'string' ? resolved[node.ref] : undefined;
    for (const [childId, nested] of Object.entries(child?.workflow.nodes ?? {}))
      actions.set(`${id}/${childId}`, nested.action);
    actions.set(id, node.action);
  }
  const [claim] = deriveClaimsFromInput({
    invocation: {
      ...(version === undefined ? {} : { proofInferenceVersion: version }),
      ...(options.claims ? { claims: options.claims } : {}),
    },
    recipe: document,
    recipeResolution: { dependencies: Object.keys(resolved).map((ref) => ({ ref, digest: ref })) },
    resolvedRecipes: resolved,
    claims: {
      schemaVersion: 2,
      recipeRunId: 'test',
      criteria: [],
      recording: { status: 'not-required', segments: [] },
    },
    trace: (options.order ?? [...actions.keys()]).map((nodeId) => ({
      nodeId,
      action: actions.get(nodeId),
      ok: !failed.includes(nodeId),
      output: {},
    })),
    manifest: { artifacts: [] },
    artifactDigests: {},
    timelines: {},
  });
  return claim!;
}

const cases: [string, Step[], boolean][] = [
  ['a bare absence check', [proof('absent')], false],
  ['a bare presence check', [proof('visible')], false],
  ['absence after an unrelated action', [status, proof('absent')], false],
  ['absence after navigation', [navigate, proof('absent')], true],
  ['presence after navigation', [navigate, proof('visible')], true],
  ...['ui.press', 'ui.key_press', 'ui.set_input', 'ui.swipe', 'ui.drag', 'ui.long_press'].map(
    (action): [string, Step[], boolean] => [
      `absence after ${action}`,
      [['input', { action, test_id: 'open' }], proof('absent')],
      true,
    ],
  ),
  ['absence after a default presence check', [anchor(), proof('absent')], true],
  ['absence after a visible check', [anchor({ expected: 'visible' }), proof('absent')], true],
  ['absence after visible: true', [anchor({ visible: true }), proof('hidden')], true],
  ['presence after a presence check', [anchor(), proof('visible')], false],
  ['absence after an absence check', [anchor({ expected: 'absent' }), proof('absent')], false],
  ['absence after visible: false', [anchor({ visible: false }), proof('absent')], false],
  [
    'absence after hidden: true',
    [anchor({ hidden: true, expected: 'visible' }), proof('absent')],
    false,
  ],
  // Only a literal `expected` has a polarity: a parameter could turn the anchor into an absence.
  [
    'absence after a parameterized check',
    [anchor({ expected: '{{params.state}}' }), proof('absent')],
    false,
  ],
  ['a parameterized check after a presence check', [anchor(), proof('{{params.state}}')], false],
  ['a parameterized check after navigation', [navigate, proof('{{params.state}}')], true],
  ['absence before navigation', [proof('absent'), navigate], false],
  ['absence before input', [proof('absent'), press], false],
  ['absence before a presence check', [proof('absent'), anchor()], false],
];

for (const [name, steps, counts] of cases)
  test(`ui.wait_for as proof: ${name} ${counts ? 'counts' : 'does not count'}`, () => {
    const document = recipe(chain(...steps));
    assertPlan(document, counts);
    if (counts) assert.equal(executed(document).verdict, 'proven');
    else assert.throws(() => executed(document), REFUSED);
  });

test('a ui.wait_for proves nothing after an anchor that failed', () => {
  for (const step of [navigate, press, anchor()])
    assert.equal(
      executed(recipe(chain(step, proof('absent'))), { failed: [step[0]] }).verdict,
      'missing',
    );
});

test('the executed order decides, not only a possible one', () => {
  assert.equal(
    executed(recipe(chain(anchor(), proof('absent'))), { order: ['ac1', 'anchor'] }).verdict,
    'missing',
  );
});

const call: Step = ['child', { action: 'call', ref: 'proof.child' }];
const provingCall: Step = ['child', { ...call[1], proves: ['AC-1'] }];
const check: Step = ['check', wait('absent')];
const childOf = (...steps: Step[]): Child => ({ workflow: recipe(chain(...steps)).workflow });

const callCases: [string, Step[], Step[], boolean][] = [
  ['valid order inside a call', [provingCall], [press, check], true],
  ['wrong order inside a call', [provingCall], [check, press], false],
  ['input before the call', [press, provingCall], [check], true],
  ['input after the call', [provingCall, press], [check], false],
  ['input inside an earlier call', [call, proof('absent')], [press], true],
  ['input inside a later call', [proof('absent'), call], [press], false],
];
for (const [name, steps, child, counts] of callCases)
  test(`plan order across calls: ${name}`, () => {
    assertPlan(recipe(chain(...steps)), counts, childOf(...child));
  });

test('the teardown of a called recipe anchors the caller only when the call can pass', () => {
  for (const [status, counts] of [
    ['pass', true],
    ['fail', false],
    ['unknown', false],
  ] as const)
    assertPlan(recipe(chain(call, proof('absent'))), counts, {
      workflow: {
        entry: 'stop',
        teardown: 'press',
        nodes: {
          stop: { action: 'end', status },
          press: { ...pressNode, next: 'closed' },
          closed: end,
        },
      },
    });
});

test('an anchor counts on a branch that leads to the check, not on a sibling or failing one', () => {
  const branch = (target: string) =>
    recipe({
      pick: { action: 'switch', cases: { a: 'press', b: 'ac1' }, default: 'done' },
      press: { ...pressNode, next: target },
      ac1: { ...proof('absent')[1], next: 'done' },
    });
  assertPlan(branch('ac1'), true);
  assertPlan(branch('done'), false);

  for (const [status, counts] of [
    ['pass', true],
    ['fail', false],
    ['unknown', false],
  ] as const)
    assertPlan(recipe(chain(call, proof('absent'))), counts, {
      workflow: {
        entry: 'pick',
        nodes: {
          pick: { action: 'switch', cases: { a: 'press' }, default: 'done' },
          press: { ...pressNode, next: 'stop' },
          stop: { action: 'end', status },
          done: end,
        },
      },
    });
});

test('a check is reached through both cases and default', () => {
  for (const [a, fallback] of [
    ['ac1', 'done'],
    ['done', 'ac1'],
  ] as const)
    assertPlan(
      recipe({
        press: { ...pressNode, next: 'pick' },
        pick: { action: 'switch', cases: { a }, default: fallback },
        ac1: { ...proof('absent')[1], next: 'done' },
      }),
      true,
    );
});

test('an anchor the entry never reaches does not count', () => {
  assertPlan(recipe({ ...chain(proof('absent')), orphan: { ...pressNode, next: 'ac1' } }), false);
});

test('teardown runs after the main path', () => {
  const withTeardown = (step: Step) =>
    recipe(
      { ...chain(step), ac1: { ...proof('absent')[1], next: 'cleaned' }, cleaned: end },
      { teardown: 'ac1' },
    );
  assertPlan(withTeardown(press), true);
  assertPlan(withTeardown(status), false);
});

test('v2 and unversioned packages replay the input-only rule; v3 counts navigation', () => {
  const navigated = recipe(chain(navigate, proof('absent'), press));
  const { proofInferenceVersion } = createRecipeInvocation(navigated, {}, '2026-01-01T00:00:00Z');
  assert.equal(proofInferenceVersion, 5);
  for (const version of [undefined, 2]) {
    // The old plan accepted an input anywhere, so a saved recording must still open.
    assert.equal(
      executed(recipe(chain(proof('absent'), press)), { version }).verdict,
      'missing',
      `early ${version}`,
    );
    assert.equal(executed(navigated, { version }).verdict, 'missing', `navigated ${version}`);
    assert.equal(
      executed(recipe(chain(anchor(), proof('absent'), press)), { version }).verdict,
      'missing',
      `anchored ${version}`,
    );
    assert.equal(
      executed(recipe(chain(press, proof('absent'))), { version }).verdict,
      'proven',
      `input ${version}`,
    );
  }
  assert.equal(executed(navigated, { version: proofInferenceVersion }).verdict, 'proven');
  // An explicit 0 or null is not an absent version, so it cannot borrow the unversioned rule.
  for (const version of [0, null, '3', 6])
    assert.throws(
      () => executed(recipe(chain(press, proof('absent'))), { version }),
      /Unsupported proof inference version/u,
      `version ${version}`,
    );
});

test('an undeclared proof mode follows the qualifying assertion from version 2 on', () => {
  const stateCall = recipe(chain(provingCall), {}, 'undeclared');
  const resolved = {
    'proof.child': childOf(press, status, [
      'read',
      { action: 'assert_output', source: 'log', contains: 'ready' },
    ]),
  };
  // The assertion is not a ui.* action itself, so only following its source finds the UI.
  const uiCall = {
    'proof.child': childOf(
      ['query', { action: 'ui.locators', test_ids: ['row'] }],
      ['read', { action: 'assert_output', source: 'query', contains: 'row' }],
    ),
  };
  const query = recipe(
    chain(
      ['query', { action: 'ui.locators', test_ids: ['row'] }],
      ['ac1', { action: 'assert_output', source: 'query', contains: 'row', proves: ['AC-1'] }],
    ),
    {},
    'undeclared',
  );
  for (const [version, called, queried] of [
    [undefined, 'visual', 'state'],
    [2, 'state', 'visual'],
    [3, 'state', 'visual'],
  ] as const) {
    assert.equal(executed(stateCall, { version, resolved }).proofMode, called, `call ${version}`);
    assert.equal(executed(query, { version }).proofMode, queried, `query ${version}`);
    assert.equal(
      executed(stateCall, { version, resolved: uiCall }).proofMode,
      'visual',
      `UI assertion in a call ${version}`,
    );
  }
});

test('a registered state claim needs a declared mode when its proof runs on the UI', () => {
  const claims: RecipeClaimDeclaration[] = [
    { id: 'AC-1', claim: 'The banner is absent.', proofMode: 'state' },
  ];
  const steps = chain(press, proof('absent'));
  const undeclared = recipe(steps, {}, 'undeclared');
  const refused = /AC-1 requires state proof, but the recipe infers visual proof/u;
  assert.throws(
    () => planRecipeEvidence(proofDocument(undeclared), new Map(), claims),
    refused,
    'a new run',
  );
  for (const version of [2, 3])
    assert.throws(() => executed(undeclared, { version, claims }), refused, `v${version}`);
  assert.equal(executed(undeclared, { version: undefined, claims }).verdict, 'proven');
  assert.equal(executed(recipe(steps), { claims }).verdict, 'proven');
  assert.equal(
    executed(
      recipe(
        chain(status, [
          'ac1',
          { action: 'assert_output', source: 'log', contains: 'ok', proves: ['AC-1'] },
        ]),
        {},
        'undeclared',
      ),
      { claims },
    ).verdict,
    'proven',
  );
});

/** A complete package as the runner writes it, with its verdict derived under `version`. */
function savedPackage(document: Recipe, version: number | undefined): RecordedEvidencePackageInput {
  const recipeRunId = 'saved';
  const digest = digestRecipeDocument(document);
  const { proofInferenceVersion: _recorded, ...unversioned } = createRecipeInvocation(
    document,
    {},
    '2026-01-01T00:00:00Z',
    undefined,
    recipeRunId,
  );
  const invocation = {
    ...unversioned,
    ...(version === undefined ? {} : { proofInferenceVersion: version }),
  };
  const nodes = Object.entries(document.workflow.nodes);
  return {
    invocation,
    recipe: document,
    recipeRunId,
    trace: nodes.map(([nodeId, node]) => ({
      nodeId,
      action: node.action,
      ok: true,
      output: {},
      ...(node.intent ? { intent: node.intent } : {}),
      ...(typeof node.status === 'string' ? { status: node.status } : {}),
    })),
    manifest: { version: 1, artifacts: [] },
    artifactDigests: {},
    timelines: {},
    recipeResolution: {
      schema_version: 1,
      root: { ref: '$root', digest },
      dependencies: [],
      edges: [],
    },
    resolvedRecipes: {},
    summary: {
      recipeRunId,
      startedAt: invocation.startedAt,
      invocationDigest: digestRecipeDocument(invocation),
      status: 'pass',
      total: nodes.length,
      passed: nodes.length,
      failed: 0,
      cause_counts: { subject: 0, harness: 0, environment: 0, unknown: 0 },
    },
    claims: {
      schemaVersion: 2,
      recipeRunId,
      criteria: [executed(document, { version: version === 6 ? 3 : version })],
      recording: { status: 'not-required', segments: [] },
    },
  };
}

test('package validation replays the version bound by the invocation digest', () => {
  const navigated = recipe(chain(navigate, proof('absent'), press));
  for (const [version, verdict] of [
    [undefined, 'missing'],
    [2, 'missing'],
    [3, 'proven'],
    [4, 'proven'],
    [5, 'proven'],
  ] as const) {
    const saved = savedPackage(navigated, version);
    assert.equal(saved.claims?.criteria[0]?.verdict, verdict);
    assert.deepEqual(validateRecordedEvidencePackage(saved).findings, [], `version ${version}`);
  }
  // Relabelling an old package as 3 breaks the digest its summary recorded.
  const saved = savedPackage(navigated, 2);
  const relabelled = {
    ...saved,
    invocation: { ...Object(saved.invocation), proofInferenceVersion: 3 },
  };
  assert.ok(
    validateRecordedEvidencePackage(relabelled).findings.some(
      ({ path }) => path === 'recipe-invocation.json',
    ),
  );
  assert.ok(
    validateRecordedEvidencePackage(savedPackage(navigated, 6)).findings.some(({ message }) =>
      /unsupported proof inference version/iu.test(message),
    ),
  );
});

test('package validation compares the stored proof mode of versioned packages', () => {
  const document = recipe(chain(press, proof('absent')), {}, 'undeclared');
  const paths = (version: number | undefined) => {
    const saved = savedPackage(document, version);
    const [claim] = saved.claims!.criteria;
    assert.equal(claim!.proofMode, 'visual');
    // Same verdict, so only the mode comparison can notice.
    const changed = {
      ...saved,
      claims: { ...saved.claims!, criteria: [{ ...claim!, proofMode: 'mixed' as const }] },
    };
    return validateRecordedEvidencePackage(changed).findings.map(({ path }) => path);
  };
  for (const version of [2, 3, 4, 5]) assert.deepEqual(paths(version), ['claims.AC-1.proofMode']);
  assert.deepEqual(paths(undefined), []);
});
