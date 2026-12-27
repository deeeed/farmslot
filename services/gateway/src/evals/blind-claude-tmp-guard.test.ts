import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

type Call = [tool: string, input: Record<string, unknown>];

const DENIED = {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason:
      'Operation not permitted: host /tmp is blocked in blind evals; use $TMPDIR instead',
  },
};

/** The hook boundary preparation writes, run as Claude runs it: one process and JSON on stdin. */
function guard(t: TestContext) {
  const directory = (prefix: string) => {
    const created = realpathSync(mkdtempSync(prefix));
    t.after(() => rmSync(created, { recursive: true, force: true }));
    return created;
  };
  const temporary = directory('/tmp/fs-blind-');
  // Not os.tmpdir(): on Linux that is the /tmp the guard refuses.
  const root = directory(path.join(os.homedir(), '.blind-claude-guard-'));
  const file = path.join(root, 'claude-tmp-guard.mjs');
  execFileSync(
    'python3',
    [
      '-c',
      `import pathlib, runpy, sys
pathlib.Path(sys.argv[2]).write_text(runpy.run_path(sys.argv[1], run_name='fixture')['CLAUDE_TMP_GUARD'])`,
      fileURLToPath(new URL('./blind-git.py', import.meta.url)),
      file,
    ],
    { timeout: 4500 },
  );
  const cwd = path.join(root, 'repo');
  mkdirSync(path.join(cwd, 'tmp'), { recursive: true });
  const decide = async ([tool_name, tool_input]: Call): Promise<unknown> => {
    const child = spawn(process.execPath, [file], { env: { ...process.env, TMPDIR: temporary } });
    let output = '';
    let errors = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (errors += chunk));
    child.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', cwd, tool_name, tool_input }));
    const [code] = await once(child, 'close');
    assert.equal(code, 0, errors);
    return output ? JSON.parse(output) : undefined;
  };
  const expectAll = (calls: Call[], expected: unknown) =>
    Promise.all(
      calls.map(async (call) =>
        assert.deepEqual(await decide(call), expected, JSON.stringify(call)),
      ),
    );
  return { temporary, cwd, expectAll };
}

test('the blind Claude guard refuses every tool input that names host /tmp', async (t) => {
  const { temporary, cwd, expectAll } = guard(t);
  symlinkSync('/tmp', path.join(cwd, 'link'));
  await expectAll(
    [
      ['Bash', { command: 'echo x > /tmp/evil.txt' }],
      ['Bash', { command: 'cat "/private/tmp/evil.txt"' }],
      ['Bash', { command: `cat ${temporary}/../evil.txt` }],
      ['Read', { file_path: '/tmp/evil.txt' }],
      ['Write', { file_path: '/private/tmp/evil.txt', content: 'x' }],
      ['Edit', { file_path: 'link/evil.txt', old_string: 'a', new_string: 'b' }],
      ['NotebookEdit', { notebook_path: '/tmp/evil.ipynb', new_source: '' }],
      ['Glob', { pattern: '*.txt', path: '/tmp' }],
      ['Glob', { pattern: '/tmp/**/*.txt' }],
      ['Grep', { pattern: 'x', path: '/tmp/evil' }],
      ['LSP', { operation: 'hover', filePath: '/tmp/evil.ts' }],
      ['mcp__fs__write_file', { target: '/tmp/evil.txt', content: 'x' }],
      ['mcp__fs__read_many', { options: { files: ['a', 'file:///tmp/evil.txt'] } }],
      ['mcp__shell__run', { command: 'ls /tmp' }],
      ['mcp__shell__run', { cmd: 'ls /tmp' }],
      ['mcp__shell__run', { options: { command: 'cd /tmp && ls' } }],
      ['mcp__shell__run', { program: 'sh', args: ['-c', 'cat /tmp/evil.txt'] }],
    ],
    DENIED,
  );
});

test('the blind Claude guard leaves the trial directory and the checkout alone', async (t) => {
  const { temporary, expectAll } = guard(t);
  await expectAll(
    [
      ['Bash', { command: 'echo x > "$TMPDIR/ok.txt"; ls tmp; mktemp "${TMPDIR:-/tmp}/x.XXXX"' }],
      ['Read', { file_path: `${temporary}/new/ok.txt` }],
      ['Write', { file_path: 'tmp/ok.txt', content: 'see /tmp/x' }],
      ['Edit', { file_path: 'a.md', old_string: '/tmp/a', new_string: '/tmp/b' }],
      ['NotebookEdit', { notebook_path: `${temporary}/ok.ipynb`, new_source: '' }],
      ['Glob', { pattern: '**/tmp/*' }],
      ['Grep', { pattern: '/tmp/x' }],
      ['mcp__fs__write_file', { target: `${temporary}/ok.txt`, content: 'see /tmp/x' }],
    ],
    undefined,
  );
});
