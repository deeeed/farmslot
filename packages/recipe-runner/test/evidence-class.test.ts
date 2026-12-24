import assert from 'node:assert/strict';
import test from 'node:test';

import type { RecipeClaimDeclaration } from '@farmslot/protocol';

import type { ProofDocument, ProofNode, ProofTraceEntry } from '../src/evidence/assertions.js';
import { deriveRecipeClaims } from '../src/evidence/claims.js';
import { assertClaimsObserveBehavior, planRecipeEvidence } from '../src/evidence/plan.js';
import { isTestCommand } from '../src/evidence/test-command.js';

type Step = [id: string, node: ProofNode, output?: unknown, ok?: boolean];

const read = (source: string, claim = 'AC-1'): ProofNode => ({
  action: 'assert_output',
  source,
  contains: 'x',
  proves: [claim],
});
const jest: ProofNode = { action: 'command', cmd: 'yarn jest pay.test.ts' };
const shell: ProofNode = { action: 'command', cmd: 'node greet.js Ada' };
const status: ProofNode = { action: 'app.status' };
const press: ProofNode = { action: 'ui.press', test_id: 'pay' };
const shown: ProofNode = { action: 'ui.wait_for', text: 'Paid', proves: ['AC-1'] };

const claim = (extra: Partial<RecipeClaimDeclaration> = {}): RecipeClaimDeclaration => ({
  id: 'AC-1',
  claim: 'The payment is confirmed.',
  ...extra,
});

function document(steps: readonly Step[], claims: RecipeClaimDeclaration[]): ProofDocument {
  const nodes: Record<string, ProofNode> = {};
  steps.forEach(([id, node], at) => {
    nodes[id] = { ...node, next: steps[at + 1]?.[0] ?? 'done' };
  });
  nodes.done = { action: 'end', status: 'pass' };
  return { proofTargets: claims, workflow: { entry: steps[0]![0], nodes } };
}

function derive(steps: readonly Step[], claims = [claim({ proofMode: 'state' })]) {
  const plan = planRecipeEvidence(document(steps, claims), new Map());
  const trace: ProofTraceEntry[] = steps.map(([nodeId, node, output = {}, ok = true]) => ({
    nodeId,
    action: node.action,
    ok,
    output,
  }));
  return deriveRecipeClaims({
    recipeRunId: 'run',
    ...plan,
    trace,
    artifacts: [{ path: 'out/report.json', type: 'json', category: 'proof' }],
    segments: [],
  });
}
const classOf = (...steps: Step[]) => derive(steps)[0]!.evidenceClass;

test('app.status alone is refused as proof in every proof mode, through re-reads and calls', () => {
  const refuse = (steps: readonly Step[], proofMode?: RecipeClaimDeclaration['proofMode']) =>
    assert.throws(
      () =>
        assertClaimsObserveBehavior(
          planRecipeEvidence(document(steps, [claim({ proofMode })]), new Map()),
        ),
      /Only app\.status backs these claims.*AC-1.*unverified with the real blocker/,
    );
  const alone: Step[] = [
    ['status', status],
    ['check', read('status')],
  ];
  for (const mode of [undefined, 'state', 'visual', 'mixed'] as const) refuse(alone, mode);
  refuse([
    ['status', status],
    ['again', { action: 'state_read', source: 'status', path: '$' }],
    ['check', read('again')],
  ]);
  // An unasserted UI step in the same call does not turn the status read into proof.
  const child = document([['open', press], ...alone], []);
  delete child.proofTargets;
  delete child.workflow.nodes.check!.proves;
  assert.throws(
    () =>
      assertClaimsObserveBehavior(
        planRecipeEvidence(
          document([['step', { action: 'call', ref: 'child', proves: ['AC-1'] }]], [claim()]),
          new Map([['child', child]]),
        ),
      ),
    /Only app\.status backs these claims/,
  );
});

test('app.status beside a real observation, or proving nothing, is accepted', () => {
  const accept = (steps: readonly Step[]) =>
    assertClaimsObserveBehavior(
      planRecipeEvidence(document(steps, [claim({ proofMode: 'state' })]), new Map()),
    );
  accept([
    ['status', status],
    ['alive', read('status')],
    ['run', shell],
    ['check', read('run')],
  ]);
  accept([['status', status]]);
});

test('a visual claim on app.status and shell output is refused without suggesting state', () => {
  const plan = planRecipeEvidence(
    document(
      [
        ['status', status],
        ['alive', read('status')],
        ['tests', jest],
        ['check', read('tests')],
      ],
      [claim({ proofMode: 'visual' })],
    ),
    new Map(),
  );
  assert.throws(
    () => assertClaimsObserveBehavior(plan),
    (error: Error) => {
      assert.match(error.message, /AC-1 \(visual\).*UI observation/);
      assert.match(error.message, /record the claim as unverified with the real blocker/);
      assert.doesNotMatch(error.message, /proofMode/);
      return true;
    },
  );
});

test('the evidence class comes from what the executed assertions observed', () => {
  assert.equal(classOf(['open', press], ['shown', shown]), 'observed_behavior');
  assert.equal(
    classOf(['list', { action: 'echobridge.ui.query' }], ['check', read('list')]),
    'observed_behavior',
  );
  assert.equal(classOf(['run', shell], ['check', read('run')]), 'controlled_probe');
  assert.equal(
    classOf(['totals', { action: 'metamask.pay.read' }], ['check', read('totals')]),
    'controlled_probe',
  );
  assert.equal(classOf(['tests', jest], ['check', read('tests')]), 'tests_only');
  assert.equal(
    classOf(
      ['tests', jest],
      ['again', { action: 'state_read', source: 'tests', path: '$' }, { source: 'tests' }],
      ['check', read('again')],
    ),
    'tests_only',
  );
  assert.equal(classOf(['status', status], ['check', read('status')]), 'unverified');
});

test('a test or shell fallback never takes the class of the UI check beside it', () => {
  const ui: Step[] = [
    ['open', press],
    ['shown', shown],
  ];
  assert.equal(classOf(...ui, ['tests', jest], ['check', read('tests')]), 'tests_only');
  assert.equal(classOf(...ui, ['run', shell], ['check', read('run')]), 'controlled_probe');
  // Liveness adds nothing and takes nothing away.
  assert.equal(classOf(['status', status], ['alive', read('status')], ...ui), 'observed_behavior');
  // The UI check failed, and the suite passed as its declared retry.
  const retry = { retryGroup: 'confirm' };
  const [fallback] = derive([
    ['open', press],
    ['shown', { ...shown, ...retry }, {}, false],
    ['tests', jest],
    ['check', { ...read('tests'), ...retry }],
  ]);
  assert.equal(fallback!.verdict, 'proven');
  assert.equal(fallback!.evidenceClass, 'tests_only');
  // A required check that never ran leaves the claim unverified.
  const plan = planRecipeEvidence(
    document([...ui, ['run', shell], ['check', read('run')]], [claim({ proofMode: 'state' })]),
    new Map(),
  );
  const [missing] = deriveRecipeClaims({
    recipeRunId: 'run',
    ...plan,
    trace: [
      { nodeId: 'open', action: 'ui.press', ok: true, output: {} },
      { nodeId: 'shown', action: 'ui.wait_for', ok: true, output: {} },
    ],
    artifacts: [],
    segments: [],
  });
  assert.equal(missing!.verdict, 'missing');
  assert.equal(missing!.evidenceClass, 'unverified');
});

test('a file check is test output when only tests could have written it', () => {
  const report: ProofNode = {
    action: 'assert_json',
    path: 'out/report.json',
    assert: { path: '$.ok', operator: 'eq', value: true },
    proves: ['AC-1'],
  };
  const writes: ProofNode = { action: 'command', cmd: 'npx jest --outputFile out/report.json' };
  assert.equal(classOf(['tests', jest], ['check', report]), 'tests_only');
  assert.equal(classOf(['run', shell], ['tests', writes], ['check', report]), 'tests_only');
  assert.equal(classOf(['run', shell], ['check', report]), 'controlled_probe');
  assert.equal(classOf(['open', press], ['check', report]), 'controlled_probe');
});

test('a parent takes the weakest class of its children; a review claim has none', () => {
  const claims = derive(
    [
      ['open', press],
      ['shown', { ...shown, proves: ['ui'] }],
      ['tests', jest],
      ['check', read('tests', 'unit')],
    ],
    [
      claim(),
      claim({ id: 'ui', parentId: 'AC-1', proofMode: 'state' }),
      claim({ id: 'unit', parentId: 'AC-1', proofMode: 'state' }),
      claim({ id: 'AC-2', proofMode: 'review' }),
    ],
  );
  assert.deepEqual(
    claims.map(({ id, evidenceClass }) => [id, evidenceClass]),
    [
      ['AC-1', 'tests_only'],
      ['ui', 'observed_behavior'],
      ['unit', 'tests_only'],
      ['AC-2', undefined],
    ],
  );
  assert.equal('evidenceClass' in claims[3]!, false);
});

test('test commands are recognized behind package managers, paths, env and quotes', () => {
  for (const command of [
    'yarn jest',
    'CI=1 npx jest pay.test.ts',
    'node node_modules/jest/bin/jest.js',
    './node_modules/.bin/vitest run',
    'bash -lc "yarn jest"',
    'cd app && yarn workspace pay test:unit',
    'npm test',
    'node --test test/pay.test.mjs',
    'tsx --test test/pay.test.ts',
    'python3 -m pytest',
    'npx playwright test',
    './gradlew test',
  ])
    assert.equal(isTestCommand(command), true, command);
  for (const command of [
    'node greet.js Ada',
    'cat jest.config.ts',
    'yarn testing',
    'yarn build\ncat test',
    'curl http://localhost/latest',
    'npx playwright screenshot page.png',
  ])
    assert.equal(isTestCommand(command), false, command);
});
