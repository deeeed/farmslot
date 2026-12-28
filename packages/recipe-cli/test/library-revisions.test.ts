import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { libraryIdentity } from '../src/harness/conformance.js';
import { libraryRevisions } from '../src/harness/library-provenance.js';

test('a library revision names its own source: commit, package, bundling provider or none', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'library-revisions-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  // A checkout with a tracked library, and packages installed under its ignored node_modules.
  write('app/.gitignore', 'node_modules\n');
  write('app/package.json', '{"name":"app","version":"9.9.9"}');
  write('app/recipes/tracked/flow.md', 'flow');
  write('app/node_modules/provider/package.json', '{"name":"@demo/provider","version":"1.2.3"}');
  write('app/node_modules/provider/library/flow.md', 'bundled');
  write('app/node_modules/own/package.json', '{"name":"own","version":"4.5.6"}');
  write('app/node_modules/plain/flow.md', 'no package');
  write('plain/flow.md', 'no repository');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', path.join(root, 'app'), ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'app');
  const head = git('rev-parse', 'HEAD');
  const resolve = (paths: Record<string, string>) =>
    libraryRevisions(
      Object.entries(paths).map(([name, relative]) => {
        const source = path.join(root, relative);
        return libraryIdentity(name, source, source);
      }),
      path.join(root, 'app/node_modules/provider'),
    );
  assert.deepEqual(
    await resolve({
      tracked: 'app/recipes/tracked',
      bundled: 'app/node_modules/provider/library',
      own: 'app/node_modules/own',
      ignored: 'app/node_modules/plain',
      plain: 'plain',
    }),
    [
      { name: 'tracked', revision: head, dirty: false },
      { name: 'bundled', revision: '@demo/provider@1.2.3', dirty: false },
      { name: 'own', revision: 'own@4.5.6', dirty: false },
    ],
  );
  write('app/recipes/tracked/flow.md', 'edited');
  assert.deepEqual(await resolve({ tracked: 'app/recipes/tracked' }), [
    { name: 'tracked', revision: head, dirty: true },
  ]);
});
