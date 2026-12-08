import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { Events, Methods, type Run } from '@farmslot/protocol';

interface MockRequest {
  method: string;
  params: unknown;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

let requests: MockRequest[] = [];
let eventListeners = new Map<string, Set<(payload: unknown) => void>>();
const mockGateway = {
  connectionState: 'connected' as 'connected' | 'disconnected',
  request(method: string, params: unknown) {
    return new Promise((resolve, reject) => {
      requests.push({ method, params, resolve, reject });
    });
  },
  subscribe(event: string, listener: (payload: unknown) => void) {
    const set = eventListeners.get(event) ?? new Set();
    set.add(listener);
    eventListeners.set(event, set);
    return () => {
      set.delete(listener);
    };
  },
};

mock.module('../../../gateway-client.js', { namedExports: { gateway: mockGateway } });

const { buildPriorRecipeReplayOptions, resetPriorRecipeReplay, triggerPriorRecipeReplay } =
  await import('./prior-recipe-replay-controller.js');
import type { RunDetailHost } from './types.js';

function emitEvent(event: string, payload: unknown): void {
  for (const listener of eventListeners.get(event) ?? []) listener(payload);
}

function makeHost(run: Run) {
  let progressRetries = 0;
  let detailRetries = 0;
  let boundRecipeRunIds: string[] = [];
  const host = {
    run,
    priorFamilyProof: {
      runId: 'ancestor-run-1',
      headSha: 'abc1234',
      provenCount: 2,
      totalCount: 2,
      hasRecipe: true,
      canReplay: true,
    },
    _priorRecipeReplay: null,
    _priorRecipeReplayUnsub: undefined,
    _fleetSlots: [
      {
        slot: 'slot-1',
        currentRunId: run.id,
        agent: 'idle',
      },
    ],
    _pendingRecipeRunSelectionId: '',
    progressQuery: {
      retry: async () => {
        progressRetries += 1;
      },
    },
    detailQuery: {
      retry: async () => {
        detailRetries += 1;
      },
    },
    _actionsBlocked: () => false,
    _captureView: () => () => true,
    _bindRecipeRuns: (targetRun: Run) => {
      boundRecipeRunIds.push(targetRun.id);
    },
  } as unknown as RunDetailHost;
  return {
    host,
    stats: () => ({ progressRetries, detailRetries, boundRecipeRunIds }),
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'followup-run-1',
    familyId: 'family-1',
    project: 'example',
    flowType: 'pr-complete',
    mode: 'autonomous',
    status: 'done',
    slotId: 'slot-1',
    ticketOrPr: 'owner/repo#42',
    steps: [],
    decisions: [],
    createdAt: '2026-12-08T00:00:00Z',
    updatedAt: '2026-12-08T00:00:00Z',
    ...overrides,
  } as Run;
}

beforeEach(() => {
  requests = [];
  eventListeners = new Map();
  mockGateway.connectionState = 'connected';
});

test('triggerPriorRecipeReplay dispatches recipe.rerun with sourceRunId and refreshes queries on completion', async () => {
  const run = makeRun();
  const { host, stats } = makeHost(run);
  const options = buildPriorRecipeReplayOptions(host, run);
  assert.ok(options);
  assert.equal(options.disabled, false);

  const pending = triggerPriorRecipeReplay(host, run, 'ancestor-run-1');
  assert.equal(host._priorRecipeReplay?.running, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.method, Methods.RECIPE_RERUN);
  assert.deepEqual(requests[0]!.params, {
    runId: 'followup-run-1',
    slotId: 'slot-1',
    sourceRunId: 'ancestor-run-1',
  });

  requests[0]!.resolve({ requestId: 'recipe-9999' });
  await pending;
  assert.equal(host._priorRecipeReplay?.running, true);
  assert.equal(host._priorRecipeReplay?.requestId, 'recipe-9999');

  emitEvent(Events.SCRIPT_COMPLETE, {
    requestId: 'recipe-9999',
    exitCode: 0,
    artifactRoot: '/tmp/artifacts/recipe-runs/recipe-9999',
  });
  assert.equal(host._priorRecipeReplay?.running, false);
  assert.equal(host._priorRecipeReplay?.error, null);
  assert.equal(host._pendingRecipeRunSelectionId, 'live-run:recipe-9999');
  assert.deepEqual(stats(), {
    progressRetries: 1,
    detailRetries: 1,
    boundRecipeRunIds: ['followup-run-1'],
  });
});

test('triggerPriorRecipeReplay reports RPC rejections and non-zero completion errors cleanly', async () => {
  const run = makeRun();
  const { host } = makeHost(run);

  const first = triggerPriorRecipeReplay(host, run, 'ancestor-run-1');
  requests[0]!.reject(new Error('Slot slot-1 is not warm'));
  await first;
  assert.equal(host._priorRecipeReplay?.running, false);
  assert.equal(host._priorRecipeReplay?.error, 'Slot slot-1 is not warm');

  const second = triggerPriorRecipeReplay(host, run, 'ancestor-run-1');
  requests[1]!.resolve({ requestId: 'recipe-fail' });
  await second;
  emitEvent(Events.SCRIPT_COMPLETE, {
    requestId: 'recipe-fail',
    exitCode: 1,
    error: 'Recipe validation failed',
  });
  assert.equal(host._priorRecipeReplay?.running, false);
  assert.equal(host._priorRecipeReplay?.error, 'Recipe validation failed');

  resetPriorRecipeReplay(host);
  assert.equal(host._priorRecipeReplay, null);
});
