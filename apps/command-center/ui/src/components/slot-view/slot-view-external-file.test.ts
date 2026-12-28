import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentContext, Run } from '@farmslot/protocol';

import '../../testing/page-globals.js';

import { litBinding, litText } from '../../testing/lit-text.js';

import type { SlotView } from './slot-view.js';

const { slotWorkbench } = await import('../../testing/slot-workbench.js');
const { openSlotViewExternalFile, renderSlotViewExternalFile } =
  await import('./slot-view-external-file.js');

const context = (id: string, sessionId: string, generation?: string) =>
  ({
    id,
    runId: 'run',
    slotId: 'slot',
    role: id,
    label: id,
    nativeSession: {
      sessionId,
      executionNodeId: `node-${id}`,
      ownerPrincipalId: 'owner',
      leaseId: `lease-${id}`,
      commandId: 'initial',
      generation,
    },
  }) as AgentContext;

function slot(agentContexts: AgentContext[]) {
  const view = {
    slotId: 'slot',
    _slot: null,
    _linkedRun: { id: 'run', slotId: 'slot', agentContexts } as Run,
    _workbench: slotWorkbench([], 'slot'),
    _selectedAgentContext: () => view._linkedRun.agentContexts?.[0],
    requestUpdate: () => undefined,
  };
  return view;
}

test('a file outside the checkout is read by the session that linked it, whoever is selected', () => {
  const [dev, review] = [context('dev', 'one', 'g1'), context('review', 'two', 'g2')];
  const view = slot([dev, review]);
  const host = view as Partial<SlotView> as SlotView;
  openSlotViewExternalFile(host, 'one', { path: '/tmp/run.log', line: 12 }, false);
  const [{ ref }] = view._workbench.tabs;
  const shown = () => renderSlotViewExternalFile(host, ref);
  const target = {
    sessionId: 'one',
    executionNodeId: 'node-dev',
    worker: { runId: 'run', contextId: 'dev', generation: 'g1', leaseId: 'lease-dev' },
  };
  assert.deepEqual(litBinding(shown(), '.target='), target);
  assert.equal(litBinding(shown(), '.path='), '/tmp/run.log');
  assert.equal(litBinding(shown(), '.line='), 12);

  view._linkedRun = { ...view._linkedRun, agentContexts: [review, dev] };
  assert.deepEqual(litBinding(shown(), '.target='), target, 'another chat is selected');
  for (const agentContexts of [[review], [context('dev', 'one')]]) {
    view._linkedRun = { ...view._linkedRun, agentContexts };
    assert.match(litText(shown()), /Only the chat that linked/, 'gone, or not started');
  }
});
