import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { digestBuild, withSealedBuild } from './device-build.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function bundle(t: test.TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'device-build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'Demo.app');
  await mkdir(path.join(app, 'sub'), { recursive: true });
  await writeFile(path.join(app, 'b'), 'two');
  await writeFile(path.join(app, 'sub', 'a'), 'one');
  return { app, state: path.join(root, 'state') };
}

test('a bundle hashes as its sorted manifest and installs from a private copy', async (t) => {
  const { app, state } = await bundle(t);
  const digest = sha(`b\0${sha('two')}\nsub/a\0${sha('one')}`);
  assert.equal(await digestBuild(app), digest);
  const sealed = await withSealedBuild(
    'ios',
    { path: app, sha256: digest },
    async (copy) => {
      assert.notEqual(copy, app);
      assert.equal((await stat(path.dirname(copy))).mode & 0o777, 0o700);
      await writeFile(path.join(app, 'b'), 'changed after the check');
      assert.equal(await digestBuild(copy), digest);
      return copy;
    },
    state,
  );
  assert.equal(path.basename(sealed), 'Demo.app');
  assert.deepEqual(await readdir(path.join(state, 'device-builds')), []);
});

test('a changed build or a link out of the bundle is refused and never installed', async (t) => {
  const { app, state } = await bundle(t);
  const install = () => assert.fail('must not install');
  await assert.rejects(withSealedBuild('ios', { path: app, sha256: sha('x') }, install, state), {
    code: 'SEALED_ARTIFACT_REQUIRED',
  });
  await symlink('sub/a', path.join(app, 'inside'));
  await digestBuild(app);
  await symlink('../../etc/passwd', path.join(app, 'escape'));
  await assert.rejects(digestBuild(app), /escape leaves the app bundle/);
  assert.deepEqual(await readdir(path.join(state, 'device-builds')), []);
});
