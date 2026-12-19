import assert from 'node:assert/strict';
import test from 'node:test';

import {
  addCustomQuickAsk,
  applyOperatorListChange,
  defaultQuickAskConfig,
  OPERATOR_PINS,
  OPERATOR_PINS_MAX,
  OPERATOR_QUICK_ASKS,
  type OperatorListChange,
  operatorListChange,
  OperatorListClient,
  type OperatorListCopy,
  type OperatorListRecord,
  type OperatorPin,
  operatorPinKey,
  type OperatorQuickAsk,
  quickAskConfigFromEntries,
  quickAskEntries,
  rendersConnection,
  toggleBuiltInQuickAskHidden,
  updateQuickAskPreset,
} from '../src/index.js';

const createdAt = '2026-12-19T08:00:00.000Z';
const slot = (slotId: string, label?: string): OperatorPin => ({
  kind: 'slot',
  slotId,
  createdAt,
  ...(label ? { label } : {}),
});
const copilot = (pinned: boolean): OperatorPin => ({ kind: 'copilot', pinned, createdAt });
const keys = (pins: readonly OperatorPin[]) => pins.map(operatorPinKey);
const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((id) => slot(id));
assert.ok(a && b && c && d);

test('a change turns one list into the other and merges with edits made elsewhere', () => {
  const cases: [OperatorPin[], OperatorPin[]][] = [
    [[], [a, b]],
    [
      [a, b, c],
      [c, a],
    ],
    [
      [a, b],
      [b, a, c],
    ],
    [[a], [slot('a', 'Renamed')]],
    [
      [a, b],
      [c, a, b],
    ],
  ];
  for (const [from, to] of cases) {
    const change = operatorListChange(OPERATOR_PINS, from, to);
    assert.ok(change);
    assert.deepEqual(applyOperatorListChange(OPERATOR_PINS, from, change), to);
    // Sending a change twice is harmless, so a lost reply can be retried.
    assert.deepEqual(applyOperatorListChange(OPERATOR_PINS, to, change), to);
  }
  assert.equal(operatorListChange(OPERATOR_PINS, [a, b], [a, b]), undefined);

  const swap = operatorListChange(OPERATOR_PINS, [a, b], [b, a]);
  assert.ok(swap);
  assert.deepEqual(keys(applyOperatorListChange(OPERATOR_PINS, [a, c, b, d], swap)), [
    'slot:b',
    'slot:c',
    'slot:a',
    'slot:d',
  ]);
});

test('Quick Ask settings survive the round trip through entries', () => {
  let config = toggleBuiltInQuickAskHidden(defaultQuickAskConfig(), 'terminal-error', true);
  config = updateQuickAskPreset(config, 'terminal-status', {
    label: 'Status',
    prompt: 'One line.',
  });
  config = addCustomQuickAsk(config, { label: 'Ship', prompt: 'Ship it.', contexts: ['run'] });
  const entries = quickAskEntries(config);
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ['hidden', 'edited', 'custom'],
  );
  assert.deepEqual(quickAskConfigFromEntries(entries), config);
  for (const entry of entries) assert.deepEqual(OPERATOR_QUICK_ASKS.parse(entry), entry);
  // Clients keep each kind apart, so the saved order must not differ from theirs.
  assert.deepEqual(OPERATOR_QUICK_ASKS.arrange([...entries].reverse()), entries);
});

test('a device hands over only what the gateway lacks and loses no prompt', () => {
  const own = [copilot(true), a, b];
  assert.deepEqual(OPERATOR_PINS.handOver(own, []), own);
  // Co-Pilot is pinned first by default; handing that over later would move it to the end.
  assert.deepEqual(OPERATOR_PINS.handOver(own, [slot('a', 'Saved')]), [b]);
  assert.deepEqual(OPERATOR_PINS.handOver([copilot(false)], [a]), [copilot(false)]);

  const ask = (id: string, prompt: string): OperatorQuickAsk => ({
    kind: 'custom',
    id,
    label: 'Ship',
    prompt,
    contexts: ['run'],
  });
  const saved = [ask('custom-ship', 'Saved prompt')];
  const mine = [ask('custom-ship', 'My prompt')];
  const handed = OPERATOR_QUICK_ASKS.handOver(mine, saved);
  assert.deepEqual(handed, [ask('custom-ship-2', 'My prompt')]);
  assert.deepEqual(OPERATOR_QUICK_ASKS.handOver(mine, [...saved, ...handed]), [], 'only once');
  assert.deepEqual(OPERATOR_QUICK_ASKS.handOver(saved, saved), []);

  // The id is cut inside this label, right after a word.
  const label = `${'a'.repeat(48)} second half`;
  const { id } = addCustomQuickAsk(defaultQuickAskConfig(), {
    label,
    prompt: 'One',
    contexts: ['run'],
  }).customPresets[0]!;
  const long = (prompt: string) => ({ ...ask(id, prompt), label });
  const [renamed] = OPERATOR_QUICK_ASKS.handOver([long('Two')], [long('One')]);
  assert.ok(renamed);
  assert.notEqual(OPERATOR_QUICK_ASKS.parse(renamed)?.id, id, 'the gateway keeps both');
});

/** The gateway's side of the contract: one list, changes in order, every device told. */
class Gateway {
  entries: OperatorPin[] = [];
  principal = { id: 'ada', generation: 0 };
  calls: string[] = [];
  failure = '';
  readonly devices = new Set<Device>();

  record(): OperatorListRecord<OperatorPin> {
    const { id, generation } = this.principal;
    return { principalId: id, principalGeneration: generation, entries: [...this.entries] };
  }

  async get() {
    this.calls.push('get');
    if (this.failure) throw new Error(this.failure);
    return this.record();
  }

  async set(change: OperatorListChange<OperatorPin>) {
    this.calls.push('set');
    if (this.failure) throw new Error(this.failure);
    this.entries = applyOperatorListChange(OPERATOR_PINS, this.entries, change);
    for (const device of this.devices) if (device.online) device.client.receive(this.record());
    return this.record();
  }
}

class Device {
  online = true;
  connectionId = 1;
  errors: string[] = [];
  copy: OperatorListCopy<OperatorPin>;
  readonly client: OperatorListClient<OperatorPin>;

  constructor(
    private readonly gateway: Gateway,
    own: OperatorPin[] = [],
  ) {
    this.copy = { entries: own };
    gateway.devices.add(this);
    this.client = new OperatorListClient(OPERATOR_PINS, {
      connection: () =>
        this.online
          ? {
              key: `${this.connectionId}:${gateway.principal.id}`,
              principal: gateway.principal,
              get: () => gateway.get(),
              set: (change) => gateway.set(change),
            }
          : undefined,
      copy: () => this.copy,
      store: (copy) => {
        this.copy = copy;
      },
      report: (error) => this.errors.push(error),
    });
  }

  edit(entries: OperatorPin[]) {
    this.copy = { ...this.copy, entries };
    return this.client.push();
  }

  reconnect() {
    this.online = true;
    this.connectionId += 1;
    return this.client.sync();
  }
}

test('devices hand over their own pins once and then follow each other', async () => {
  const gateway = new Gateway();
  const desktop = new Device(gateway, [a, b]);
  const phone = new Device(gateway, [c]);
  await desktop.client.sync();
  await phone.client.sync();
  assert.deepEqual(gateway.entries, [a, b, c]);
  assert.deepEqual(desktop.copy.entries, [a, b, c]);
  assert.deepEqual(phone.copy.entries, [a, b, c]);

  gateway.calls = [];
  await desktop.client.sync();
  assert.deepEqual(gateway.calls, [], 'one read per connection');
  await desktop.edit([b, c]);
  assert.deepEqual(phone.copy.entries, [b, c]);
  await phone.reconnect();
  assert.deepEqual(gateway.entries, [b, c], 'a removed pin does not come back');
});

test('edits made offline merge with edits made elsewhere meanwhile', async () => {
  const gateway = new Gateway();
  const desktop = new Device(gateway, [a, b]);
  const phone = new Device(gateway);
  await desktop.client.sync();
  await phone.client.sync();

  phone.online = false;
  await phone.edit([d, b]);
  await desktop.edit([a, b, c]);
  assert.deepEqual(phone.copy.entries, [d, b], 'offline keeps its own copy');
  await phone.reconnect();
  assert.deepEqual(new Set(keys(gateway.entries)), new Set(['slot:b', 'slot:c', 'slot:d']));
  assert.deepEqual(phone.copy.entries, gateway.entries);
  assert.deepEqual(desktop.copy.entries, gateway.entries);
});

test('an offline edit that no longer fits is kept and reported until there is room', async () => {
  const gateway = new Gateway();
  const many = Array.from({ length: OPERATOR_PINS_MAX - 1 }, (_, i) => ({
    ...a,
    slotId: `s-${i}`,
  }));
  const desktop = new Device(gateway, many);
  const phone = new Device(gateway);
  await desktop.client.sync();
  await phone.client.sync();
  phone.online = false;
  await phone.edit([...many, d]);
  await desktop.edit([...many, c]);
  await phone.reconnect();
  assert.equal(phone.errors.length, 1);
  assert.deepEqual(phone.copy.entries.at(-1), d, 'the edit is still there');
  await desktop.edit([...many.slice(1), c]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(phone.errors.at(-1), '', 'room elsewhere is enough to catch up');
  assert.ok(keys(gateway.entries).includes('slot:d'));
  assert.deepEqual(phone.copy.entries, gateway.entries);
});

test('an edit made while another is being saved is not lost', async () => {
  const gateway = new Gateway();
  const desktop = new Device(gateway, [a]);
  await desktop.client.sync();
  const first = desktop.edit([a, b]);
  const second = desktop.edit([a, b, c]);
  await Promise.all([first, second]);
  assert.deepEqual(gateway.entries, [a, b, c]);
  assert.deepEqual(desktop.copy, { entries: [a, b, c], base: [a, b, c] });
});

test('a failure keeps the copy, is reported once and the next edit retries', async () => {
  const gateway = new Gateway();
  const desktop = new Device(gateway, [a]);
  gateway.failure = 'disk full';
  await desktop.client.sync();
  await desktop.edit([a, b]);
  assert.deepEqual(desktop.errors, ['disk full']);
  assert.deepEqual(desktop.copy, { entries: [a, b] });
  gateway.failure = '';
  await desktop.edit([a, b, c]);
  assert.deepEqual(gateway.entries, [a, b, c]);
  assert.deepEqual(desktop.errors, ['disk full', '']);
});

test('records of another identity, and replies that outlive it, are ignored', async () => {
  const gateway = new Gateway();
  const desktop = new Device(gateway);
  await desktop.client.sync();
  const other = { ...gateway.record(), entries: [a] };
  desktop.client.receive({ ...other, principalId: 'bob' });
  desktop.client.receive({ ...other, principalGeneration: 1 });
  assert.deepEqual(desktop.copy.entries, []);

  gateway.entries = [a];
  desktop.connectionId += 1;
  const reading = desktop.client.sync();
  desktop.online = false;
  await reading;
  assert.deepEqual(desktop.copy.entries, []);
  assert.deepEqual(desktop.errors, []);
});

test('a scope that lags behind the connection is not synced', () => {
  const ada = { id: 'ada', generation: 2 };
  const scope = { gatewayUrl: 'ws://one/', principalId: 'ada', principalGeneration: 2 };
  assert.equal(rendersConnection(scope, 'ws://one/', ada), true);
  assert.equal(rendersConnection(undefined, 'ws://one/', ada), false);
  assert.equal(rendersConnection(scope, 'ws://two/', ada), false);
  assert.equal(rendersConnection({ ...scope, principalGeneration: 1 }, 'ws://one/', ada), false);
  assert.equal(rendersConnection({ ...scope, principalId: 'bob' }, 'ws://one/', ada), false);
  assert.equal(rendersConnection({ gatewayUrl: 'ws://one/' }, 'ws://one/', ada), true);
});
