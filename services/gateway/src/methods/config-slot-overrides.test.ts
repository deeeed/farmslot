// config.slot.update replaces a slot's fixture_overrides and vars and keeps every other pool
// field; config.pools reads them back; both pool writers refuse what the slot loader refuses.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const root = await mkdtemp(path.join(os.tmpdir(), 'config-slot-overrides-'));
for (const directory of ['pool', 'projects/proof', 'scripts', 'services/gateway', 'runs', 'home'])
  await mkdir(path.join(root, directory), { recursive: true });
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_ROOT: root,
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
});
after(() => rm(root, { recursive: true, force: true }));
await writeFile(path.join(root, 'CLAUDE.md'), '# Isolated slot-override config fixture\n');
await writeFile(path.join(root, 'scripts/dev.sh'), 'exit 1\n');
await writeFile(path.join(root, 'services/gateway/package.json'), '{}');
await writeFile(
  path.join(root, 'projects/proof/project.json'),
  JSON.stringify({ name: 'proof', default_branch: 'main' }),
);

const poolFile = path.join(root, 'pool/node.json');
const slot = {
  id: 'mme-2',
  repo: '/repos/mme-2',
  session: 'mme-2',
  mode: 'dispatch',
  enabled: true,
  branch: 'main',
  resources: { browser: { cdp_port: 9400 } },
};

const { configPoolUpdate, configPools, configSlotUpdate } = await import('./config.js');
const { loadFleetStatus } = await import('../fleet/state.js');

beforeEach(async () => {
  await writeFile(
    poolFile,
    JSON.stringify(
      { machine: 'node', host: 'node.invalid', platform: 'cli', project: 'proof', slots: [slot] },
      null,
      2,
    ),
  );
  await writeFile(
    path.join(root, 'status.json'),
    JSON.stringify({
      checked_at: new Date().toISOString(),
      slots: [
        { slot: 'mme-2', machine: 'node', project: 'proof', lifecycle: 'held', enabled: true },
      ],
    }),
  );
  await loadFleetStatus(true);
});

const rawSlot = async () => JSON.parse(await readFile(poolFile, 'utf8')).slots[0];
const overrides = {
  '{{runtime_dir}}/wallet-fixture.json': '~/.farmslot-dev/slot-fixtures/hl-trader-2.json',
};

const statusRow = async () =>
  JSON.parse(await readFile(path.join(root, 'status.json'), 'utf8')).slots.find(
    (candidate: { slot: string }) => candidate.slot === 'mme-2',
  );

test('saving overrides and vars keeps the other slot fields and reads back through config.pools', async () => {
  const rowBefore = await statusRow();
  await configSlotUpdate({
    slotId: 'mme-2',
    update: { fixtureOverrides: overrides, vars: { wallet_label: 'hl-trader-2' } },
  });
  assert.deepEqual(await rawSlot(), {
    ...slot,
    fixture_overrides: overrides,
    vars: { wallet_label: 'hl-trader-2' },
  });
  const pool = (await configPools()).pools.find((candidate) => candidate.machine === 'node');
  assert.deepEqual(pool?.slots[0].fixtureOverrides, overrides);
  assert.deepEqual(pool?.slots[0].vars, { wallet_label: 'hl-trader-2' });
  // An overrides-only edit leaves the slot's status row as it was.
  assert.deepEqual(await statusRow(), rowBefore);
});

test('an empty map removes the field and an omitted one keeps it', async () => {
  await configSlotUpdate({
    slotId: 'mme-2',
    update: { fixtureOverrides: overrides, vars: { wallet_label: 'hl-trader-2' } },
  });
  await configSlotUpdate({ slotId: 'mme-2', update: { vars: {} } });
  assert.deepEqual(await rawSlot(), { ...slot, fixture_overrides: overrides });
});

test('config.slot.update refuses traversal and reserved vars without touching the pool', async () => {
  const before = await readFile(poolFile, 'utf8');
  await assert.rejects(
    configSlotUpdate({
      slotId: 'mme-2',
      update: { fixtureOverrides: { '.agent/w.json': '../../w.json' }, vars: { SLOT_ID: 'x' } },
    }),
    (error: Error & { code?: string }) =>
      error.code === 'INVALID_SLOT_OVERRIDES' &&
      error.message.includes("'..' segments") &&
      error.message.includes('vars.SLOT_ID is reserved'),
  );
  assert.equal(await readFile(poolFile, 'utf8'), before);
});

test('config.slot.update refuses a var named after one of the slot resource fields', async () => {
  const before = await readFile(poolFile, 'utf8');
  const withCustomResource = JSON.parse(before);
  withCustomResource.slots[0].resources.wallet = { wallet_label: 'from-resource' };
  await writeFile(poolFile, JSON.stringify(withCustomResource, null, 2));
  await assert.rejects(
    configSlotUpdate({ slotId: 'mme-2', update: { vars: { wallet_label: 'hl-trader-2' } } }),
    (error: Error & { code?: string }) =>
      error.code === 'INVALID_SLOT_OVERRIDES' &&
      error.message.includes("collides with the slot resource field 'wallet_label'"),
  );
  assert.equal('vars' in (await rawSlot()), false);
});

test('config.pool.update refuses a slot with control characters in vars', async () => {
  const edited = JSON.parse(await readFile(poolFile, 'utf8'));
  edited.slots[0].vars = { wallet_label: 'a\nb' };
  await assert.rejects(configPoolUpdate({ machine: 'node', content: JSON.stringify(edited) }), {
    code: 'INVALID_SLOT_OVERRIDES',
  });
  assert.equal('vars' in (await rawSlot()), false);
});

test('config.slot.update refuses non-map values instead of reading them as an empty map', async () => {
  await configSlotUpdate({ slotId: 'mme-2', update: { fixtureOverrides: overrides } });
  const before = await readFile(poolFile, 'utf8');
  // JSON from the wire: the RPC types promise a map, the gateway must not trust that.
  const malformed: unknown[] = [[], 0, null, 'x'];
  for (const value of malformed) {
    for (const field of ['fixtureOverrides', 'vars'] as const) {
      const update: Record<string, unknown> = { [field]: value };
      await assert.rejects(
        configSlotUpdate(JSON.parse(JSON.stringify({ slotId: 'mme-2', update }))),
        { code: 'INVALID_SLOT_OVERRIDES' },
        `${field}=${JSON.stringify(value)}`,
      );
    }
  }
  assert.equal(await readFile(poolFile, 'utf8'), before);
});

test('concurrent edits to two slots of one pool both land', async () => {
  const pool = JSON.parse(await readFile(poolFile, 'utf8'));
  pool.slots.push({ ...slot, id: 'mme-3', session: 'mme-3', repo: '/repos/mme-3' });
  await writeFile(poolFile, JSON.stringify(pool, null, 2));
  await Promise.all([
    configSlotUpdate({ slotId: 'mme-2', update: { vars: { wallet_label: 'hl-trader-2' } } }),
    configSlotUpdate({ slotId: 'mme-3', update: { vars: { wallet_label: 'hl-trader-3' } } }),
  ]);
  const slots = JSON.parse(await readFile(poolFile, 'utf8')).slots;
  assert.deepEqual(
    slots.map((candidate: { id: string; vars?: unknown }) => [candidate.id, candidate.vars]),
    [
      ['mme-2', { wallet_label: 'hl-trader-2' }],
      ['mme-3', { wallet_label: 'hl-trader-3' }],
    ],
  );
});

test('config.slot.update rejects a stale expectedVars guard inside the save queue', async () => {
  await configSlotUpdate({
    slotId: 'mme-2',
    update: { vars: { wallet_label: 'hl-trader-a' } },
  });
  await assert.rejects(
    configSlotUpdate({
      slotId: 'mme-2',
      update: {
        vars: { wallet_label: 'hl-trader-b' },
        expectedVars: { wallet_label: 'stale-value' },
      },
    }),
    { code: 'SLOT_CONFIG_CONFLICT' },
  );
  // First write stays intact on disk.
  const current = JSON.parse(await readFile(poolFile, 'utf8')).slots.find(
    (s: { id: string }) => s.id === 'mme-2',
  );
  assert.deepEqual(current.vars, { wallet_label: 'hl-trader-a' });
});
