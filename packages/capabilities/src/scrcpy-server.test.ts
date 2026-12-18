import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { scrcpyServerJarPath, verifyScrcpyServerJar } from './scrcpy-server.js';

test('vendored scrcpy-server JAR, LICENSE and NOTICE ship beside it and the JAR matches the pin', async () => {
  const jar = scrcpyServerJarPath();
  assert.ok(existsSync(jar), `missing ${jar}`);
  assert.ok(existsSync(path.join(path.dirname(jar), 'scrcpy-server-LICENSE')));
  assert.ok(existsSync(path.join(path.dirname(jar), 'scrcpy-server-NOTICE')));
  await verifyScrcpyServerJar(jar);
});

test('verifyScrcpyServerJar rejects a file whose SHA-256 differs from the pin', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scrcpy-jar-'));
  try {
    const tampered = path.join(dir, 'scrcpy-server.jar');
    await writeFile(tampered, 'not the pinned server');
    await assert.rejects(verifyScrcpyServerJar(tampered), /SHA-256 [0-9a-f]{64}; expected/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
