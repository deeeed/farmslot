import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { listFarmslotLogsTool, readFarmslotFileTool } from '../chat/self-inspection-tools.js';

import { findRegisteredLogEntry, listLogRegistryEntries } from './log-registry.js';

test('runtime log fallback stays inside its canonical log tree', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-runtime-logs-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'farmslot-runtime-outside-'));
  t.after(async () => {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(outside, { recursive: true, force: true }),
    ]);
  });

  const nestedDir = path.join(root, 'prepare-mini-core-1');
  const logPath = path.join(nestedDir, 'preflight.log');
  await mkdir(nestedDir, { recursive: true });
  await writeFile(logPath, 'prepare failed\n');
  const accepted = await findRegisteredLogEntry(logPath, [], root);
  assert.equal(accepted?.path, await realpath(logPath));
  assert.equal(accepted?.category, 'prepare');

  const outsideLog = path.join(outside, 'secret.log');
  await writeFile(outsideLog, 'secret\n');
  const leafLink = path.join(root, 'leaf.log');
  const dirLink = path.join(root, 'linked-dir');
  await symlink(outsideLog, leafLink);
  await symlink(outside, dirLink);
  assert.equal(await findRegisteredLogEntry(leafLink, [], root), null);
  assert.equal(await findRegisteredLogEntry(path.join(dirLink, 'secret.log'), [], root), null);

  const nonLog = path.join(root, 'notes.md');
  await writeFile(nonLog, 'not a log\n');
  assert.equal(await findRegisteredLogEntry(nonLog, [], root), null);
  assert.equal(await findRegisteredLogEntry('prepare-mini-core-1/preflight.log', [], root), null);
  assert.equal(await findRegisteredLogEntry(logPath, [], path.join(root, 'missing')), null);
});

test('log registry scans intelligence-audit ndjson files', async (t) => {
  const prev = process.env.HOME;
  const home = mkdtempSync(path.join(tmpdir(), 'farmslot-log-home-'));
  process.env.HOME = home;
  t.after(async () => {
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
    await rm(home, { recursive: true, force: true });
  });
  const dir = path.join(home, '.farmslot', 'logs', 'intelligence-actions');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, '2026-05-12.ndjson'), '{}\n');
  const entries = await listLogRegistryEntries();
  const entry = entries.find((e) => e.category === 'intelligence-audit');
  assert.ok(entry);
  assert.equal(entry?.displayPath, '<intelligence-audit>/2026-05-12.ndjson');
});
test('log registry honors intelligence audit directory override', async (t) => {
  const prev = process.env.FARMSLOT_INTELLIGENCE_AUDIT_DIR;
  const dir = mkdtempSync(path.join(tmpdir(), 'farmslot-log-audit-override-'));
  process.env.FARMSLOT_INTELLIGENCE_AUDIT_DIR = dir;
  t.after(async () => {
    if (prev === undefined) delete process.env.FARMSLOT_INTELLIGENCE_AUDIT_DIR;
    else process.env.FARMSLOT_INTELLIGENCE_AUDIT_DIR = prev;
    await rm(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, '2026-05-12.ndjson');
  await writeFile(file, '{}\n');
  const entries = await listLogRegistryEntries();
  const entry = entries.find(
    (e) =>
      e.category === 'intelligence-audit' &&
      e.displayPath === '<intelligence-audit>/2026-05-12.ndjson',
  );
  assert.ok(entry);
  assert.equal(entry?.path, await realpath(file));
});

test('the installed gateway log and its archive are listed and read in either home layout', async (t) => {
  const prev = { home: process.env.FARMSLOT_HOME, logs: process.env.FARMSLOT_LOG_DIR };
  t.after(() => {
    for (const [name, value] of [
      ['FARMSLOT_HOME', prev.home],
      ['FARMSLOT_LOG_DIR', prev.logs],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  delete process.env.FARMSLOT_LOG_DIR;
  // A legacy home scans <home>/logs itself; a migrated (layout 2) home scans <home>/state/logs.
  for (const [layout, display] of [
    ['legacy', '<farmslot-logs>'],
    ['2', '<farmslot-home>/logs'],
  ] as const) {
    const home = mkdtempSync(path.join(tmpdir(), `farmslot-log-archive-${layout}-`));
    t.after(() => rm(home, { recursive: true, force: true }));
    process.env.FARMSLOT_HOME = home;
    await mkdir(path.join(home, 'logs'));
    if (layout === '2') {
      await mkdir(path.join(home, 'config'));
      await writeFile(path.join(home, 'config', 'instance.json'), '{"layout":2}');
    }
    await writeFile(path.join(home, 'logs', 'gateway.log'), 'now\n');
    await writeFile(
      path.join(home, 'logs', 'gateway.log.1'),
      'before the rotation token=hunter2-secret\n',
    );
    // Not a log, archived or not.
    await writeFile(path.join(home, 'logs', 'state.json.1'), '{}\n');

    const realHome = await realpath(home);
    const listed = (await listFarmslotLogsTool())
      .filter((e) => e.path.startsWith(realHome))
      .map((e) => e.displayPath)
      .sort();
    assert.deepEqual(listed, [`${display}/gateway.log`, `${display}/gateway.log.1`], layout);
    const read = await readFarmslotFileTool({ path: `${display}/gateway.log.1` });
    assert.equal(read.redacted, true);
    assert.match(read.content, /before the rotation/);
    assert.doesNotMatch(read.content, /hunter2-secret/);
  }
});
