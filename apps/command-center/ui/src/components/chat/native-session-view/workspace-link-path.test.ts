import assert from 'node:assert/strict';
import { test } from 'node:test';

import { workspaceLinkPath } from './workspace-link-path.js';

test('a path in a message points into the checkout, or nowhere', () => {
  const root = '/home/dev/app';
  for (const [path, cwd, expected] of [
    ['src/a.ts', root, 'src/a.ts'],
    ['./src/a.ts', root, 'src/a.ts'],
    [`${root}/src/a.ts`, root, 'src/a.ts'],
    // The session runs in a folder of the checkout.
    ['src/a.ts', `${root}/packages/x`, 'packages/x/src/a.ts'],
    [`${root}/README.md`, `${root}/packages/x`, 'README.md'],
    ['../../../etc/passwd', root, undefined],
    ['/etc/passwd', root, undefined],
    ['/home/dev/app-two/a.ts', root, undefined],
    [root, root, undefined],
  ] as const)
    assert.equal(workspaceLinkPath(path, cwd, root), expected, `${path} in ${cwd}`);
});
