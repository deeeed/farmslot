import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { readExternalFileSettings, writeExternalFileSettings } from './external-file-settings.js';

test('external folder settings default empty, validate and persist in the selected farm', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'external-file-settings-'));
  const savedHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = home;
  t.after(async () => {
    if (savedHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = savedHome;
    await rm(home, { recursive: true, force: true });
  });

  assert.deepEqual(await readExternalFileSettings(), { externalFileAllowlistRoots: [] });
  const expected = { externalFileAllowlistRoots: ['/var/log/app', '~/notes'] };
  assert.deepEqual(
    await writeExternalFileSettings({
      externalFileAllowlistRoots: [' /var/log/./app/ ', '~/notes/', '~/notes'],
    }),
    expected,
  );
  const file = path.join(currentFarmPaths('gateway').config, 'external-files.json');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), expected);
  for (const invalid of [null, ['relative'], ['~other/notes'], ['~/../other'], ['/ok', 23]]) {
    await assert.rejects(writeExternalFileSettings({ externalFileAllowlistRoots: invalid }), {
      code: 'INVALID_PARAMS',
    });
  }
  assert.deepEqual(await readExternalFileSettings(), expected);
  await writeExternalFileSettings({ externalFileAllowlistRoots: [] });
  assert.deepEqual(await readExternalFileSettings(), { externalFileAllowlistRoots: [] });
});
