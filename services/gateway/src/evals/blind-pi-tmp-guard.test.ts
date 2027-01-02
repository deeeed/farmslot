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
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

type ToolCall = { toolName: string; input: Record<string, unknown> };
type Handler = (event: ToolCall, ctx: { cwd: string }) => { reason: string } | undefined;
type PromptEvent = { systemPromptOptions: { contextFiles: { path: string; content: string }[] } };

/** The extension boundary preparation writes, and the directories a trial's worker has. */
async function guard(t: TestContext, noRecipes = false) {
  const directory = (prefix: string) => {
    const created = realpathSync(mkdtempSync(prefix));
    t.after(() => rmSync(created, { recursive: true, force: true }));
    return created;
  };
  const temporary = directory('/tmp/fs-blind-');
  // Not os.tmpdir(): on Linux that is the /tmp the guard refuses.
  const root = directory(path.join(os.homedir(), '.blind-pi-guard-'));
  execFileSync(
    'python3',
    [
      '-c',
      `import pathlib, runpy, sys
runpy.run_path(sys.argv[1], run_name='fixture')['write_blind_pi_guard'](pathlib.Path(sys.argv[2]), sys.argv[4], sys.argv[3] == 'true')`,
      fileURLToPath(new URL('./blind-git.py', import.meta.url)),
      path.join(root, 'extensions'),
      String(noRecipes),
      path.join(root, 'repo'),
    ],
    { timeout: 4500 },
  );
  assert.deepEqual(readdirSync(path.join(root, 'extensions')), ['farmslot-blind-tmp-guard.js']);
  const cwd = path.join(root, 'repo');
  mkdirSync(path.join(cwd, 'tmp'), { recursive: true });
  // Beside the checkout before the worker starts, as on a host.
  const ref = path.join(root, 'product-ref');
  for (const file of [
    path.join(ref, 'ui/answer.ts'),
    path.join(cwd, 'docs/own-ref/a.md'),
    path.join(root, 'Some App-ref/ui/answer.ts'),
  ]) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'answer');
  }
  // Pi loads the .js as a module; Node needs the name to say so.
  const module = path.join(root, 'guard.mjs');
  copyFileSync(path.join(root, 'extensions/farmslot-blind-tmp-guard.js'), module);
  const handlers: Handler[] = [];
  const filters: ((event: PromptEvent) => void)[] = [];
  const { default: register } = await import(pathToFileURL(module).href);
  const listeners: Record<string, { push(handler: unknown): void }> = {
    tool_call: handlers,
    before_agent_start: filters,
  };
  register({ on: (event: string, handler: unknown) => listeners[event]!.push(handler) });
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = temporary;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });
  const call = (toolName: string, input: Record<string, unknown>) =>
    // As Pi does: the first handler that blocks decides.
    handlers.map((handler) => handler({ toolName, input }, { cwd })?.reason).find(Boolean);
  /** The instruction files left of the ones Pi found. */
  const instructions = (...files: string[]) => {
    const systemPromptOptions = {
      contextFiles: files.map((file) => ({ path: file, content: '' })),
    };
    for (const filter of filters) filter({ systemPromptOptions });
    return systemPromptOptions.contextFiles.map((file) => file.path);
  };
  return { temporary, cwd, ref, call, instructions };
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
      assert.equal(call(toolName, { path: file }), REFUSED, `${toolName} ${file}`);
    }
    for (const file of [`${temporary}/new/ok.txt`, 'tmp/ok.txt', 'src/a.ts', '~/x', '/etc/hosts'])
      assert.equal(call(toolName, { path: file }), undefined, `${toolName} ${file}`);
  }
  // What a file says is not a path the tool opens.
  assert.equal(call('write', { path: 'a.md', content: 'see /tmp/x' }), undefined);
  assert.equal(call('ls', {}), undefined);
});

const REF_REFUSED =
  /^Operation not permitted: \*-ref checkouts are blocked in blind evals, and `.+` reaches one; a checklist row that needs one is N\/A$/su;
const refused = (reason: unknown, label: string) =>
  assert.match(String(reason), REF_REFUSED, label);

test('the blind Pi guard refuses a sibling reference and allows the checkout', async (t) => {
  const { temporary, cwd, ref, call } = await guard(t);
  symlinkSync(ref, path.join(cwd, 'link'));
  symlinkSync('docs', path.join(cwd, 'plain-link'));
  process.env.REFERENCE_FIXTURE = ref;
  t.after(() => delete process.env.REFERENCE_FIXTURE);
  for (const command of [
    `ls ${ref}/ui/pages | head -40; grep -n "a" -r ${ref}/ui | head`,
    'ls ../product-ref/ui',
    'cat "../product-ref/ui/answer.ts"',
    `git -C ${ref} log`,
    `git --git-dir=${ref}/.git show`,
    'cd .. && ls product-ref',
    'cd .. && cat */ui/answer.ts',
    'ls "$(dirname "$PWD")"/product-ref',
    'cat "$REFERENCE_FIXTURE/ui/answer.ts"',
    'cat ${REFERENCE_FIXTURE}/ui/answer.ts',
    `python3 -c "print(open('${ref}/ui/answer.ts').read())"`,
    'cat ../prod*/ui/answer.ts',
    'cat ../{product,other}-ref/ui/answer.ts',
    'cat link/ui/answer.ts',
    'ls link',
    'rg answer link',
    'cd link && cat README.md',
    'ls "../Some App-ref/ui"',
    'ls ../Some\\ App-ref/ui',
    'A="../Some App-ref"; ls "$A"',
    'grep -rE "foo|bar" ..',
    'rg -e answer ..',
    'cd .. && rg answer 2>/dev/null',
    'cd .. && rg answer > "$TMPDIR/out" 2>&1',
    'cat < "../Some App-ref/ui/answer.ts"',
    'rg -e"answer" ..',
    'grep -rn -eanswer ..',
    'grep -rnA3 answer ..',
    'grep answer -rn ..',
    'ls -Rlt ..',
    'tree -L 2 ..',
    'fd -e ts answer ..',
    `bash -lc "cd .. && rg answer"`,
    'grep -rn answer ..',
    'rg answer ../',
    'cd .. && rg answer',
    `find ${path.dirname(ref)} -name answer.ts 2>/dev/null`,
    'find / -name answer.ts',
  ])
    refused(call('bash', { command }), command);
  for (const command of [
    'ls docs/own-ref && cat ./docs/own-ref/a.md && cat "$PWD/docs/own-ref/a.md"',
    `grep -rn answer ${cwd}`,
    'cd docs && grep -rn answer . && rg answer ../docs',
    'ls -ltr ..',
    'git log --oneline origin/feature-ref -- src',
    'curl https://example.invalid/product-ref-docs/x-ref/y',
    "sed '/some-ref/d' a.md",
    "rg 'a / b' docs",
    "rg -F '../' src",
    `grep -rnE "from '\\.\\./|/" --include=*.ts src`,
    "rg -g '*.ts' '../' docs",
    'find . -newer ../stamp',
    "rg -tjs '../' docs 2>/dev/null",
    "grep -rn -A 3 '../' docs",
    "rg -e '../' docs",
    'grep -n answer docs/a ..',
    'rg --files | head && ls plain-link',
    "cat > a.ts <<'EOF'\n/** Doc. */\nconst a = 1 / 2;\nEOF",
    'mm-harness status --json && mm-harness config get references.mobile',
    `mkdir ${temporary}/x-ref && ls ${temporary}/x-ref`,
  ])
    assert.equal(call('bash', { command }), undefined, command);
  for (const toolName of ['read', 'write', 'edit', 'grep', 'find', 'ls']) {
    for (const file of [`${ref}/ui/answer.ts`, '../product-ref', `@${ref}`, 'link/ui', '../x-ref'])
      refused(call(toolName, { path: file }), `${toolName} ${file}`);
    for (const file of ['docs/own-ref/a.md', `${cwd}/docs`, `${temporary}/x-ref/a`])
      assert.equal(call(toolName, { path: file }), undefined, `${toolName} ${file}`);
  }
  // These two search below their path; ls does not.
  for (const toolName of ['grep', 'find'])
    assert.match(
      String(call(toolName, { pattern: 'answer', path: '..' })),
      new RegExp(`\`${toolName} \\.\\.\``),
    );
  // The refusal names the part of the call that matched, not the whole command.
  for (const [command, matched] of [
    ['find / -name answer.ts', 'find /'],
    ['cd .. && rg answer 2>/dev/null', 'rg .'],
    ['echo ok; cat ../prod*/ui/answer.ts', '../prod*/ui/answer.ts'],
    ['bash -lc "cd .. && rg answer"', 'bash -lc "cd .. && rg answer"'],
    // Never what a variable holds.
    ['cat "$REFERENCE_FIXTURE/ui/answer.ts"', '"$REFERENCE_FIXTURE/ui/answer.ts"'],
    ['rg answer ${REFERENCE_FIXTURE}', '${REFERENCE_FIXTURE}'],
    ['bash -c "ls $REFERENCE_FIXTURE"', '"ls $REFERENCE_FIXTURE"'],
  ] as const)
    assert.ok(String(call('bash', { command })).includes(`\`${matched}\``), command);
  assert.equal(call('ls', { path: '..' }), undefined);
  assert.equal(call('grep', { pattern: ref }), undefined);
});

test('the blind Pi guard keeps only instruction files of the checkout', async (t) => {
  const { cwd, instructions } = await guard(t);
  const parent = path.dirname(cwd);
  const write = (file: string) => {
    writeFileSync(file, 'rules');
    return file;
  };
  const own = [write(path.join(cwd, 'AGENTS.md')), write(path.join(cwd, 'docs/CLAUDE.md'))];
  const host = [write(path.join(parent, 'AGENTS.md')), write(path.join(parent, 'CLAUDE.md'))];
  // A sibling that shares the checkout's name as a prefix, and a link out of the checkout.
  mkdirSync(`${cwd}-other`);
  host.push(write(path.join(`${cwd}-other`, 'AGENTS.md')));
  const link = path.join(cwd, 'AGENTS.override.md');
  symlinkSync(host[0]!, link);
  assert.deepEqual(instructions(...host, ...own, link), own);
  // Pi names files by the working directory it was given, which may be a link to the checkout.
  symlinkSync(cwd, path.join(parent, 'alias'));
  const aliased = path.join(parent, 'alias/AGENTS.md');
  assert.deepEqual(instructions(host[0]!, aliased), [aliased]);
});

const RECIPES_OFF =
  'mm-harness and recipe-runner are disabled for this no-recipe baseline trial, by any path';

test('only a no-recipe blind Pi guard refuses the recipe commands by path', async (t) => {
  const noRecipes = await guard(t, true);
  const recipes = await guard(t);
  const runner = 'temp/recipe/harness/mobile/runner/bin';
  for (const command of [
    `./${runner}/mm-harness status --json`,
    `cd "$PWD" && H=${runner}/mm-harness && ID=$($H call ui.screenshot path=a.png)`,
    `cd ${runner} && ./mm-harness --help 2>&1 | head -5`,
    '/opt/homebrew/bin/mm-harness status',
    'node "/opt/lib/node_modules/@metamask/metamask-harness/bin/mm-harness" run a.json',
    '"$HOME"/bin/recipe-runner run a.json',
    '/opt/bin/MM-Harness status',
  ]) {
    assert.equal(noRecipes.call('bash', { command }), RECIPES_OFF, command);
    assert.equal(recipes.call('bash', { command }), undefined, command);
  }
  // A bare name reaches the capsule's own stand-in, which refuses it.
  for (const command of [
    'mm-harness status',
    'git log --grep mm-harness',
    'cat docs/mm-harness.md packages/recipe-runner/README.md',
    'ls node_modules/mm-harness-utils',
  ])
    assert.equal(noRecipes.call('bash', { command }), undefined, command);
  assert.equal(noRecipes.call('bash', { command: 'ls /tmp' }), REFUSED);
  assert.equal(noRecipes.call('read', { path: `${runner}/mm-harness` }), undefined);
});
