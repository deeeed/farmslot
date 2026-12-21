import assert from 'node:assert/strict';
import test from 'node:test';

import { tmuxSessionCwdError } from '../src/index.js';

test('a starting folder is absolute or under the home folder, on one line', () => {
  for (const cwd of ['/', '/srv/app', '/srv/with space', '~', '~/dev/app', '/srv/caf\u00e9'])
    assert.equal(tmuxSessionCwdError(cwd), undefined, cwd);
  for (const cwd of [
    undefined,
    7,
    '',
    '  ',
    'app',
    './app',
    '-c',
    '~root',
    '/a\tb',
    '/a\u0000',
    '/a\u007f',
  ])
    assert.equal(typeof tmuxSessionCwdError(cwd), 'string', String(cwd));
  assert.match(tmuxSessionCwdError(`/${'a'.repeat(4096)}`) ?? '', /at most 4096/);
});
