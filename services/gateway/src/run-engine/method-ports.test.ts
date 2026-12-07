import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import type { PRStatus } from '@farmslot/protocol';

import { getDispatchPrRawReader, registerDispatchPrRawReader } from '../dispatch/pr-raw-port.js';
import {
  getMachineParkingMethodPort,
  MACHINE_PARKING_METHOD_PORT_KEYS,
  registerMachineParkingMethodPorts,
  resetMachineParkingMethodPortsForTest,
} from '../machine-parking/method-ports.js';
import { wireGatewayDomainPorts } from '../methods/wire-domain-ports.js';

import {
  getRunEngineMethodPort,
  registerRunEngineMethodPorts,
  resetRunEngineMethodPortsForTest,
  RUN_ENGINE_METHOD_PORT_KEYS,
} from './method-ports.js';

function makePRStatusFixture(pr = 1): PRStatus {
  return {
    pr,
    title: 'Test PR',
    summary: null,
    repo: 'org/repo',
    headRef: 'feat/test',
    project: 'demo',
    slot: null,
    session: null,
    checks: [],
    checkSummary: { passed: 0, failed: 0, pending: 0, skipped: 0, total: 0 },
    allPassed: true,
    anyFailed: false,
    failedNames: [],
    botComments: [],
    actionableBotComments: [],
    prState: 'OPEN',
    merged: false,
    mergeable: 'MERGEABLE',
    mergeConflict: false,
    reviewDecision: '',
    recommendation: 'READY',
  };
}

afterEach(() => {
  resetRunEngineMethodPortsForTest();
  resetMachineParkingMethodPortsForTest();
  registerDispatchPrRawReader(null);
});

test('run-engine method ports fail loudly when unregistered and honor onlyIfUnset', async () => {
  resetRunEngineMethodPortsForTest();
  assert.throws(
    () => getRunEngineMethodPort('killSlotAgents'),
    /RunEngine method port 'killSlotAgents' is not registered/,
  );

  const calls: string[] = [];
  registerRunEngineMethodPorts({
    killSlotAgents: async (slotId) => {
      calls.push(`first:${slotId}`);
    },
  });
  registerRunEngineMethodPorts(
    {
      killSlotAgents: async (slotId) => {
        calls.push(`default:${slotId}`);
      },
      teardownWorkerOnSlot: async (slotId) => {
        calls.push(`teardown:${slotId}`);
      },
    },
    { onlyIfUnset: true },
  );

  await getRunEngineMethodPort('killSlotAgents')('slot-1');
  await getRunEngineMethodPort('teardownWorkerOnSlot')('slot-2');
  assert.deepEqual(calls, ['first:slot-1', 'teardown:slot-2']);
});

test('machine-parking and dispatch PR raw ports fail loudly and honor onlyIfUnset', async () => {
  resetMachineParkingMethodPortsForTest();
  registerDispatchPrRawReader(null);

  assert.throws(
    () => getMachineParkingMethodPort('prStatus'),
    /MachineParking method port 'prStatus' is not registered/,
  );
  assert.throws(() => getDispatchPrRawReader(), /Dispatch PR raw reader is not registered/);

  const customPr = async () => ({ prStateStdout: 'custom' });
  const defaultPr = async () => ({ prStateStdout: 'default' });
  registerDispatchPrRawReader(customPr);
  registerDispatchPrRawReader(defaultPr, { onlyIfUnset: true });
  assert.equal(getDispatchPrRawReader(), customPr);

  const called: string[] = [];
  registerMachineParkingMethodPorts({
    prStatus: async () => {
      called.push('custom');
      return { pr: makePRStatusFixture(1) };
    },
  });
  registerMachineParkingMethodPorts(
    {
      prStatus: async () => {
        called.push('default');
        return { pr: makePRStatusFixture(2) };
      },
    },
    { onlyIfUnset: true },
  );
  await getMachineParkingMethodPort('prStatus')({ pr: 1, project: 'demo' });
  assert.deepEqual(called, ['custom']);
});

test('wireGatewayDomainPorts registers every run-engine, machine-parking, and dispatch port', () => {
  resetRunEngineMethodPortsForTest();
  resetMachineParkingMethodPortsForTest();
  registerDispatchPrRawReader(null);

  wireGatewayDomainPorts();

  for (const key of RUN_ENGINE_METHOD_PORT_KEYS) {
    assert.equal(typeof getRunEngineMethodPort(key), 'function', `missing run-engine port ${key}`);
  }
  for (const key of MACHINE_PARKING_METHOD_PORT_KEYS) {
    assert.equal(
      typeof getMachineParkingMethodPort(key),
      'function',
      `missing machine-parking port ${key}`,
    );
  }
  assert.equal(typeof getDispatchPrRawReader(), 'function');
});
