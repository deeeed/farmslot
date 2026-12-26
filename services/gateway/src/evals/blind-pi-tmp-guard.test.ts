import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

type ToolCall = { toolName: string; input: Record<string, unknown> };
type Handler = (event: ToolCall, ctx: { cwd: string }) => { reason: string } | undefined;

/** The extension boundary preparation writes, and the directories a trial's worker has. */
async function guard(t: TestContext) {
  const temporary = realpathSync(mkdtempSync('/tmp/fs-blind-'));
  const root = realpathSync(mkdtempSync(path.join(os.homedir(), '.blind-pi-guard-')));
  t.after(() => {
    rmSync(temporary, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  execFileSync(
    'python3',
    [
      '-c',
      `import pathlib, runpy, sys
runpy.run_path(sys.argv[1], run_name='fixture')['write_blind_pi_guard'](pathlib.Path(sys.argv[2]))`,
      fileURLToPath(new URL('./blind-git.py', import.meta.url)),
      path.join(root, 'extensions'),
    ],
    { timeout: 4500 },
  );
  assert.deepEqual(readdirSync(path.join(root, 'extensions')), ['farmslot-blind-tmp-guard.js']);
  // Pi loads the .js as a module; Node needs the name to say so.
  const module = path.join(root, 'guard.mjs');
  copyFileSync(path.join(root, 'extensions/farmslot-blind-tmp-guard.js'), module);
  const handlers: Handler[] = [];
  const { default: register } = await import(pathToFileURL(module).href);
  register({ on: (_event: string, handler: Handler) => handlers.push(handler) });
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = temporary;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });
  const cwd = path.join(root, 'repo');
  mkdirSync(path.join(cwd, 'tmp'), { recursive: true });
  const call = (toolName: string, input: Record<string, unknown>) =>
    handlers[0]!({ toolName, input }, { cwd })?.reason;
  return { temporary, cwd, call };
}

const REFUSED = 'Operation not permitted: host /tmp is blocked in blind evals; use $TMPDIR instead';

test('the blind Pi guard refuses host /tmp in bash and allows the trial directory', async (t) => {
  const { temporary, call } = await guard(t);
  const alias = temporary.replace(/^\/private/u, '');
  for (const command of [
    'echo x > /tmp/evil.txt',
    'echo x >/private/tmp/evil.txt',
    'cd /tmp && ls',
    'ls /tmp',
    'cat "/tmp/evil.txt"',
    "cat '/tmp/evil.txt'",
    'OUT=/tmp/evil.txt; date > "$OUT"',
    'tool --out=/tmp/evil.txt',
    'cc -o/tmp/evil main.c',
    'curl -d @/tmp/evil.txt localhost',
    `python3 -c "open(f'/tmp/{1}', 'w')"`,
    'bash -c "echo x > /tmp/evil.txt"',
    'echo x > "${OUT:-/tmp/evil}"',
    'cat <<EOF\n/tmp/evil.txt\nEOF',
    `cat ${alias}/../evil.txt`,
    `cat ${alias}-other/evil.txt`,
    'cat /private/tmp/fs-blind-*/secret',
    'cat //tmp/evil.txt',
  ])
    assert.equal(call('bash', { command }), REFUSED, command);
  for (const command of [
    'echo x > "$TMPDIR/ok.txt"',
    `cat ${temporary}/ok.txt ${alias}/ok.txt`,
    'D="${TMPDIR:-/tmp}"; mktemp -d "${TMPDIR:-/tmp}/x.XXXX"',
    'ls tmp ./tmp repo/tmp/x ../tmp/x',
    'ls "$PWD"/tmp/x "$PWD/tmp/x" $HOME/tmp ${HOME}/tmp $(pwd)/tmp/x',
    "find . -path '*/tmp/*' -prune",
    'adb shell ls /data/local/tmp/',
    'curl https://example.invalid/tmp/x',
    'cat /tmpfiles /tmp-other/x /var/tmp/x',
    'git status && yarn jest --coverage=false && xcrun simctl list',
  ])
    assert.equal(call('bash', { command }), undefined, command);
});

test('the blind Pi guard resolves file tool paths as Pi opens them', async (t) => {
  const { temporary, cwd, call } = await guard(t);
  symlinkSync('/tmp', path.join(cwd, 'link'));
  const up = `${'../'.repeat(cwd.split('/').length)}tmp/evil.txt`;
  for (const toolName of ['read', 'write', 'edit', 'grep', 'find', 'ls']) {
    for (const file of [
      '/tmp/evil.txt',
      '/private/tmp/evil.txt',
      '/tmp',
      '@/tmp/evil.txt',
      'file:///tmp/evil.txt',
      'link/new/evil.txt',
      up,
      `${temporary}/../evil.txt`,
    ]) {
      // Linux has no /private.
      if (file.startsWith('/private') && process.platform !== 'darwin') continue;
      assert.equal(call(toolName, { path: file }), REFUSED, `${toolName} ${file}`);
    }
    for (const file of [`${temporary}/new/ok.txt`, 'tmp/ok.txt', 'src/a.ts', '~/x', '/etc/hosts'])
      assert.equal(call(toolName, { path: file }), undefined, `${toolName} ${file}`);
  }
  // What a file says is not a path the tool opens.
  assert.equal(call('write', { path: 'a.md', content: 'see /tmp/x' }), undefined);
  assert.equal(call('ls', {}), undefined);
});
