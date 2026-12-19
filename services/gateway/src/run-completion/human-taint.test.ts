import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { HumanIntervention } from '@farmslot/protocol';

import { assertNotHumanTainted } from './human-taint.js';

const at = (hour: number) => `2026-12-19T${String(hour).padStart(2, '0')}:00:00.000Z`;
const PRIVATE: HumanIntervention = {
  id: 'human-1',
  slotId: 'slot-a',
  physicalId: 'device:m:ios-simulator:SIM-1',
  handoffEpoch: 0,
  principalId: 'p',
  principalGeneration: '1',
  reason: 'look',
  startedAt: at(10),
  endedAt: at(11),
};
const SHARED: HumanIntervention = { ...PRIVATE, windowId: 'window-1', handoffEpoch: 3 };

/** Real recipe attempts on disk: the same `summary.json` publication reads. */
async function attempts(t: TestContext, times: Record<string, [number, number] | null>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'human-taint-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [root, range] of Object.entries(times)) {
    await mkdir(path.join(directory, root), { recursive: true });
    const summary = range ? { startedAt: at(range[0]), endedAt: at(range[1]) } : {};
    await writeFile(path.join(directory, root, 'summary.json'), JSON.stringify(summary));
  }
  return (
    humanInterventions: HumanIntervention[],
    selectedRoot: string | null = 'run',
    additionalArtifactRoots: string[] = [],
  ) =>
    assertNotHumanTainted(
      { id: 'run-12345678', humanInterventions },
      {
        manifest: {
          version: 1,
          standalone: [{ file: 'artifacts/run/a.png', label: 'a' }],
        },
        selectedRoot,
        additionalArtifactRoots,
      },
      directory,
      { readText: (file) => readFile(file, 'utf8').catch(() => null) },
    );
}

test('a run nobody touched publishes whatever it recorded', async (t) => {
  await (
    await attempts(t, {})
  )([], null);
});

test('only a full replay after the person let go is a machine-only proof', async (t) => {
  const before = await attempts(t, { run: [8, 9] });
  await assert.rejects(before([PRIVATE]), /humanTainted: .*Replay the full recipe/);
  const during = await attempts(t, { run: [10, 12] });
  await assert.rejects(during([PRIVATE]), /humanTainted/);
  const untimed = await attempts(t, { run: null });
  await assert.rejects(untimed([PRIVATE]), /humanTainted/);
  const missing = await attempts(t, {});
  await assert.rejects(missing([PRIVATE]), /humanTainted/);
  const after = await attempts(t, { run: [12, 13] });
  await after([PRIVATE]);
  await assert.rejects(after([{ ...PRIVATE, endedAt: undefined }]), /still holds it/);
  await assert.rejects(after([PRIVATE], null), /humanTainted: the declared evidence/);
});

test('on a shared device the replay also needs a later clean admission', async (t) => {
  const after = await attempts(t, { run: [13, 14] });
  await assert.rejects(after([SHARED]), /isolated afresh/);
  await after([{ ...SHARED, reisolatedAt: at(12) }]);
  await assert.rejects(after([{ ...SHARED, reisolatedAt: at(15) }]), /humanTainted/);
});

test('an added capture may also predate the person, but not overlap them', async (t) => {
  const check = await attempts(t, { run: [12, 13], old: [8, 9], mixed: [9, 12] });
  await check([PRIVATE], 'run', ['old']);
  await assert.rejects(check([PRIVATE], 'run', ['mixed']), /humanTainted: recipe attempt mixed/);
});
