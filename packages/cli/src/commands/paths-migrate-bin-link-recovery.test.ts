import assert from 'node:assert/strict';
import fs, { mkdir, readFile, symlink } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test, { mock } from 'node:test';

import './paths-migrate.test-home.js';

import { migratePaths } from './paths-migrate.js';
import { fixture, put } from './paths-migrate.test-support.js';

for (const resume of ['apply', 'rollback'] as const)
  for (const replaced of [false, true])
    test(`bin link rewrite recovers an interrupted rename: ${resume}, replaced=${replaced}`, async (t) => {
      const f = await fixture(t);
      const cli = path.join(f.root, '.local/share/farmslot-cli/revision/cli.mjs');
      const link = path.join(f.root, '.npm-global/bin/farmslot');
      await put(cli, 'synthetic CLI entrypoint');
      await mkdir(path.dirname(link), { recursive: true });
      await symlink(cli, link);
      const original = fs.rename;
      const patched = mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
        if (args[1] === link) {
          if (replaced) await original(...args);
          throw new Error('interrupted link replacement');
        }
        return original(...args);
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(migratePaths(f.options, 'apply'), /interrupted link replacement/);
      } finally {
        patched.mock.restore();
        syncBuiltinESMExports();
      }
      await migratePaths(f.options, resume);
      assert.equal(await readFile(link, 'utf8'), 'synthetic CLI entrypoint');
      assert.equal(
        await fs.readlink(link),
        resume === 'apply' ? path.join(f.home, 'code/cli/revision/cli.mjs') : cli,
      );
      if (resume === 'apply') await migratePaths(f.options, 'rollback');
      assert.equal(await fs.readlink(link), cli);
    });
