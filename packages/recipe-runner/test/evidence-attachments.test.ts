// ADR-083: `index_artifacts` files indexed stills under a claim without proving it.
import assert from 'node:assert/strict';
import test from 'node:test';

import type { ProofDocument, ProofNode } from '../src/evidence/assertions.js';
import { deriveRecipeClaims } from '../src/evidence/claims.js';
import { planRecipeEvidence } from '../src/evidence/plan.js';

const declarations = [
  { id: 'AC1', claim: 'The window shows one row.', proofMode: 'state' as const },
];

function recipe(nodes: ProofDocument['workflow']['nodes']): ProofDocument {
  return { proofTargets: declarations, workflow: { nodes } };
}

const capture = { action: 'command', command: 'capture-helper still window.png' };
const indexStill = {
  action: 'index_artifacts',
  artifacts: ['window.png'],
  proves: ['AC1'],
};
const check = {
  action: 'assert_output',
  source: 'capture',
  contains: 'one row',
  proves: ['AC1'],
};

test('an indexed still is filed under the claim an observation-bound expectation proves', () => {
  const plan = planRecipeEvidence(recipe({ capture, check, attach: indexStill }), new Map());
  const [claim] = deriveRecipeClaims({
    recipeRunId: 'attempt',
    ...plan,
    trace: [
      { nodeId: 'capture', action: 'command', ok: true, output: { stdout: 'one row' } },
      { nodeId: 'check', action: 'assert_output', ok: true, output: { matched: true } },
      { nodeId: 'attach', action: 'index_artifacts', ok: true, output: {} },
    ],
    artifacts: [{ path: 'window.png', type: 'screenshot', nodeId: 'attach' }],
    segments: [],
  });
  assert.equal(claim?.verdict, 'proven');
  assert.deepEqual(claim?.recipeNodes, ['check'], 'the attachment is not a required proof');
  assert.deepEqual(claim?.evidence, ['window.png']);
});

test('a claim backed only by index_artifacts is still refused', () => {
  assert.throws(
    () => planRecipeEvidence(recipe({ capture, attach: indexStill }), new Map()),
    /Node attach attaches evidence to claim AC-1, which no observation-bound expectation proves/,
  );
  // A vacuous expectation beside it is refused, so it cannot back the attachment.
  assert.throws(
    () =>
      planRecipeEvidence(
        recipe({ capture, check: { ...check, contains: '' }, attach: indexStill }),
        new Map(),
      ),
    /observation-bound expectation/,
  );
});

test('derivation never counts an attachment as proof, even if planning was bypassed', () => {
  const plan = { declarations, nodes: new Map([['attach', { ...indexStill }]]) };
  const [claim] = deriveRecipeClaims({
    recipeRunId: 'attempt',
    ...plan,
    trace: [{ nodeId: 'attach', action: 'index_artifacts', ok: true, output: {} }],
    artifacts: [{ path: 'window.png', type: 'screenshot', nodeId: 'attach' }],
    segments: [],
  });
  assert.equal(claim?.verdict, 'missing');
});

test('a proven child claim backs media filed under its parent', () => {
  const family = [
    { id: 'case', claim: 'The window works.', kind: 'qa-case' as const },
    { id: 'AC1', claim: 'It shows one row.', kind: 'qa-check' as const, parentId: 'case' },
  ];
  const plan = planRecipeEvidence(
    {
      proofTargets: family,
      workflow: { nodes: { capture, check, attach: { ...indexStill, proves: ['case'] } } },
    },
    new Map(),
  );
  assert.deepEqual(plan.nodes.get('attach')?.proves, ['case']);
  // Swapping the parent and child leaves the child without proof of its own.
  assert.throws(
    () =>
      planRecipeEvidence(
        {
          proofTargets: family,
          workflow: {
            nodes: { capture, check: { ...check, proves: ['case'] }, attach: indexStill },
          },
        },
        new Map(),
      ),
    /attaches evidence to claim AC-1/,
  );
});

test('an assertion over a read of the indexed file list observes nothing', () => {
  // index_artifacts → state_read → assert_output: the "proof" only checks a file name.
  const listing = {
    attach: indexStill,
    read: { action: 'state_read', source: 'attach', path: '$.artifacts[0]' },
    check: { ...check, source: 'read', contains: 'window.png' },
  };
  assert.throws(
    () => planRecipeEvidence(recipe(listing), new Map()),
    /Node check declares proof without an observation-bound expectation/,
  );
  // Derivation refuses it too when planning is bypassed.
  const [claim] = deriveRecipeClaims({
    recipeRunId: 'attempt',
    declarations,
    nodes: new Map(Object.entries(listing)),
    trace: [
      { nodeId: 'attach', action: 'index_artifacts', ok: true, output: {} },
      { nodeId: 'read', action: 'state_read', ok: true, output: { value: 'window.png' } },
      { nodeId: 'check', action: 'assert_output', ok: true, output: { matched: true } },
    ],
    artifacts: [{ path: 'window.png', type: 'screenshot', nodeId: 'attach' }],
    segments: [],
  });
  assert.equal(claim?.verdict, 'missing');
  // A read of a real observation still proves.
  const observed = { ...listing, read: { ...listing.read, source: 'capture' }, capture };
  assert.doesNotThrow(() => planRecipeEvidence(recipe(observed), new Map()));
});

test('a templated read is judged on the source it resolved to at run time', () => {
  const listing = new Map<string, ProofNode>([
    ['attach', { ...indexStill }],
    ['capture', { ...capture }],
    ['read', { action: 'state_read', source: '{{params.from}}', path: '$.artifacts[0]' }],
    ['check', { ...check, source: 'read', contains: 'window.png' }],
  ]);
  const derive = (resolved: string | undefined) =>
    deriveRecipeClaims({
      recipeRunId: 'attempt',
      declarations,
      nodes: listing,
      trace: [
        { nodeId: 'capture', action: 'command', ok: true, output: { stdout: 'one row' } },
        { nodeId: 'attach', action: 'index_artifacts', ok: true, output: {} },
        {
          nodeId: 'read',
          action: 'state_read',
          ok: true,
          output: { ...(resolved ? { source: resolved } : {}), value: 'window.png' },
        },
        { nodeId: 'check', action: 'assert_output', ok: true, output: { matched: true } },
      ],
      artifacts: [],
      segments: [],
    })[0]?.verdict;
  assert.equal(derive('attach'), 'missing', 'it read the indexed file list');
  assert.equal(derive(undefined), 'missing', 'an unrecorded template cannot be followed');
  assert.equal(derive('capture'), 'proven', 'it read a real observation');
});
