import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { SlotResource } from '@farmslot/protocol';

mock.module('../stream-feed/stream-feed.js', { namedExports: {} });

const { ResourceGrid } = await import('./resource-grid.js');

function makeStream(resourceId: string, resourceIndex: number) {
  return {
    resourceId,
    resourceIndex,
    resource: {
      id: resourceId,
      status: 'running',
      definition: {
        type: 'device',
        platform: 'ios',
        label: resourceId,
        streamable: true,
        controllable: true,
      },
      stream: { state: 'ready' },
    } as SlotResource,
  };
}

test('resource-grid keys stream-feed instances by slotId:resourceId via repeat directive', () => {
  const grid = Object.create(ResourceGrid.prototype) as Record<string, unknown>;
  const streams = [makeStream('ios-sim', 0), makeStream('android-emu', 1)];
  Object.defineProperty(grid, 'slotId', { value: 'slot-1', writable: true, configurable: true });
  Object.defineProperty(grid, 'streams', { value: streams, writable: true, configurable: true });

  const tpl = (Reflect.get(grid, 'render') as (this: unknown) => { values: unknown[] }).call(grid);
  const repeatDirective = tpl.values[0] as { values?: unknown[] };

  assert.ok(repeatDirective && Array.isArray(repeatDirective.values));
  assert.equal(repeatDirective.values[0], streams);
  const keyFn = repeatDirective.values[1] as (item: (typeof streams)[number]) => string;
  assert.equal(typeof keyFn, 'function');
  assert.deepEqual(streams.map(keyFn), ['slot-1:ios-sim', 'slot-1:android-emu']);
});
