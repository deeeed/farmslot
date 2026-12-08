import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { Methods, type RunCreateParams } from '@farmslot/protocol';

const stored = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => {
      stored.set(key, value);
    },
    removeItem: (key: string) => {
      stored.delete(key);
    },
    clear: () => {
      stored.clear();
    },
  },
});

const requests: Array<{ method: string; params: unknown }> = [];
let nextRunId = 'run-1';

mock.module('../../../gateway-client.js', {
  namedExports: {
    gateway: {
      request: async (method: string, params: unknown) => {
        requests.push({ method, params });
        return { run: { id: nextRunId } };
      },
    },
  },
});
mock.module('../../../state.js', {
  namedExports: {
    getState: () => ({ globalFilters: { projects: [], machines: [] }, fleet: null }),
    subscribe: () => () => undefined,
  },
});

const { buildDispatchCardGatewayRequest, handleInteractiveCardDispatch } =
  await import('./native-session-view-card-attachment-effects.js');

function makeHost() {
  return {
    cardReceipts: new Map(),
  } as unknown as Parameters<typeof handleInteractiveCardDispatch>[0];
}

test('handleInteractiveCardDispatch calls RUN_CREATE_NATIVE for transport=native and forwards executionTemplateId and qaProfileId', async () => {
  stored.clear();
  requests.length = 0;
  nextRunId = 'run-native-42';

  const host = makeHost();
  const params: RunCreateParams = {
    flowType: 'qa',
    project: 'demo-web',
    ticketOrPr: 'QA-42',
    slotId: 'alpha-idle-1',
    runner: 'codex',
    model: 'gpt-5.4',
    transport: 'native',
    executionTemplateId: 'validation/daily',
    qaProfileId: 'daily',
  };

  const result = await handleInteractiveCardDispatch(host, 'local:s1:10:0', params);
  assert.deepEqual(result, { runId: 'run-native-42' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.method, Methods.RUN_CREATE_NATIVE);
  assert.deepEqual(requests[0]?.params, {
    flowType: 'qa',
    project: 'demo-web',
    ticketOrPr: 'QA-42',
    slotId: 'alpha-idle-1',
    runner: 'codex',
    model: 'gpt-5.4',
    transport: 'native',
    executionTemplateId: 'validation/daily',
    qaProfileId: 'daily',
  });
  assert.equal(host.cardReceipts.get('local:s1:10:0')?.phase, 'dispatched');
});

test('handleInteractiveCardDispatch calls RUN_CREATE for tmux or omitted transport and strips blank optional IDs', async () => {
  stored.clear();
  requests.length = 0;
  nextRunId = 'run-tmux-99';

  const host = makeHost();
  const params: RunCreateParams = {
    flowType: 'fix-bug',
    project: 'demo-web',
    ticketOrPr: 'BUG-99',
    runner: 'claude',
    model: 'sonnet',
    transport: 'tmux',
    executionTemplateId: '  fix-bug/standard  ',
    qaProfileId: '   ',
  };

  const result = await handleInteractiveCardDispatch(host, 'local:s1:11:0', params);
  assert.deepEqual(result, { runId: 'run-tmux-99' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.method, Methods.RUN_CREATE);
  assert.deepEqual(requests[0]?.params, {
    flowType: 'fix-bug',
    project: 'demo-web',
    ticketOrPr: 'BUG-99',
    runner: 'claude',
    model: 'sonnet',
    transport: 'tmux',
    executionTemplateId: 'fix-bug/standard',
  });
  assert.equal('qaProfileId' in (requests[0]?.params as Record<string, unknown>), false);

  // Default omitted transport also routes to RUN_CREATE cleanly.
  const built = buildDispatchCardGatewayRequest({
    flowType: 'dev',
    project: 'demo-web',
    ticketOrPr: 'DEV-1',
  });
  assert.equal(built.method, Methods.RUN_CREATE);
  assert.equal('executionTemplateId' in built.payload, false);
  assert.equal('qaProfileId' in built.payload, false);
});
