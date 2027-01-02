import assert from 'node:assert/strict';
import test from 'node:test';

import {
  digestRecipeDocument,
  RECIPE_PROTOCOL_SCHEMA_URL,
  type RecipeClaimEvidence,
  type RecordedEvidencePackageInput,
  resolvedRecipeArtifactPath,
} from '@farmslot/protocol';

import { createRecipeInvocation } from '../src/core/invocation.js';
import {
  PROOF_INFERENCE_VERSION,
  type ProofDocument,
  proofDocument,
  type ProofNode,
} from '../src/evidence/assertions.js';
import { deriveRecipeClaims } from '../src/evidence/claims.js';
import { validateRecordedEvidencePackage } from '../src/evidence/package.js';
import { compareStoredClaims, deriveClaimsFromInput } from '../src/evidence/package-claims.js';
import { planRecipeEvidence } from '../src/evidence/plan.js';

const end: ProofNode = { action: 'end', status: 'pass' };

function makeChildWithStaticSwitches(options: { equalsValue?: unknown } = {}) {
  return {
    $schema: RECIPE_PROTOCOL_SCHEMA_URL,
    title: 'Child probe with static switches',
    paramsSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        navigate_home: { type: 'boolean', default: true },
        wait_test_id: { type: 'string' },
        mode: { type: 'string', default: 'state' },
      },
    },
    workflow: {
      entry: 'check_nav',
      nodes: {
        check_nav: {
          action: 'switch',
          value: '{{params.navigate_home}}',
          equals: options.equalsValue ?? true,
          cases: { match: 'go_home' },
          default: 'check_wait',
          intent: 'Decide whether to open the home view.',
        },
        go_home: {
          action: 'ui.navigate',
          target: 'home',
          intent: 'Open the home view before probing.',
          next: 'check_wait',
        },
        check_wait: {
          action: 'switch',
          value: '{{params.wait_test_id}}',
          is_set: true,
          cases: { match: 'wait_ui' },
          default: 'run_probe',
          intent: 'Decide whether a banner check is requested.',
        },
        wait_ui: {
          action: 'ui.wait_for',
          test_id: 'banner',
          expected: 'visible',
          intent: 'Confirm the banner appears on home.',
          next: 'run_probe',
        },
        run_probe: {
          action: 'command',
          cmd: 'node probe.js',
          intent: 'Run state probe command.',
          next: 'check_probe',
        },
        check_probe: {
          action: 'assert_output',
          source: 'run_probe',
          contains: 'ok',
          intent: 'Verify probe output is ok.',
          next: 'done',
        },
        done: end,
      },
    },
  };
}

function makeCallerRecipe(callParams: Record<string, unknown>, proofMode?: 'state' | 'visual') {
  return {
    $schema: RECIPE_PROTOCOL_SCHEMA_URL,
    title: 'Static switch caller',
    proofTargets: [
      {
        id: 'AC-1',
        claim: 'Probe confirms feature state.',
        ...(proofMode ? { proofMode } : {}),
      },
    ],
    workflow: {
      entry: 'step',
      nodes: {
        step: {
          action: 'call',
          ref: 'child.probe',
          params: callParams,
          proves: ['AC-1'],
          intent: 'Run child probe.',
          next: 'done',
        },
        done: end,
      },
    },
  };
}

function buildSavedPackage(options: {
  recipe: Record<string, unknown>;
  resolved?: Record<string, Record<string, unknown>>;
  trace: {
    nodeId: string;
    action: string;
    ok: boolean;
    output?: unknown;
    next?: string;
    intent?: string;
    status?: string;
  }[];
  version: 3 | 4 | 5;
  mutateClaim?: (claim: RecipeClaimEvidence) => RecipeClaimEvidence;
}): RecordedEvidencePackageInput {
  const recipeRunId = `run-v${options.version}`;
  const digest = digestRecipeDocument(options.recipe);
  const resolved = options.resolved ?? {};
  const resolvedByDigest: Record<string, Record<string, unknown>> = {};
  const dependencies = Object.entries(resolved).map(([ref, doc]) => {
    const depDigest = digestRecipeDocument(doc);
    resolvedByDigest[depDigest] = doc;
    return {
      ref,
      source: 'local',
      file: `${ref}.recipe.json`,
      digest: depDigest,
      artifact: resolvedRecipeArtifactPath(depDigest)!,
    };
  });
  const edges = Object.entries(
    (options.recipe.workflow as { nodes: Record<string, ProofNode> }).nodes,
  )
    .filter(([, node]) => node.action === 'call' && typeof node.ref === 'string')
    .map(([nodeId, node]) => ({ from: '$root', nodeId, to: String(node.ref) }));
  const baseInvocation = createRecipeInvocation(
    options.recipe,
    {},
    '2026-01-01T00:00:00Z',
    undefined,
    recipeRunId,
  );
  const invocation = {
    ...baseInvocation,
    proofInferenceVersion: options.version,
  };
  const packageSkeleton: RecordedEvidencePackageInput = {
    invocation,
    recipe: options.recipe,
    recipeRunId,
    trace: options.trace,
    manifest: { version: 1, artifacts: [] },
    artifactDigests: {},
    timelines: {},
    recipeResolution: {
      schema_version: 1,
      root: { ref: '$root', digest },
      dependencies,
      edges,
    },
    resolvedRecipes: resolvedByDigest,
    summary: {
      recipeRunId,
      startedAt: invocation.startedAt,
      invocationDigest: digestRecipeDocument(invocation),
      status: 'pass',
      total: options.trace.length,
      passed: options.trace.length,
      failed: 0,
      cause_counts: { subject: 0, harness: 0, environment: 0, unknown: 0 },
    },
    claims: {
      schemaVersion: 2,
      recipeRunId,
      criteria: [],
      recording: { status: 'not-required', segments: [] },
    },
  };
  const derived = deriveClaimsFromInput(packageSkeleton);
  const criteria = derived.map((claim) =>
    options.mutateClaim ? options.mutateClaim(claim) : claim,
  );
  return {
    ...packageSkeleton,
    claims: {
      schemaVersion: 2,
      recipeRunId,
      criteria,
      recording: { status: 'not-required', segments: [] },
    },
  };
}

test('PROOF_INFERENCE_VERSION is 5 and proofDocument retains paramsSchema defaults', () => {
  assert.equal(PROOF_INFERENCE_VERSION, 5);
  const raw = {
    paramsSchema: {
      type: 'object',
      properties: {
        navigate_home: { type: 'boolean', default: false },
        account: { type: 'string' },
      },
    },
    workflow: { entry: 'done', nodes: { done: end } },
  };
  assert.deepEqual(proofDocument(raw).paramsSchema, {
    properties: {
      navigate_home: { default: false },
      account: {},
    },
  });
});

test('v5 prunes static switch branches in called recipes while v4 keeps them and templates stay unpruned', () => {
  const child = makeChildWithStaticSwitches();
  const caller = makeCallerRecipe({ navigate_home: false });
  const docs = new Map([['child.probe', proofDocument(child)]]);

  const v5Plan = planRecipeEvidence(proofDocument(caller), docs, undefined, 5);
  assert.equal(v5Plan.nodes.has('step/go_home'), false);
  assert.equal(v5Plan.nodes.has('step/wait_ui'), false);
  assert.equal(v5Plan.nodes.has('step/check_probe'), true);

  // v4 does not prune static switches so historical v4 recordings replay unchanged.
  const v4Plan = planRecipeEvidence(proofDocument(caller), docs, undefined, 4);
  assert.equal(v4Plan.nodes.has('step/go_home'), true);
  assert.equal(v4Plan.nodes.has('step/wait_ui'), true);
  assert.equal(v4Plan.nodes.has('step/check_probe'), true);

  // Unresolved template in switch.equals or call.params keeps both branches under v5.
  const templatedEquals = makeChildWithStaticSwitches({ equalsValue: '{{params.mode}}' });
  const v5TemplatedEquals = planRecipeEvidence(
    proofDocument(caller),
    new Map([['child.probe', proofDocument(templatedEquals)]]),
    undefined,
    5,
  );
  assert.equal(v5TemplatedEquals.nodes.has('step/go_home'), true);

  const templatedParamCaller = makeCallerRecipe({ navigate_home: '{{params.flag}}' });
  const v5TemplatedParam = planRecipeEvidence(
    proofDocument(templatedParamCaller),
    docs,
    undefined,
    5,
  );
  assert.equal(v5TemplatedParam.nodes.has('step/go_home'), true);
});

test('v5 preserves next-only switch targets when a switch has no cases map', () => {
  const nextOnlyChild: ProofDocument = {
    paramsSchema: { properties: { mode: { default: 'go' } } },
    workflow: {
      entry: 'run_probe',
      nodes: {
        run_probe: { action: 'command', cmd: 'node probe.js', next: 'check_probe' },
        check_probe: {
          action: 'assert_output',
          source: 'run_probe',
          contains: 'ok',
          next: 'gate',
        },
        gate: {
          action: 'switch',
          value: '{{params.mode}}',
          equals: 'stop',
          next: 'nav',
        },
        nav: { action: 'ui.navigate', target: 'home', next: 'wait_ui' },
        wait_ui: { action: 'ui.wait_for', test_id: 'banner', expected: 'visible', next: 'done' },
        done: end,
      },
    },
  };
  const caller = makeCallerRecipe({ mode: 'go' });
  const v5Plan = planRecipeEvidence(
    proofDocument(caller),
    new Map([['child.probe', proofDocument(nextOnlyChild)]]),
    undefined,
    5,
  );
  assert.equal(v5Plan.nodes.has('step/nav'), true);
  assert.equal(v5Plan.nodes.has('step/wait_ui'), true);
  assert.equal(v5Plan.nodes.has('step/done'), true);

  const trace = [
    { nodeId: 'step/run_probe', action: 'command', ok: true, output: { stdout: 'ok' } },
    { nodeId: 'step/check_probe', action: 'assert_output', ok: true, output: { matched: true } },
    { nodeId: 'step/gate', action: 'switch', ok: true, output: { matched: false }, next: 'nav' },
    { nodeId: 'step/nav', action: 'ui.navigate', ok: true, output: {} },
    { nodeId: 'step/wait_ui', action: 'ui.wait_for', ok: true, output: {} },
    { nodeId: 'step/done', action: 'end', ok: true, output: {} },
    { nodeId: 'step', action: 'call', ok: true, output: {} },
    { nodeId: 'done', action: 'end', ok: true, output: {} },
  ];
  const [claim] = deriveRecipeClaims({
    recipeRunId: 'run-next-only',
    ...v5Plan,
    trace,
    artifacts: [],
    segments: [],
    proofRule: 5,
  });
  assert.equal(claim!.proofMode, 'visual');
  assert.equal(claim!.verdict, 'weak');
  assert.deepEqual(claim!.assertionIndices, [1, 4]);
});

test('v5 package with evidenceClass and static switch branches passes package validation and compareStoredClaims', () => {
  const child = makeChildWithStaticSwitches();
  // Undeclared proofMode: without v5 pruning, wait_ui would make this infer visual.
  const caller = makeCallerRecipe({ navigate_home: false });
  const trace = [
    {
      nodeId: 'step/check_nav',
      action: 'switch',
      ok: true,
      output: {},
      next: 'check_wait',
      intent: 'Decide whether to open the home view.',
    },
    {
      nodeId: 'step/check_wait',
      action: 'switch',
      ok: true,
      output: {},
      next: 'run_probe',
      intent: 'Decide whether a banner check is requested.',
    },
    {
      nodeId: 'step/run_probe',
      action: 'command',
      ok: true,
      output: { stdout: 'ok' },
      intent: 'Run state probe command.',
    },
    {
      nodeId: 'step/check_probe',
      action: 'assert_output',
      ok: true,
      output: { matched: true },
      intent: 'Verify probe output is ok.',
    },
    { nodeId: 'step/done', action: 'end', status: 'pass', ok: true, output: {} },
    { nodeId: 'step', action: 'call', ok: true, output: {}, intent: 'Run child probe.' },
    { nodeId: 'done', action: 'end', status: 'pass', ok: true, output: {} },
  ];
  const pkg = buildSavedPackage({
    recipe: caller,
    resolved: { 'child.probe': child },
    trace,
    version: 5,
  });
  const stored = pkg.claims!.criteria[0]!;
  assert.equal(stored.proofMode, 'state');
  assert.equal(stored.verdict, 'proven');
  assert.equal(stored.evidenceClass, 'controlled_probe');

  const validation = validateRecordedEvidencePackage(pkg);
  assert.equal(validation.status, 'valid', JSON.stringify(validation.findings));
  assert.deepEqual(validation.findings, []);

  const issues: [string, string][] = [];
  compareStoredClaims(pkg, deriveClaimsFromInput(pkg), (path, message) => {
    issues.push([path, message]);
  });
  assert.deepEqual(issues, []);
});

test('v4 package without pruneStaticSwitches still passes validation and keeps v4 claim rules', () => {
  const child = makeChildWithStaticSwitches();
  const caller = makeCallerRecipe({ navigate_home: false }, 'state');
  const trace = [
    {
      nodeId: 'step/check_nav',
      action: 'switch',
      ok: true,
      output: {},
      next: 'check_wait',
      intent: 'Decide whether to open the home view.',
    },
    {
      nodeId: 'step/check_wait',
      action: 'switch',
      ok: true,
      output: {},
      next: 'run_probe',
      intent: 'Decide whether a banner check is requested.',
    },
    {
      nodeId: 'step/run_probe',
      action: 'command',
      ok: true,
      output: { stdout: 'ok' },
      intent: 'Run state probe command.',
    },
    {
      nodeId: 'step/check_probe',
      action: 'assert_output',
      ok: true,
      output: { matched: true },
      intent: 'Verify probe output is ok.',
    },
    { nodeId: 'step/done', action: 'end', status: 'pass', ok: true, output: {} },
    { nodeId: 'step', action: 'call', ok: true, output: {}, intent: 'Run child probe.' },
    { nodeId: 'done', action: 'end', status: 'pass', ok: true, output: {} },
  ];
  const pkg = buildSavedPackage({
    recipe: caller,
    resolved: { 'child.probe': child },
    trace,
    version: 4,
  });
  assert.equal(pkg.claims!.criteria[0]!.evidenceClass, 'controlled_probe');
  const validation = validateRecordedEvidencePackage(pkg);
  assert.equal(validation.status, 'valid', JSON.stringify(validation.findings));

  // v4 replay still marks app.status-only runs missing (unlike v3).
  const branches: ProofDocument = {
    proofTargets: [{ id: 'AC-1', claim: 'Feature works.' }],
    workflow: {
      entry: 'pick',
      nodes: {
        pick: { action: 'switch', cases: { live: 'probe', down: 'status' } },
        probe: { action: 'command', cmd: 'node probe.js', next: 'check_probe' },
        check_probe: {
          action: 'assert_output',
          source: 'probe',
          contains: 'ok',
          proves: ['AC-1'],
          next: 'done',
        },
        status: { action: 'app.status', next: 'check_status' },
        check_status: {
          action: 'assert_output',
          source: 'status',
          contains: 'ok',
          proves: ['AC-1'],
          next: 'done',
        },
        done: end,
      },
    },
  };
  const plan = planRecipeEvidence(
    branches,
    new Map(),
    [{ id: 'AC-1', claim: 'Feature works.', proofMode: 'state' }],
    4,
  );
  const input = {
    recipeRunId: 'run-v4-status',
    ...plan,
    trace: [
      { nodeId: 'pick', action: 'switch', ok: true, output: {}, next: 'status' },
      { nodeId: 'status', action: 'app.status', ok: true, output: {}, next: 'check_status' },
      { nodeId: 'check_status', action: 'assert_output', ok: true, output: {}, next: 'done' },
    ],
    artifacts: [],
    segments: [],
  };
  assert.equal(deriveRecipeClaims({ ...input, proofRule: 4 })[0]!.verdict, 'missing');
  assert.equal(deriveRecipeClaims({ ...input, proofRule: 5 })[0]!.verdict, 'missing');
  assert.equal(deriveRecipeClaims({ ...input, proofRule: 3 })[0]!.verdict, 'proven');

  // v4 replay still keeps every assertion of a retried call's last run (unlike v3).
  const retryChild: ProofDocument = {
    workflow: {
      entry: 'tests',
      nodes: {
        tests: { action: 'command', cmd: 'yarn jest pay.test.ts', next: 'check_tests' },
        check_tests: { action: 'assert_output', source: 'tests', contains: 'ok', next: 'probe' },
        probe: { action: 'command', cmd: 'node probe.js', next: 'check_probe' },
        check_probe: { action: 'assert_output', source: 'probe', contains: 'ok', next: 'done' },
        done: end,
      },
    },
  };
  const retryRoot: ProofDocument = {
    proofTargets: [{ id: 'AC-1', claim: 'Feature works.' }],
    workflow: {
      entry: 'step',
      nodes: {
        step: {
          action: 'call',
          ref: 'retry.child',
          retryGroup: 'pay',
          proves: ['AC-1'],
          next: 'done',
        },
        done: end,
      },
    },
  };
  const retryPlan = planRecipeEvidence(
    retryRoot,
    new Map([['retry.child', retryChild]]),
    [{ id: 'AC-1', claim: 'Feature works.', proofMode: 'state' }],
    4,
  );
  const runOnce = (['tests', 'check_tests', 'probe', 'check_probe'] as const).map((id) => ({
    nodeId: `step/${id}`,
    action: retryChild.workflow.nodes[id]!.action,
    ok: true,
    output: {},
  }));
  const callDone = { nodeId: 'step', action: 'call', ok: true, output: {} };
  const retryInput = {
    recipeRunId: 'run-v4-retry',
    ...retryPlan,
    trace: [...runOnce, callDone, ...runOnce, callDone],
    artifacts: [],
    segments: [],
  };
  assert.deepEqual(
    deriveRecipeClaims({ ...retryInput, proofRule: 4 })[0]!.assertionIndices,
    [6, 8],
  );
  assert.deepEqual(
    deriveRecipeClaims({ ...retryInput, proofRule: 5 })[0]!.assertionIndices,
    [6, 8],
  );
  assert.deepEqual(deriveRecipeClaims({ ...retryInput, proofRule: 3 })[0]!.assertionIndices, [8]);
});

test('v3 legacy package without evidenceClass still passes validation', () => {
  const simpleRecipe = {
    $schema: RECIPE_PROTOCOL_SCHEMA_URL,
    title: 'Legacy v3',
    proofTargets: [{ id: 'AC-1', claim: 'Probe runs.', proofMode: 'state' }],
    workflow: {
      entry: 'run_probe',
      nodes: {
        run_probe: {
          action: 'command',
          cmd: 'node probe.js',
          intent: 'Run state probe.',
          next: 'check_probe',
        },
        check_probe: {
          action: 'assert_output',
          source: 'run_probe',
          contains: 'ok',
          proves: ['AC-1'],
          intent: 'Verify probe output.',
          next: 'done',
        },
        done: end,
      },
    },
  };
  const trace = [
    {
      nodeId: 'run_probe',
      action: 'command',
      ok: true,
      output: { stdout: 'ok' },
      intent: 'Run state probe.',
    },
    {
      nodeId: 'check_probe',
      action: 'assert_output',
      ok: true,
      output: { matched: true },
      intent: 'Verify probe output.',
    },
    { nodeId: 'done', action: 'end', status: 'pass', ok: true, output: {} },
  ];
  const pkg = buildSavedPackage({
    recipe: simpleRecipe,
    trace,
    version: 3,
    mutateClaim: ({ evidenceClass: _omitted, ...legacyClaim }) => legacyClaim,
  });
  assert.equal(pkg.claims!.criteria[0]!.evidenceClass, undefined);
  const validation = validateRecordedEvidencePackage(pkg);
  assert.equal(validation.status, 'valid', JSON.stringify(validation.findings));
});

for (const version of [4, 5] as const) {
  test(`tampered v${version} package with stripped or altered evidenceClass is refused`, () => {
    const simpleRecipe = {
      $schema: RECIPE_PROTOCOL_SCHEMA_URL,
      title: `Tamper v${version}`,
      proofTargets: [{ id: 'AC-1', claim: 'Probe runs.', proofMode: 'state' }],
      workflow: {
        entry: 'run_probe',
        nodes: {
          run_probe: {
            action: 'command',
            cmd: 'node probe.js',
            intent: 'Run state probe.',
            next: 'check_probe',
          },
          check_probe: {
            action: 'assert_output',
            source: 'run_probe',
            contains: 'ok',
            proves: ['AC-1'],
            intent: 'Verify probe output.',
            next: 'done',
          },
          done: end,
        },
      },
    };
    const trace = [
      {
        nodeId: 'run_probe',
        action: 'command',
        ok: true,
        output: { stdout: 'ok' },
        intent: 'Run state probe.',
      },
      {
        nodeId: 'check_probe',
        action: 'assert_output',
        ok: true,
        output: { matched: true },
        intent: 'Verify probe output.',
      },
      { nodeId: 'done', action: 'end', status: 'pass', ok: true, output: {} },
    ];
    const stripped = buildSavedPackage({
      recipe: simpleRecipe,
      trace,
      version,
      mutateClaim: ({ evidenceClass: _stripped, ...rest }) => rest,
    });
    const strippedResult = validateRecordedEvidencePackage(stripped);
    assert.equal(strippedResult.status, 'invalid');
    assert.ok(
      strippedResult.findings.some(
        ({ path, message }) =>
          path === 'claims.AC-1.evidenceClass' &&
          /Stored evidence class none differs from derived class controlled_probe/u.test(message),
      ),
      JSON.stringify(strippedResult.findings),
    );

    const directIssues: [string, string][] = [];
    compareStoredClaims(stripped, deriveClaimsFromInput(stripped), (path, message) => {
      directIssues.push([path, message]);
    });
    assert.deepEqual(
      directIssues.map(([path]) => path),
      ['claims.AC-1.evidenceClass'],
    );

    const altered = buildSavedPackage({
      recipe: simpleRecipe,
      trace,
      version,
      mutateClaim: (claim) => ({ ...claim, evidenceClass: 'observed_behavior' }),
    });
    const alteredResult = validateRecordedEvidencePackage(altered);
    assert.equal(alteredResult.status, 'invalid');
    assert.ok(
      alteredResult.findings.some(({ path }) => path === 'claims.AC-1.evidenceClass'),
      JSON.stringify(alteredResult.findings),
    );
  });
}
