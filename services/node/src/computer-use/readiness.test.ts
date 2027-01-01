import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readReceipt } from './readiness.js';

test('a damaged locked-screen receipt counts as none, and a valid one is read', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'receipt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'locked-screen.json');
  assert.equal(await readReceipt(file), undefined);
  const receipt = { sha256: 'a', osBuild: '26B131', at: '2027-01-01T00:00:00.000Z' };
  const valid = JSON.stringify(receipt);
  for (const damaged of ['', valid.slice(0, -5), 'null', '{"sha256":"a"}']) {
    await writeFile(file, damaged);
    assert.equal(await readReceipt(file), undefined, JSON.stringify(damaged));
  }
  await writeFile(file, valid);
  assert.deepEqual(await readReceipt(file), receipt);
});
