import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
function guard(t: TestContext, noRecipes = false, environment: NodeJS.ProcessEnv = {}) {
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
pathlib.Path(sys.argv[2]).write_text(runpy.run_path(sys.argv[1], run_name='fixture')['claude_guard'](sys.argv[4], sys.argv[3] == 'true'))`,
      fileURLToPath(new URL('./blind-git.py', import.meta.url)),
      file,
      String(noRecipes),
      path.join(root, 'repo'),
    ],
    { timeout: 4500 },
  );
  const cwd = path.join(root, 'repo');
  mkdirSync(path.join(cwd, 'tmp'), { recursive: true });
  const decide = async ([tool_name, tool_input]: Call): Promise<unknown> => {
    const child = spawn(process.execPath, [file], {
      env: { ...process.env, ...environment, TMPDIR: temporary },
    });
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

/** The refusal names the part of the call that matched. */
const refDenied = (matched: string) => ({
  hookSpecificOutput: {
    ...DENIED.hookSpecificOutput,
    permissionDecisionReason: `Operation not permitted: *-ref checkouts are blocked in blind evals, and \`${matched}\` reaches one; a checklist row that needs one is N/A`,
  },
});

test('the blind Claude guard refuses a sibling reference to a worker and a reviewer', async (t) => {
  for (const trial of ['1', undefined]) {
    const { temporary, cwd, expectAll } = guard(t, false, { FARMSLOT_BLIND_TRIAL: trial });
    const ref = path.join(path.dirname(cwd), 'product-ref');
    for (const file of [
      path.join(ref, 'ui/answer.ts'),
      path.join(cwd, 'docs/own-ref/a.md'),
      path.join(cwd, '../Some App-ref/a.md'),
    ]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, 'answer');
    }
    symlinkSync(ref, path.join(cwd, 'link'));
    const answer = `${ref}/ui/answer.ts`;
    const parent = path.dirname(ref);
    const denials: [Call, string][] = [
      [['Bash', { command: `ls ${ref}/ui | head -40; grep -n "a" -r ${ref}/ui` }], `${ref}/ui`],
      [['Bash', { command: 'cd .. && rg answer' }], 'rg .'],
      [['Bash', { command: 'find / -name answer.ts' }], 'find /'],
      [['Bash', { command: 'ls link' }], 'link'],
      [['Bash', { command: 'rg answer "../Some App-ref"' }], '../Some App-ref'],
      [
        ['Monitor', { command: 'tail -f ../product-ref/ui/answer.ts' }],
        '../product-ref/ui/answer.ts',
      ],
      [['Read', { file_path: answer }], answer],
      [['Read', { file_path: 'link/ui/answer.ts' }], 'link/ui/answer.ts'],
      [['Glob', { pattern: '*.ts', path: ref }], ref],
      [['Glob', { pattern: `${parent}/**/*.ts` }], `${parent}/**/*.ts`],
      [['Glob', { pattern: '*-ref/ui/*', path: '..' }], '../*-ref/ui/*'],
      [['Grep', { pattern: 'answer', path: ref }], ref],
      [['Grep', { pattern: 'answer', path: parent }], `Grep ${parent}`],
      [['LSP', { operation: 'hover', filePath: answer }], answer],
      [['mcp__fs__read_file', { target: answer }], answer],
      [['mcp__shell__run', { cmd: `ls ${ref}` }], ref],
    ];
    await Promise.all(denials.map(([call, matched]) => expectAll([call], refDenied(matched))));
    await expectAll(
      [
        ['Bash', { command: 'cat docs/own-ref/a.md && grep -rn answer . && mm-harness status' }],
        ['Bash', { command: '/opt/homebrew/bin/mm-harness config get references.mobile' }],
        ['Bash', { command: "rg -F '../' docs" }],
        ['Read', { file_path: `${cwd}/docs/own-ref/a.md` }],
        // A declared recipe library, pinned with the task or beside the checkout.
        ['Read', { file_path: `${path.dirname(cwd)}/pins/1/recipe-assets/review/antipatterns.md` }],
        ['Bash', { command: 'cat ../recipe-assets/review/antipatterns.md' }],
        ['Read', { file_path: `${temporary}/x-ref/a` }],
        ['Glob', { pattern: '**/*-ref/*.md' }],
        ['Grep', { pattern: ref }],
        ['Write', { file_path: 'report.md', content: `see ${ref}` }],
      ],
      undefined,
    );
  }
});

test('only a no-recipe worker is refused the recipe commands by path', async (t) => {
  const worker = { FARMSLOT_BLIND_TRIAL: '1' };
  const runner = 'temp/recipe/harness/mobile/runner/bin/mm-harness';
  const calls: Call[] = [
    ['Bash', { command: `./${runner} status --json` }],
    ['Bash', { command: `H=${runner} && $H call ui.press test_id=a` }],
    ['Bash', { command: '/opt/homebrew/bin/mm-harness status' }],
    ['Monitor', { command: '/opt/bin/recipe-runner run a.json' }],
    ['mcp__shell__run', { program: '/opt/homebrew/bin/mm-harness', args: ['status'] }],
  ];
  const refusal = {
    hookSpecificOutput: {
      ...DENIED.hookSpecificOutput,
      permissionDecisionReason:
        'mm-harness and recipe-runner are disabled for this no-recipe baseline trial, by any path',
    },
  };
  const noRecipes = guard(t, true, worker);
  await noRecipes.expectAll(calls, refusal);
  await noRecipes.expectAll([['Bash', { command: 'ls /tmp' }]], DENIED);
  await noRecipes.expectAll([['Bash', { command: 'git log --grep mm-harness' }]], undefined);
  await guard(t, false, worker).expectAll(calls, undefined);
  // The same trial's reviewer runs this file outside the worker's boundary.
  await guard(t, true, { FARMSLOT_BLIND_TRIAL: undefined }).expectAll(calls, undefined);
});
