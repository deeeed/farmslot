#!/usr/bin/env tsx
// ADR-083 canary: an external checkout, as a t3code thread has it, follows the proof-before-pr
// skill with the commands its SKILL.md prints. No gateway, slot, pool or farm state, and no
// process may open a connection. Each evidence mode gives pr-proof.md; the pages open from disk in
// headless Chrome with JavaScript off, and every file matches the digest it is named by.
// Needs Google Chrome (CHROME_PATH).
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

import { assertEvidenceReviewBundle, evidenceBundleId } from '@farmslot/protocol';

import { readPage, SIZES, startChrome } from './lib/evidence-review-proof.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const skill = fs.readFileSync(
  path.join(source, 'packages/skills/skills/proof-before-pr/SKILL.md'),
  'utf8',
);
/** Records and refuses every TCP connection; a local pipe is not a gateway. */
const NO_NETWORK = `import fs from 'node:fs'; import net from 'node:net';
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (options?.path) return connect.apply(this, args);
  fs.appendFileSync(process.env.CONNECTIONS, JSON.stringify(options) + '\\n');
  throw new Error('No network in this canary.');
};`;
/** A real 2x2 PNG of one colour, as a screenshot step would leave; the still encoder decodes it. */
function png(rgb: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const frame = Buffer.alloc(8);
    frame.writeUInt32BE(data.length, 0);
    frame.writeUInt32BE(crc32(body), 4);
    return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
  };
  const row = Buffer.from([0, ...rgb, ...rgb]);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from([0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0])),
    chunk('IDAT', deflateSync(Buffer.concat([row, row]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const PNG = {
  start: png([20, 20, 20]),
  list: png([30, 120, 200]),
  empty: png([240, 240, 240]),
};

/** The shell commands the skill prints for a step, in order. */
function skillCommands(step: string): string[] {
  const section = skill.split(/^## /mu).find((part) => part.startsWith(step));
  assert.ok(section, `SKILL.md has no "${step}" section`);
  return [...section.matchAll(/```bash\n([\s\S]*?)```/gu)].flatMap((match) =>
    match[1]!.trim().split('\n'),
  );
}

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const started = Date.now();
const root = fs.mkdtempSync(path.join(tmpdir(), 't3code-proof-'));
assert.ok(!path.resolve(root).startsWith(path.resolve(source)), 'The checkout is outside Farmslot');
const repo = path.join(root, 't3app');
const bin = path.join(root, 'bin');
const connections = path.join(root, 'connections');
for (const dir of [repo, bin, path.join(root, 'home')]) fs.mkdirSync(dir);
fs.symlinkSync(path.join(source, 'packages/cli/bin/farmslot.mjs'), path.join(bin, 'farmslot'));
fs.writeFileSync(path.join(root, 'no-network.mjs'), NO_NETWORK);
const env = {
  PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH}`,
  HOME: path.join(root, 'home'),
  FARMSLOT_HOME: path.join(root, 'farm'),
  CONNECTIONS: connections,
  NODE_OPTIONS: `--import=${path.join(root, 'no-network.mjs')}`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
};
fs.writeFileSync(
  env.GIT_CONFIG_GLOBAL,
  '[user]\n  name = t3code\n  email = t3code@example.invalid\n[commit]\n  gpgsign = false\n',
);
const sh = (command: string) =>
  execFileSync('/bin/sh', ['-c', command], { cwd: repo, env, encoding: 'utf8' });
/** A step the skill prints; `farmslot recipe run` exits 1 when a criterion fails. */
const step = (command: string) => {
  try {
    return { code: 0, out: sh(command) };
  } catch (error) {
    const failed = error as { status: number; stdout: string; stderr: string };
    return { code: failed.status, out: `${failed.stdout}${failed.stderr}` };
  }
};

let chrome: ChildProcess | undefined;
try {
  // A small app on a feature branch, the way a t3code thread's worktree holds it.
  sh('git init -q -b main && git remote add origin git@github.com:acme/t3app.git');
  fs.writeFileSync(path.join(repo, 'todo.mjs'), 'console.log("todo: none");\n');
  sh('git add . && git commit -qm base && git update-ref refs/remotes/origin/main HEAD');
  const base = sh('git rev-parse HEAD').trim();
  sh('git switch -qc feature/add-todo');
  fs.mkdirSync(path.join(repo, 'shots'));
  for (const [name, bytes] of Object.entries(PNG))
    fs.writeFileSync(path.join(repo, 'shots', `${name}.png`), bytes);
  fs.writeFileSync(
    path.join(repo, 'todo.mjs'),
    'const [, , item] = process.argv;\nconsole.log(item ? `todo: ${item}` : "todo: none");\n',
  );
  sh('git add . && git commit -qm "feat: add a todo"');
  const head = sh('git rev-parse HEAD').trim();

  // Before You Start, then step 1 with stills from a command node, as the skill says.
  assert.match(sh('farmslot --version'), /\d+\.\d+/u);
  const exclude = /`(echo \.proof\/ >> [^`]*info\/exclude[^`]*)`/u.exec(skill)?.[1];
  sh(exclude ?? assert.fail('The skill no longer keeps .proof out of the branch'));
  fs.mkdirSync(path.join(repo, '.proof'));
  fs.writeFileSync(
    path.join(repo, '.proof/proof.recipe.json'),
    JSON.stringify({
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      title: 'Add a todo',
      description: 'Add a todo, then look for the empty state.',
      proofTargets: [
        { id: 'AC-1', claim: 'todo prints the item it is given', proofMode: 'state' },
        { id: 'AC-2', claim: 'todo  without an item says it is empty', proofMode: 'state' },
      ],
      workflow: {
        entry: 'add',
        nodes: {
          add: {
            action: 'command',
            cmd: 'cp shots/start.png "$RECIPE_ARTIFACTS_DIR/page-start.png" && node todo.mjs milk && cp shots/list.png "$RECIPE_ARTIFACTS_DIR/page-ac1.png"',
            intent: 'Add milk.',
            next: 'listed',
          },
          listed: {
            action: 'index_artifacts',
            artifacts: ['page-start.png', 'page-ac1.png'],
            intent: 'Keep the list.',
            next: 'named',
          },
          named: {
            action: 'assert_output',
            source: 'add',
            contains: 'todo: milk',
            proves: ['AC-1'],
            intent: 'The output names milk.',
            next: 'none',
          },
          none: {
            action: 'command',
            cmd: 'node todo.mjs && cp shots/empty.png "$RECIPE_ARTIFACTS_DIR/page-ac2.png"',
            intent: 'List with no item.',
            next: 'kept',
          },
          kept: {
            action: 'index_artifacts',
            artifacts: ['page-ac2.png'],
            intent: 'Keep the empty list.',
            next: 'empty',
          },
          empty: {
            action: 'assert_output',
            source: 'none',
            contains: 'todo: empty',
            proves: ['AC-2'],
            intent: 'The output says the list is empty.',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
      },
    }),
  );
  const [runCommand] = skillCommands('Step 1');
  assert.match(runCommand!, /^farmslot recipe run \.proof\/proof\.recipe\.json /u);
  const run = step(runCommand!);
  assert.equal(run.code, 1, `The empty state is not built, so the run fails:\n${run.out}`);

  // Step 2 once per evidence mode, with the skill's own command.
  const [bundleCommand] = skillCommands('Step 2');
  assert.match(bundleCommand!, /--out \.proof\/evidence$/u);
  const modes = {} as Record<'off' | 'stills' | 'clips', { out: string; json: any }>;
  for (const mode of ['off', 'stills', 'clips'] as const) {
    // stills is the default: the skill's command runs as printed, into the folder step 3 reads.
    const out = mode === 'stills' ? '.proof/evidence' : `.proof/evidence-${mode}`;
    const command = bundleCommand!
      .replace('<the request, as the user wrote it>', 'Let me add a todo.')
      .replace(
        '--out .proof/evidence',
        mode === 'stills' ? '$&' : `--out ${out} --evidence ${mode}`,
      );
    const result = step(`${command.replace('farmslot ', 'farmslot --json ')}`);
    assert.equal(result.code, 0, `${mode}: ${result.out}`);
    modes[mode] = { out: path.join(repo, out), json: JSON.parse(result.out) };
  }

  const proofs: Record<string, string> = {};
  for (const [mode, { out, json }] of Object.entries(modes)) {
    const markdown = fs.readFileSync(path.join(out, 'pr-proof.md'), 'utf8');
    proofs[mode] = markdown;
    assert.match(markdown, /^❌ The recipe run failed\.$/mu, mode);
    assert.match(
      markdown,
      /^\| AC-1 \| todo prints the item it is given \| ✅ proven \| 1 proven \|$/mu,
    );
    assert.match(markdown, /^\| AC-2 \| todo without an item says it is empty \| ❌ failed \|/mu);
    assert.ok(!markdown.includes(root), `${mode}: no local path reaches the pull request`);
    if (mode === 'off') {
      assert.equal(json.published, false);
      assert.deepEqual(fs.readdirSync(out), ['pr-proof.md'], 'off writes no page and no media');
      assert.match(markdown, /Evidence media is off for this pull request/u);
      assert.doesNotMatch(markdown, /Evidence page|bundles\//u, 'off names no page');
      continue;
    }
    // Content addressing: the bundle id and every blob name are the digest of the bytes.
    const hex = String(json.bundleId).replace('sha256:', '');
    const bundleBytes = fs.readFileSync(path.join(out, 'bundles', hex, 'bundle.json'));
    assert.equal(sha256(bundleBytes), hex, `${mode}: bundle.json is its id`);
    const bundle: unknown = JSON.parse(bundleBytes.toString('utf8'));
    assertEvidenceReviewBundle(bundle);
    assert.equal(evidenceBundleId(bundle), json.bundleId);
    assert.equal(bundle.policy.mode, mode);
    assert.deepEqual(bundle.repo, { name: 'acme/t3app', baseSha: base, headSha: head });
    const blobs = fs.readdirSync(path.join(out, 'blobs/sha256'));
    assert.equal(blobs.length, 3, `${mode}: three stills`);
    for (const blob of blobs)
      assert.equal(sha256(fs.readFileSync(path.join(out, 'blobs/sha256', blob))), blob);
    assert.match(markdown, new RegExp(`\`bundles/${hex}/index\\.html\``, 'u'));
    const html = fs.readFileSync(path.join(out, 'bundles', hex, 'index.html'), 'utf8');
    assert.doesNotMatch(html, /<script/u, `${mode}: the page has no script`);
  }
  assert.equal(fs.existsSync(connections), false, 'No process tried to connect');
  assert.equal(fs.existsSync(env.FARMSLOT_HOME), false, 'No farm state was made');

  // Step 3's body, as the skill assembles it.
  fs.writeFileSync(path.join(repo, '.proof/summary.md'), '## Summary\n\nAdd a todo.\n');
  const assemble = skillCommands('Step 3').find((line) => line.includes('body.md'));
  sh(assemble ?? assert.fail('The skill no longer assembles the body'));
  assert.ok(fs.readFileSync(path.join(repo, '.proof/body.md'), 'utf8').includes('| AC-1 |'));
  assert.equal(sh('git status --porcelain'), '', 'The evidence stays out of the branch');

  // A reader opens each page from disk with JavaScript off: no error, no script, every still.
  const profile = fs.mkdtempSync(path.join(root, 'chrome-'));
  const browser = await startChrome(profile);
  chrome = browser.chrome;
  const views: string[] = [];
  for (const mode of ['stills', 'clips'] as const) {
    const hex = String(modes[mode].json.bundleId).replace('sha256:', '');
    const page = pathToFileURL(path.join(modes[mode].out, 'bundles', hex, 'index.html')).href;
    for (const size of SIZES) {
      assert.deepEqual(
        await readPage(browser.port, page, size, false),
        [],
        `${mode} ${size.width}`,
      );
      views.push(`${mode} ${size.width}x${size.height} js off`);
    }
  }
  console.log(
    JSON.stringify({
      pass: true,
      checkout: 'external, no gateway',
      modes: Object.fromEntries(
        Object.entries(modes).map(([mode, { json }]) => [mode, json.bundleId ?? 'table only']),
      ),
      views,
      seconds: (Date.now() - started) / 1000,
    }),
  );
} finally {
  if (chrome && chrome.exitCode === null) {
    const exited = once(chrome, 'exit');
    chrome.kill();
    await exited;
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
