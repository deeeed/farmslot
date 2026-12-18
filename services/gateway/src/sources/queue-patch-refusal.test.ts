import assert from 'node:assert/strict';
import test, { after, beforeEach } from 'node:test';

import { sourcePatchSha256 } from '@farmslot/protocol';

import {
  addItem,
  listItems,
  removeItem,
  resetDispatchQueueForTests,
} from '../backlog/dispatch-queue.js';
import { dispatchQueueAdd, dispatchQueueUpdate } from '../methods/dispatch/queue.js';

const PATCH = '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-stock\n+patched\n';

beforeEach(resetDispatchQueueForTests);
after(resetDispatchQueueForTests);

async function localPatch() {
  return {
    sourceId: 'provider',
    selection: 'local-patch' as const,
    baseCommit: 'a'.repeat(40),
    patchSha256: await sourcePatchSha256(PATCH),
    patchContent: PATCH,
  };
}

test('dispatch.queue.add and dispatch.queue.update refuse local patches and never persist their bytes', async (t) => {
  const patch = await localPatch();
  await assert.rejects(
    dispatchQueueAdd({
      project: 'farmslot-farm',
      flowType: 'dev',
      ticketOrPr: 'QUEUE-PATCH-ADD',
      sourceSelections: [patch],
    }),
    /only by direct run creation/,
  );
  assert.ok(!JSON.stringify(listItems()).includes('patched'));

  const item = addItem(
    {
      project: 'farmslot-farm',
      flowType: 'dev',
      ticketOrPr: 'QUEUE-PATCH-UPDATE',
      autoDispatch: false,
    },
    { kind: 'system' },
  );
  t.after(() => removeItem(item.id));
  await assert.rejects(
    dispatchQueueUpdate({ itemId: item.id, sourceSelections: [patch] }),
    /only by direct run creation/,
  );
  // Stripped selections (digest only) are refused too, by the RPC and by the stored queue itself.
  const { patchContent: _content, ...stripped } = patch;
  await assert.rejects(
    dispatchQueueUpdate({ itemId: item.id, sourceSelections: [stripped] }),
    /only by direct run creation/,
  );
  assert.throws(() => addStoredItem(item.id, [stripped]), /only by direct run creation/);
  assert.equal(listItems().find((row) => row.id === item.id)?.sourceSelections, undefined);
  assert.ok(!JSON.stringify(listItems()).includes('patched'));
});

function addStoredItem(
  itemId: string,
  sourceSelections: Parameters<typeof addItem>[0]['sourceSelections'],
) {
  return addItem(
    {
      project: 'farmslot-farm',
      flowType: 'dev',
      ticketOrPr: itemId,
      sourceSelections,
      autoDispatch: false,
    },
    { kind: 'system' },
  );
}
