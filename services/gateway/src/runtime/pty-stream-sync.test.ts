// Local terminal PTYs on a real, private tmux server.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { after, test } from 'node:test';

const works = (command: string, ...args: string[]) => spawnSync(command, args).status === 0;
const skip = !works('tmux', '-T', 'sync', '-V') && 'tmux 3.2 or later is not installed';
// tmux socket paths are short, so not under os.tmpdir().
const dir = realpathSync(mkdtempSync('/tmp/fs-pty-sync-'));
process.env.TMUX_TMPDIR = dir;
delete process.env.TMUX;
delete process.env.TMUX_PANE;

const tmux = (...args: string[]) => {
  const result = spawnSync('tmux', args, { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
after(() => {
  spawnSync('tmux', ['kill-server']);
  rmSync(dir, { recursive: true, force: true });
});

test('a local terminal gets each repaint marked as one update', { skip }, async (t) => {
  const { subscribePty } = await import('./pty-stream.js');
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'work', '-x', '80', '-y', '24', 'exec cat');
  tmux('new-window', '-d', '-t', 'work', '-n', 'second', 'exec cat');
  const paneId = tmux('display-message', '-p', '-t', 'work:0.0', '#{pane_id}');
  const attachments = {
    session: {},
    // These two attach through a login shell.
    ...(works('zsh', '-c', 'true')
      ? {
          window: { selectTarget: 'work:second' },
          worker: { selectTarget: '=work:0.0', workerPaneId: paneId },
        }
      : {}),
  };
  for (const [name, options] of Object.entries(attachments)) {
    let output = '';
    let exited = false;
    const { onPtyExit } = await import('./pty-stream.js');
    t.after(onPtyExit((key) => void (exited ||= key === name)));
    await subscribePty(name, 'work', (data) => void (output += data), 80, 24, options);
    for (let i = 0; !/\x1b\[\?2026h[\s\S]*\x1b\[\?2026l/u.test(output); i += 1) {
      assert.ok(!exited && i < 200, `${name}: no marked update: ${JSON.stringify(output)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.match(tmux('list-clients', '-F', '#{client_termfeatures}'), /(^|,)sync(,|$)/mu, name);
    tmux('detach-client', '-s', 'work');
  }
});
