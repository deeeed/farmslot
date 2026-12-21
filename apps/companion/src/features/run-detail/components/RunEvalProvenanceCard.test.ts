/**
 * The eval reference card, rendered with `react-dom/server` over DOM stand-ins for
 * `react-native`, as in `RunPosturePanel.test.ts`. Proves what the card says and opens for each
 * read state; it does not prove native layout.
 */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React from 'react';

import type { EvalPackageSource, Run } from '@farmslot/protocol';
import type { ResourceQuery, ResourceQueryState } from '@farmslot/protocol/client-cache';

const presses = new Map<string, () => void>();
function primitive(tag: string) {
  return function Primitive(props: {
    children?: React.ReactNode;
    testID?: string;
    onPress?: () => void;
  }) {
    if (props.testID && props.onPress) presses.set(props.testID, props.onPress);
    return React.createElement(tag, { 'data-testid': props.testID }, props.children);
  };
}

const opened: string[] = [];
const queries: (ResourceQuery<unknown> | undefined)[] = [];
let observation: ResourceQueryState<unknown> = { status: 'loading' };

mock.module('react-native', {
  namedExports: {
    View: primitive('div'),
    Text: primitive('span'),
    StyleSheet: { create: (sheet: unknown) => sheet },
    Linking: { openURL: async (url: string) => void opened.push(url) },
  },
});
const pushed: unknown[] = [];
mock.module('expo-router', {
  namedExports: { useRouter: () => ({ push: (route: unknown) => void pushed.push(route) }) },
});
mock.module('../../../hooks/useResourceQuery', {
  namedExports: {
    useResourceQuery: (query: ResourceQuery<unknown> | undefined) => {
      queries.push(query);
      return observation;
    },
  },
});
mock.module('../../../lib/feedback', { namedExports: { toast: { error: () => undefined } } });
const retried: unknown[] = [];
mock.module('../../../lib/resource-cache', {
  namedExports: {
    getResourceCache: () => ({ retry: async (query: unknown) => void retried.push(query) }),
  },
});
// The status slot's own wording is the shared component's; the card owes it this read and a retry.
mock.module('../../../components/ResourceReadStatus', {
  namedExports: {
    ResourceReadStatus: (props: {
      observation: ResourceQueryState;
      label: string;
      onRetry: () => void;
    }) => {
      presses.set('retry', props.onRetry);
      return props.observation.error
        ? React.createElement('i', null, `${props.label}: ${props.observation.error.message}`)
        : null;
    },
  },
});

const run: Run = {
  id: 'run-1',
  familyId: 'experiment-0123456789abcdef0123',
  lane: 'comparison',
  flowType: 'fix-bug',
  mode: 'autonomous',
  status: 'done',
  project: 'demo',
  ticketOrPr: 'EVAL-0123456789AB',
  slotId: null,
  branch: null,
  taskFile: null,
  steps: [],
  decisions: [],
  metrics: { nudgeCount: 0, runner: 'claude', model: 'sonnet' },
  skillsSourceOverride: {
    mode: 'ref',
    requestedRef: 'feat/loop',
    resolvedSha: '1234567a'.repeat(5),
    dirty: true,
    digest: 'd',
    resolvedPath: '/private/skills',
  },
  engineState: {
    evalExperiment: {
      experimentId: 'experiment-0123456789abcdef0123',
      experimentKey: '0123',
      experimentManifestPath: '/evals/manifest.json',
      packagePath: '/evals/candidate.json',
      candidateStrategyFingerprint: 'f',
      trialId: 'trial-1',
    },
  },
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function answered(source: EvalPackageSource): ResourceQueryState<unknown> {
  return {
    status: 'ready',
    data: {
      run: { id: run.id },
      candidatePackage: { source },
      comparisonEligibility: { status: 'pending' },
      experimentManifest: {
        datasetId: 'cart-bugs',
        case: { caseId: 'case-7', source },
        trials: [],
      },
    },
  };
}

async function render(shown: Run, state: ResourceQueryState<unknown>): Promise<string> {
  observation = state;
  presses.clear();
  const server = await import('react-dom/server');
  const { RunEvalProvenanceCard } = await import('./RunEvalProvenanceCard');
  return server.renderToStaticMarkup(React.createElement(RunEvalProvenanceCard, { run: shown }));
}

test('the card names the reference PR, its facts and eligibility, and opens the PR', async () => {
  const html = await render(
    run,
    answered({ kind: 'merged-pr', repo: 'acme/app', prNumber: 42, title: 'Keep totals' }),
  );
  assert.match(html, /acme\/app#42/u);
  assert.match(html, /Keep totals/u);
  assert.match(html, /companion-eval-fact-dataset.*cart-bugs/u);
  assert.match(html, /companion-eval-fact-skills.*feat\/loop @ 1234567 · dirty/u);
  assert.match(html, /companion-eval-eligibility">pending</u);
  presses.get('companion-eval-reference')?.();
  assert.deepEqual(opened, ['https://github.com/acme/app/pull/42']);
  assert.equal(queries.at(-1)?.method, 'eval.trial.result.get');
});

test('a prior-run reference opens that run in the app', async () => {
  await render(run, answered({ kind: 'prior-run', runId: 'run-0' }));
  presses.get('companion-eval-reference')?.();
  assert.deepEqual(pushed, [{ pathname: '/run/[id]', params: { id: 'run-0' } }]);
});

test('a refused read keeps what the run itself says and gives the reason', async () => {
  const html = await render(run, {
    status: 'error',
    error: { code: 'FORBIDDEN', message: 'admin only' },
  });
  assert.match(html, /eval result: admin only/u);
  assert.match(html, /feat\/loop @ 1234567/u);
  assert.doesNotMatch(html, /Loading reference/u);
});

test('a failed reread is reported beside the saved eligibility, with a retry', async () => {
  const html = await render(run, {
    ...answered({ kind: 'package', packageId: 'pkg-12' }),
    status: 'stale',
    error: { code: 'UNAVAILABLE', message: 'reread failed' },
  });
  assert.match(html, /companion-eval-eligibility">pending</u);
  assert.match(html, /eval result: reread failed/u);
  presses.get('retry')?.();
  assert.equal(retried.length, 1);
});

test('an ordinary run renders nothing and reads no trial result', async () => {
  const ordinary: Run = { ...run, lane: 'production', engineState: undefined };
  assert.equal(await render(ordinary, { status: 'loading' }), '');
  assert.equal(queries.at(-1), undefined);
});
