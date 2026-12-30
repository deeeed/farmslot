import assert from 'node:assert/strict';
import test from 'node:test';

import { createdPrOf } from './manager/turn-report.js';

const URL = 'https://github.com/acme/app/pull/42';
const PR = { repo: 'acme/app', number: 42 };
const opened = (command: string, output: unknown = `Creating pull request\n${URL}\n`) =>
  createdPrOf({ output, status: 'completed' }, command);

test('a PR counts only as the URL line that a successful `gh pr create` printed', () => {
  for (const command of [
    'gh pr create --fill',
    'cd /w/app && gh pr create --title "x"',
    '/bin/zsh -lc "unset GH_TOKEN; keys-run T=K -- gh pr create --fill"',
    'gh -R acme/app pr create --fill',
    'gh --repo=acme/app pr create',
  ])
    assert.deepEqual(opened(command), PR, command);
  assert.deepEqual(opened('gh pr create', [{ type: 'text', text: `${URL}\n` }]), PR);

  for (const command of ['gh pr view 42', 'gh pr list', 'echo gh-pr create', 'gh pr created', ''])
    assert.equal(opened(command), undefined, command);
  // An existing PR is named inside a sentence, and an issue is not a PR.
  assert.equal(opened('gh pr create', `a pull request already exists: ${URL}`), undefined);
  assert.equal(opened('gh pr create', 'https://github.com/acme/app/issues/42'), undefined);
  assert.equal(createdPrOf({ output: URL, status: 'failed' }, 'gh pr create'), undefined);
});
