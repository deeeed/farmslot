import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isEphemeralNodeLinkRequest } from '../src/transport/node-link-ephemeral.js';
import {
  nodeLinkCapabilities,
  type NodeLinkProcessInput,
} from '../src/transport/node-link-operations.js';

const run = (argv: string[], terminal?: NodeLinkProcessInput['terminal']) =>
  isEphemeralNodeLinkRequest({
    operation: 'process.run',
    input: { argv, cwd: '/', timeoutMs: 1000, maxOutputBytes: 1024, ...(terminal && { terminal }) },
  });
const size = { cols: 80, rows: 24 };
const tmux = '/opt/homebrew/bin/tmux';

test('reads and terminal attachments may skip the durable receipt', () => {
  assert(isEphemeralNodeLinkRequest({ operation: 'system.which', input: { programs: ['tmux'] } }));
  assert(run([tmux, 'has-session', '-t', '=slot']));
  assert(run(['tmux', 'list-sessions', '-F', '#{session_name}']));
  assert(run([tmux, 'display-message', '-p', '-t', 'slot:dev', '#{window_name}']));
  assert(run([tmux, 'attach-session', '-t', '=slot'], size));
  assert(
    run(
      [tmux, 'select-window', '-t', 's:1', ';', 'select-pane', '-t', '%4', ';'].concat([
        'attach-session',
        '-t',
        '=s',
      ]),
      size,
    ),
  );
  assert(
    run(
      [tmux, 'if-shell', '-F', '-t', '=s:0.0', '#{&&:#{==:#{session_name},s},#{==:#{pane_id},%4}}']
        .concat("attach-session -t '=s:0.0'")
        .concat("display-message -p 'Worker pane changed before attachment'"),
      size,
    ),
  );
});

test('anything that could change state keeps its durable receipt', () => {
  const root = { root: '/work', relPath: 'file' };
  assert(!isEphemeralNodeLinkRequest({ operation: 'file.write', input: { ...root, content: '' } }));
  for (const argv of [
    [],
    ['true'],
    ['/bin/sh', '-c', 'tmux has-session -t x'],
    ['/tmp/nottmux', 'has-session', '-t', 'x'],
    [tmux, 'new-session', '-d', '-s', 'x'],
    [tmux, 'kill-session', '-t', 'x'],
    [tmux, '-S', '/tmp/s', 'has-session', '-t', 'x'],
    [tmux, 'has-session', '-t', 'x;', 'kill-session'],
    [tmux, 'has-session', '-t', 'x', ';', 'kill-session'],
    [tmux, 'display-message', '-t', 'x', 'shown to the client'],
    [tmux, 'display-message', '-p', '-I', '-t', 'x', 'pane input'],
    [tmux, 'display-message', '-p', '-t', 'x', '#(touch /tmp/pwned)'],
    [tmux, 'list-sessions', '-F', '#(touch /tmp/pwned)'],
    [tmux, 'attach-session', '-t', '=x'],
  ])
    assert(!run(argv), argv.join(' '));
  for (const argv of [
    ['/bin/cat', '/etc/hosts'],
    [tmux, 'has-session', '-t', 'x'],
    [tmux, 'new-session', '-A', '-s', 'x'],
    [tmux, 'attach-session', '-t', '=x', ';', 'kill-session'],
    [tmux, 'attach-session', '-t', '=x', ';'],
    [tmux, 'select-window', '-t', 'x:1', ';'],
    [tmux, 'attach-session', '-t', '=x', ';', 'select-window', '-t', 'x:1'],
    [
      tmux,
      'if-shell',
      '-F',
      '-t',
      'x',
      '1',
      "attach-session -t 'x' ; kill-server",
      "display-message -p 'x'",
    ],
    [tmux, 'if-shell', '-F', '-t', 'x', '1', "attach-session -t 'x'", 'kill-session'],
    [tmux, 'if-shell', '-F', '-t', 'x', '#(id)', "attach-session -t 'x'", "display-message -p 'x'"],
  ])
    assert(!run(argv, size), argv.join(' '));
});

test('a peer without the new capabilities is seen as lacking them', () => {
  const old = nodeLinkCapabilities({ commands: 1, streams: 1, priority: 1, operations: [] });
  assert.equal(old?.ephemeral, undefined);
  assert.equal(old?.streamWindow, undefined);
  const current = nodeLinkCapabilities({ commands: 1, ephemeral: 1, streamWindow: 1 });
  assert.equal(current?.ephemeral, 1);
  assert.equal(current?.streamWindow, 1);
});
