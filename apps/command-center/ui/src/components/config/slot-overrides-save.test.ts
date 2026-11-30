import assert from 'node:assert/strict';
import test from 'node:test';

import { canonicalSlotOverrideMap, planSlotOverridesSave } from './slot-overrides-save.js';

test('editing only fixture_overrides omits vars so a concurrent vars edit in another tab is preserved', () => {
  const initialOverrides = { '.agent/wallet.json': 'w1.json' };
  const initialVars = { wallet_label: 'trader-1' };
  const plan = planSlotOverridesSave({
    overridesText: JSON.stringify({ '.agent/wallet.json': 'w2.json' }),
    varsText: JSON.stringify(initialVars),
    initialOverridesCanonical: canonicalSlotOverrideMap(initialOverrides),
    initialVarsCanonical: canonicalSlotOverrideMap(initialVars),
    liveOverrides: initialOverrides,
    // Another tab updated vars while this tab only edited fixture_overrides.
    liveVars: { wallet_label: 'trader-99' },
    acknowledgedConflictKey: '',
  });
  assert.deepEqual(plan, {
    kind: 'update',
    update: {
      fixtureOverrides: { '.agent/wallet.json': 'w2.json' },
      expectedFixtureOverrides: initialOverrides,
    },
  });
});

test('editing a map that changed concurrently reports a conflict once and allows explicit overwrite', () => {
  const initialVars = { wallet_label: 'trader-1' };
  const liveVars = { wallet_label: 'trader-other-tab' };
  const first = planSlotOverridesSave({
    overridesText: '{}',
    varsText: JSON.stringify({ wallet_label: 'trader-mine' }),
    initialOverridesCanonical: canonicalSlotOverrideMap({}),
    initialVarsCanonical: canonicalSlotOverrideMap(initialVars),
    liveOverrides: {},
    liveVars,
    acknowledgedConflictKey: '',
  });
  assert.equal(first.kind, 'conflict');
  assert.match(first.message, /vars changed in another session/);

  const second = planSlotOverridesSave({
    overridesText: '{}',
    varsText: JSON.stringify({ wallet_label: 'trader-mine' }),
    initialOverridesCanonical: canonicalSlotOverrideMap({}),
    initialVarsCanonical: canonicalSlotOverrideMap(initialVars),
    liveOverrides: {},
    liveVars,
    acknowledgedConflictKey: first.conflictKey,
  });
  assert.deepEqual(second, {
    kind: 'update',
    update: { vars: { wallet_label: 'trader-mine' }, expectedVars: liveVars },
  });
});

test('saving with no changes returns noop without sending an RPC patch', () => {
  const plan = planSlotOverridesSave({
    overridesText: JSON.stringify({ b: '2', a: '1' }),
    varsText: '{}',
    initialOverridesCanonical: canonicalSlotOverrideMap({ a: '1', b: '2' }),
    initialVarsCanonical: canonicalSlotOverrideMap({}),
    liveOverrides: { a: '1', b: '2' },
    liveVars: {},
    acknowledgedConflictKey: '',
  });
  assert.deepEqual(plan, { kind: 'noop' });
});
