import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MAX_SNAPSHOT_BYTES } from './json.js';
import {
  MAX_WORK_STEPS,
  parseWorkSnapshot,
  serializeWorkSnapshot,
  type WorkSnapshot,
} from './schema.js';

const base: WorkSnapshot = {
  v: 1,
  id: '515086980c177e61d4e87e4c18bdf438',
  producer: 'org.example.rounding-tests',
  title: 'Check invoice rounding',
  state: 'running',
  seq: 1,
  at: 1797777068000,
};
const parse = (text: string | Uint8Array) =>
  parseWorkSnapshot(typeof text === 'string' ? Buffer.from(text) : text);
const withFields = (fields: object) => JSON.stringify({ ...base, ...fields });
/** Raw text spliced in as a final field, for input JSON.stringify cannot write. */
const raw = (field: string) => `${JSON.stringify(base).slice(0, -1)},${field}}`;
const nested = (levels: number) => `${'{"a":'.repeat(levels)}1${'}'.repeat(levels)}`;

describe('observable work L0 snapshot', () => {
  it('reads the specification examples and a producer nobody has heard of', () => {
    const ci = {
      state: 'done',
      note: '42 cases completed',
      proof: { format: 'org.example.test-report.v1', digest: `sha256:${'5d'.repeat(32)}` },
    };
    assert.equal(parse(withFields(ci)).state, 'done');
    const editor = {
      producer: 'studio.unheard-of.editor-agent',
      state: 'blocked',
      parent: '885350c42504b8c64a0080c05e49df76',
      plan: { total: 5, done: 2, current: 'Choose a policy' },
      ask: { text: 'How?', choices: { keep: 'Keep them', skip: 'Skip them' } },
      ext: { 'org.example.agent': { model: 'x', nested: { list: [1, null, true] } } },
    };
    const snapshot = parse(withFields(editor));
    assert.equal(snapshot.producer, 'studio.unheard-of.editor-agent');
    assert.deepEqual(parse(serializeWorkSnapshot(snapshot)), snapshot);
  });

  it('refuses malformed and ambiguous bytes', () => {
    const cases: [string, string | Uint8Array, RegExp][] = [
      ['truncated', '{"v":1', /expected "," or "}"/],
      ['trailing text', `${JSON.stringify(base)} x`, /after the document/],
      ['not an object', '[]', /not one JSON object/],
      ['byte order mark', `\uFEFF${JSON.stringify(base)}`, /byte order mark/],
      ['invalid UTF-8', Buffer.from([0x7b, 0xff, 0x7d]), /not valid UTF-8/],
      ['duplicate key', raw('"v":1'), /duplicate key "v"/],
      ['escaped duplicate key', raw('"\\u0076":1'), /duplicate key "v"/],
      ['nested duplicate key', raw('"ext":{"a.b":{"x":1,"x":2}}'), /duplicate key "x"/],
      ['lone surrogate', raw('"note":"\\ud800"'), /invalid Unicode/],
      ['control character', raw('"note":"a\\nb"'), /control character/],
      ['control character in a key', raw('"ext":{"a.b":{"\\u0007":1}}'), /control character/],
      ['fraction', raw('"progressAt":1.5'), /not an integer/],
      ['fraction lost to rounding', raw('"progressAt":1.00000000000000000001'), /not an integer/],
      [
        'rounded fraction with an exponent',
        raw('"progressAt":1.00000000000000000001e0'),
        /integer/,
      ],
      ['fraction that underflows', raw('"progressAt":1e-400'), /not an integer/],
      ['unsafe integer', raw('"progressAt":9007199254740992'), /safe range/],
      ['fraction in an extension', raw('"ext":{"a.b":{"x":0.5}}'), /not an integer/],
      ['leading zero', raw('"progressAt":01'), /expected "," or "}"/],
    ];
    for (const [name, bytes, message] of cases)
      assert.throws(() => parse(bytes), { exitCode: 2, message }, name);
  });

  it('accepts whole numbers however they are written', () => {
    for (const [literal, value] of [
      ['1.0', 1],
      ['1.5e1', 15],
      ['100e-2', 1],
      ['0e-9', 0],
    ] as const)
      assert.equal(parse(raw(`"progressAt":${literal}`)).progressAt, value);
  });

  it('holds the byte, depth and code point limits at their exact edges', () => {
    const padded = `${JSON.stringify(base)}${' '.repeat(MAX_SNAPSHOT_BYTES)}`;
    assert.ok(parse(padded.slice(0, MAX_SNAPSHOT_BYTES)));
    assert.throws(() => parse(padded.slice(0, MAX_SNAPSHOT_BYTES + 1)), /larger than 16384/);
    // The root and ext are two containers; six more reach the limit of eight.
    assert.ok(parse(raw(`"ext":{"a.b":${nested(6)}}`)));
    assert.throws(() => parse(raw(`"ext":{"a.b":${nested(7)}}`)), /more than 8 nested/);
    assert.ok(parse(withFields({ title: '🧪'.repeat(120) })));
    assert.throws(() => parse(withFields({ title: '🧪'.repeat(121) })), /title must be/);
    assert.throws(() => parse(withFields({ title: '' })), /title must be/);
    assert.ok(parse(withFields({ note: 'é'.repeat(512) })));
    assert.throws(() => parse(withFields({ note: 'é'.repeat(513) })), /note must be/);
  });

  it('takes 1 to 20 distinct named steps whose plan is what they add up to', () => {
    const steps = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `s${index + 1}`,
        title: `Step ${index + 1}`,
        status: 'pending',
      }));
    const plan = (total: number) => ({ total, done: 0 });
    const full = parse(withFields({ plan: plan(MAX_WORK_STEPS), steps: steps(MAX_WORK_STEPS) }));
    assert.equal(full.steps?.length, 20);
    assert.deepEqual(parse(serializeWorkSnapshot(full)), full);
    const [first, second] = steps(2);
    const cases: [object, RegExp][] = [
      [{ plan: plan(21), steps: steps(21) }, /steps must be a list of 1 to 20 steps/],
      [{ plan: plan(1), steps: [] }, /steps must be a list of 1 to 20 steps/],
      [{ plan: plan(1), steps: first }, /steps must be a list of 1 to 20 steps/],
      [{ plan: plan(2), steps: [first, { ...second, id: 's1' }] }, /distinct ids \("s1" is given/],
      [
        { plan: plan(2), steps: [first, { ...second, status: 'running' }] },
        /step 2 is an object with status as one of pending, in_progress, done, skipped, failed/,
      ],
      [{ plan: plan(1), steps: [{ ...first, title: 'x'.repeat(121) }] }, /step 1 is .*title/],
      [{ plan: plan(1), steps: [{ ...first, id: 'S 1' }] }, /step 1 is .*id/],
      [{ plan: plan(1), steps: [{ ...first, owner: 'x' }] }, /unknown field "owner"/],
      [{ steps: steps(1) }, /plan must be what steps add up to/],
      [{ plan: plan(3), steps: steps(2) }, /plan must be what steps add up to/],
      [{ plan: { ...plan(1), current: 'Other' }, steps: steps(1) }, /plan must be what steps/],
    ];
    for (const [fields, message] of cases)
      assert.throws(() => parse(withFields(fields)), { exitCode: 2, message });
    // Counts alone, as v1 wrote them, stay valid and gain nothing.
    const scalar = parse(withFields({ plan: { total: 7, done: 3, current: 'Write tests' } }));
    assert.equal('steps' in scalar, false);
  });

  it('refuses every field the format does not define or allow', () => {
    const cases: [object, RegExp][] = [
      [{ v: 2 }, /v must be one of 1/],
      [{ id: base.id.toUpperCase() }, /id must be/],
      [{ producer: 'Not A Name' }, /producer must be/],
      [{ state: 'paused' }, /state must be/],
      [{ seq: 0 }, /seq must be/],
      [{ at: -1 }, /at must be/],
      [{ heartbeat: 1 }, /"heartbeat" is not a snapshot field/],
      [{ plan: { total: 0, done: 0 } }, /plan must be/],
      [{ plan: { total: 1, done: 0, rows: 1 } }, /unknown field "rows"/],
      [{ cost: { usd: 1 } }, /cost must be an object with basis/],
      [{ cost: { usd: -1, basis: 'metered' } }, /cost must be/],
      [{ review: { ref: 'a#1', checks: 'green' } }, /review must be/],
      [{ proof: { format: 'a.b', digest: 'sha256:abc' } }, /proof must be/],
      [{ ext: { model: {} } }, /ext must be/],
      [{ ext: { 'a.b': 1 } }, /ext must be/],
      [{ parent: base.id }, /parent must be another unit/],
      [{ ask: { text: 'a', choices: { a: 'A', b: 'B' } } }, /ask requires state blocked/],
      [{ state: 'blocked', ask: { text: 'a', choices: { a: 'A' } } }, /2 to 12 choices/],
      [{ state: 'blocked', ask: { text: 'a', choices: { a: 'A', b: 'A' } } }, /distinct labels/],
      [
        { state: 'blocked', ask: { text: 'a', choices: { a: 'A', b: 'B' }, reply: 'constructor' } },
        /one of its choices/,
      ],
    ];
    for (const [fields, message] of cases)
      assert.throws(() => parse(withFields(fields)), { exitCode: 2, message });
    for (const key of ['v', 'id', 'producer', 'title', 'state', 'seq', 'at'] as const) {
      const { [key]: _missing, ...rest } = base;
      assert.throws(() => parse(JSON.stringify(rest)), new RegExp(`${key} is required`));
    }
    assert.equal(parse(withFields({ cost: { usd: 0.42, basis: 'metered' } })).cost?.usd, 0.42);
  });
});
