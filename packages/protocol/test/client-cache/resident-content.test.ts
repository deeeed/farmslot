import assert from 'node:assert/strict';
import test from 'node:test';

import { createResidentContentCache } from '../../src/client-cache/cache/resident-content.js';
import type { ContentKey } from '../../src/client-cache/index.js';

test('the running byte total evicts exactly what a full recount would', () => {
  const limit = 100;
  const resident = createResidentContentCache(limit);
  /** The same rules with every total recounted from the entries. */
  const model = new Map<string, { id: string; data: Uint8Array }>();
  const recount = () => [...model.values()].reduce((sum, { data }) => sum + data.byteLength, 0);
  const seen = { replaced: 0, evicted: 0, forgotten: 0, oversized: 0, cleared: 0 };
  let seed = 11;
  const random = (below: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((seed / 2_147_483_648) * below);
  };
  const aliases = Array.from({ length: 24 }, (_, index) => `alias-${index}`);
  for (let step = 0; step < 20_000; step++) {
    const action = random(200);
    const id = `id-${random(12)}`;
    if (action === 0) {
      seen.cleared++;
      resident.clear();
      model.clear();
    } else if (action < 40) {
      resident.forget({ kind: 'artifact', id });
      for (const [alias, value] of model)
        if (value.id === id) {
          seen.forgotten++;
          model.delete(alias);
        }
    } else {
      const alias = aliases[random(aliases.length)];
      // Empty and exactly full bodies included; a few are larger than the whole limit.
      const data = new Uint8Array(random(10) ? random(40) : 90 + random(16)).fill(step % 256);
      const key: ContentKey = { kind: 'artifact', id };
      resident.remember(alias, key, data);
      if (model.delete(alias)) seen.replaced++;
      if (data.byteLength > limit) seen.oversized++;
      else {
        model.set(alias, { id, data });
        for (const old of model.keys()) {
          if (recount() <= limit) break;
          seen.evicted++;
          model.delete(old);
        }
      }
    }
    for (const alias of aliases)
      assert.deepEqual(resident.peek(alias), model.get(alias)?.data, `step ${step}, ${alias}`);
  }
  for (const [name, count] of Object.entries(seen)) assert(count > 20, `${name}: ${count}`);
});

test('inserting a report does not revisit the reports already held', () => {
  let sizesRead = 0;
  // A subclass survives the cache's own slice(), so this counts every size the cache looks at.
  class CountedBytes extends Uint8Array {
    override get byteLength(): number {
      sizesRead++;
      return super.byteLength;
    }
  }
  const resident = createResidentContentCache();
  const count = 2_000;
  for (let i = 0; i < count; i++)
    resident.remember(`report-${i}`, { kind: 'artifact', id: `${i}` }, new CountedBytes(16));
  assert.equal(resident.peek('report-0')?.length, 16);
  assert(sizesRead <= count * 4, `${sizesRead} size reads for ${count} reports`);
});
