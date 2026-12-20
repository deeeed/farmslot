import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { indexWorkUnits, sumWorkCost, workAncestors, WorkWatermarks } from './reader.js';
import { serializeWorkSnapshot, type WorkSnapshot } from './schema.js';

const id = (index: number) => index.toString(16).padStart(32, '0');
const unit = (fields: Partial<WorkSnapshot> = {}): WorkSnapshot => ({
  v: 1,
  id: id(1),
  producer: 'org.example.agent',
  title: 'Work',
  state: 'running',
  seq: 1,
  at: 1,
  ...fields,
});

describe('observable work reader', () => {
  it('classifies replayed, conflicting and illegal successors', () => {
    const marks = new WorkWatermarks();
    const see = (fields: Partial<WorkSnapshot>, source = 'here') =>
      marks.observe(source, id(1), serializeWorkSnapshot(unit(fields))).kind;
    assert.equal(see({ seq: 3 }), 'new');
    assert.equal(see({ seq: 2 }), 'stale');
    assert.equal(see({ seq: 3 }), 'duplicate');
    assert.equal(see({ seq: 3, note: 'other bytes' }), 'conflict');
    assert.equal(see({ seq: 4, producer: 'org.example.other' }), 'quarantined');
    assert.equal(see({ seq: 4, parent: id(2) }), 'quarantined');
    assert.equal(see({ seq: 3 }), 'duplicate');
    assert.equal(see({ seq: 9, state: 'done' }), 'advanced');
    assert.equal(see({ seq: 10 }), 'quarantined');
    // Another source is another history, and the watermarks outlive the reader.
    assert.equal(see({ seq: 1 }, 'elsewhere'), 'new');
    const restored = new WorkWatermarks(JSON.parse(JSON.stringify(marks.entries())));
    const replay = serializeWorkSnapshot(unit({ seq: 8 }));
    assert.equal(restored.observe('here', id(1), replay).kind, 'stale');
    assert.equal(restored.observe('here', id(5), replay).kind, 'quarantined');
  });

  it('never counts unreported cost as zero', () => {
    assert.deepEqual(sumWorkCost([unit(), unit()]), {
      usd: null,
      reported: 0,
      unreported: 2,
      estimated: false,
    });
    const total = sumWorkCost([
      unit({ cost: { usd: 0.1, basis: 'metered' } }),
      unit({ cost: { usd: 0.2, basis: 'estimate' } }),
      unit(),
    ]);
    assert.deepEqual(total, { usd: 0.3, reported: 2, unreported: 1, estimated: true });
    assert.equal(sumWorkCost([unit({ cost: { usd: 0, basis: 'metered' } })]).usd, 0);
  });

  it('walks parents without looping, past the limit or through an ambiguous id', () => {
    const cycle = [unit({ parent: id(2) }), unit({ id: id(2), parent: id(1) })];
    const walked = workAncestors(cycle[0]!, indexWorkUnits(cycle));
    assert.deepEqual([walked.ancestors.length, walked.stopped], [1, 'cycle']);
    const chain = Array.from({ length: 70 }, (_, index) =>
      unit({ id: id(index + 1), ...(index < 69 ? { parent: id(index + 2) } : {}) }),
    );
    const long = workAncestors(chain[0]!, indexWorkUnits(chain));
    assert.deepEqual([long.ancestors.length, long.stopped], [64, 'limit']);
    const whole = workAncestors(chain[10]!, indexWorkUnits(chain));
    assert.deepEqual([whole.ancestors.length, whole.stopped], [59, undefined]);
    const child = unit({ parent: id(2) });
    const joined = indexWorkUnits([child, unit({ id: id(2) })], [unit({ id: id(2), seq: 9 })]);
    assert.equal(workAncestors(child, joined).stopped, 'unavailable');
  });
});
