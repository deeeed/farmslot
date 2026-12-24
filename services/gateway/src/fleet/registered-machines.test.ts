import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { registeredMachineRefusal, registeredSlotRefusal } from './registered-machines.js';

test("a member's slot stays refused when an operator pool that reads first claims its id", (t) => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'registered-machines-'));
  const previous = process.env.FARMSLOT_POOL_DIR;
  process.env.FARMSLOT_POOL_DIR = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_POOL_DIR;
    else process.env.FARMSLOT_POOL_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const write = (machine: string, extra: object) =>
    fs.writeFileSync(
      join(directory, `${machine}.json`),
      JSON.stringify({ machine, host: `${machine}.invalid`, ...extra }),
    );
  write('a-operator', { slots: [{ id: 'sam-mbp-1' }, { id: 'a-1' }] });
  write('sam-mbp', { registration: { state: 'active' }, slots: [{ id: 'sam-mbp-1' }] });
  assert.match(registeredSlotRefusal('sam-mbp-1') ?? '', /^sam-mbp is a member's own machine/u);
  assert.equal(registeredSlotRefusal('a-1'), null);
  assert.ok(registeredMachineRefusal('sam-mbp'));
  assert.equal(registeredMachineRefusal('a-operator'), null);
});
