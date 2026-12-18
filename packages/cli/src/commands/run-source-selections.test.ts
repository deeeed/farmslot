import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { SOURCE_PATCH_MAX_BYTES, sourcePatchSha256 } from '@farmslot/protocol';

import {
  buildSourceSelections,
  runSourceParams,
  sourcePatchLabel,
} from './run-source-selections.js';

const SHA = 'a'.repeat(40);
const PATCH = '--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-old\n+new\n';

const dir = mkdtempSync(path.join(tmpdir(), 'farmslot-source-patch-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function patchFile(name: string, content: string | Buffer): string {
  const file = path.join(dir, name);
  writeFileSync(file, content);
  return file;
}

test('source pins map main, branches and full commits', async () => {
  assert.deepEqual(
    await buildSourceSelections({
      sourcePin: ['skills=main', 'core=feat/x', `mobile=${SHA}`, 'ext=abc1234'],
    }),
    [
      { sourceId: 'skills', selection: 'main' },
      { sourceId: 'core', selection: 'branch', ref: 'feat/x' },
      { sourceId: 'mobile', selection: 'commit', ref: SHA },
      { sourceId: 'ext', selection: 'branch', ref: 'abc1234' },
    ],
  );
});

test('no source flags add no run.create params', async () => {
  assert.deepEqual(await runSourceParams({}), {});
});

test('source patch reads the file, digests it and sends no local path', async () => {
  const file = patchFile('fix login.patch', PATCH);
  const { sourceSelections } = await runSourceParams({ sourcePatch: [`skills=${SHA}:${file}`] });
  assert.deepEqual(sourceSelections, [
    {
      sourceId: 'skills',
      selection: 'local-patch',
      baseCommit: SHA,
      patchSha256: await sourcePatchSha256(PATCH),
      patchContent: PATCH,
      label: 'fix login',
    },
  ]);
  assert.ok(!JSON.stringify(sourceSelections).includes(dir));
});

test('patch labels drop extensions and unsafe characters', () => {
  assert.equal(sourcePatchLabel('/tmp/a/my$fix.diff'), 'my-fix');
  assert.equal(sourcePatchLabel('/tmp/.patch'), undefined);
});

test('rejects malformed flags before reading anything', async () => {
  await assert.rejects(buildSourceSelections({ sourcePin: ['skills'] }), /--source-pin expects/);
  await assert.rejects(buildSourceSelections({ sourcePin: ['=main'] }), /--source-pin expects/);
  await assert.rejects(
    buildSourceSelections({ sourcePatch: ['skills=x.patch'] }),
    /--source-patch expects/,
  );
  await assert.rejects(
    buildSourceSelections({ sourcePatch: [`skills:${SHA}=x.patch`] }),
    /--source-patch/,
  );
});

test('rejects a short base commit and a bad branch', async () => {
  const file = patchFile('ok.patch', PATCH);
  await assert.rejects(
    buildSourceSelections({ sourcePatch: [`skills=abc1234:${file}`] }),
    /full 40- or 64-hex SHA/,
  );
  await assert.rejects(buildSourceSelections({ sourcePin: ['skills=bad..ref'] }), /pushed branch/);
});

test('rejects oversize, NUL, non-UTF-8 and binary patches', async () => {
  const big = patchFile('big.patch', PATCH + `+${'x'.repeat(SOURCE_PATCH_MAX_BYTES)}\n`);
  await assert.rejects(buildSourceSelections({ sourcePatch: [`s=${SHA}:${big}`] }), /512 KiB/);
  const nul = patchFile('nul.patch', `${PATCH}+a\0b\n`);
  await assert.rejects(buildSourceSelections({ sourcePatch: [`s=${SHA}:${nul}`] }), /NUL/);
  const latin1 = patchFile('latin1.patch', Buffer.from([0x2b, 0xe9, 0x0a]));
  await assert.rejects(
    buildSourceSelections({ sourcePatch: [`s=${SHA}:${latin1}`] }),
    /not UTF-8 text/,
  );
  const binary = patchFile('bin.patch', `${PATCH}GIT binary patch\n`);
  await assert.rejects(buildSourceSelections({ sourcePatch: [`s=${SHA}:${binary}`] }), /binary/);
});

test('rejects selecting one source twice', async () => {
  const file = patchFile('dup.patch', PATCH);
  await assert.rejects(
    buildSourceSelections({ sourcePin: ['skills=main'], sourcePatch: [`skills=${SHA}:${file}`] }),
    /Select each declared source once/,
  );
});
