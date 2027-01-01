import assert from 'node:assert/strict';
import test from 'node:test';

import { isTmuxShellCommand, meaningfulTmuxPaneTitle } from '@farmslot/protocol';

test('a shell is recognised as a login shell or by its path, and nothing else is', () => {
  for (const command of ['zsh', '-zsh', '/bin/bash', 'dash', 'ksh', 'sh', 'fish'])
    assert.equal(isTmuxShellCommand(command), true, command);
  for (const command of [undefined, '', 'node', 'zsh-helper', 'claude'])
    assert.equal(isTmuxShellCommand(command), false, String(command));
});

test('a pane title that only repeats its node, session, folder or shell says nothing', () => {
  const at = { cwd: '/Users/me/Repo', nodeId: 'node-a', session: 'work' };
  for (const title of [
    undefined,
    ' ',
    'repo',
    'Repo',
    'node-a',
    'node-a.local',
    'work',
    'zsh',
    '-zsh',
    'tmux',
  ])
    assert.equal(meaningfulTmuxPaneTitle(title, at), null, String(title));
  assert.equal(meaningfulTmuxPaneTitle(' API server ', at), 'API server');
});
