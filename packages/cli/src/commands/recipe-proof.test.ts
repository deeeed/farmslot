// ADR-083 canary: a plain Git repository goes from recipe to static page and pull request text
// through the real CLI, in processes that cannot open a connection.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { describe, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertEvidenceReviewBundle } from '@farmslot/protocol';

const CLI = fileURLToPath(new URL('../../bin/farmslot.mjs', import.meta.url));
const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
/** Records and refuses every TCP connection; a local pipe is not a gateway. */
const NO_NETWORK = `import fs from 'node:fs'; import net from 'node:net';
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (options?.path) return connect.apply(this, args);
  fs.appendFileSync(process.env.CONNECTIONS, JSON.stringify(options) + '\\n');
  throw new Error('No network in this test.');
};`;

function repository(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-proof-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'notes');
  const connections = path.join(root, 'connections');
  fs.mkdirSync(repo);
  fs.mkdirSync(path.join(root, 'home'));
  fs.writeFileSync(path.join(root, 'no-network.mjs'), NO_NETWORK);
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(root, 'home'),
    FARMSLOT_HOME: path.join(root, 'farm'),
    CONNECTIONS: connections,
    NODE_OPTIONS: `--import=${path.join(root, 'no-network.mjs')}`,
  };
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        ...args,
      ],
      { cwd: repo, env, encoding: 'utf8' },
    ).trim();
  const write = (name: string, body: string | Buffer) =>
    fs.writeFileSync(path.join(repo, name), body);
  git('init', '-q', '-b', 'main');
  write('greet.mjs', 'console.log("hello");');
  write('page.png', Buffer.from(PIXEL, 'base64'));
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('remote', 'add', 'origin', 'git@github.com:acme/notes.git');
  git('update-ref', 'refs/remotes/origin/main', base);
  git('switch', '-qc', 'feature');
  write('greet.mjs', 'console.log("hello " + process.argv[2]);');
  git('commit', '-qam', 'feature');
  write(
    'proof.recipe.json',
    JSON.stringify({
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      title: 'Greet by name',
      description: 'Greet Ada, then look for a farewell.',
      proofTargets: [
        { id: 'AC-1', claim: 'greet prints the name | it is given', proofMode: 'state' },
        { id: 'AC-2', claim: 'greet says goodbye', proofMode: 'state' },
      ],
      workflow: {
        entry: 'greet',
        nodes: {
          greet: {
            action: 'command',
            cmd: 'node greet.mjs Ada && mkdir -p "$RECIPE_ARTIFACTS_DIR/shots" && cp page.png "$RECIPE_ARTIFACTS_DIR/shots/page.png"',
            intent: 'Greet Ada.',
            next: 'still',
          },
          still: {
            action: 'index_artifacts',
            artifacts: ['shots/page.png'],
            intent: 'Keep the page.',
            next: 'named',
          },
          named: {
            action: 'assert_output',
            source: 'greet',
            contains: 'hello Ada',
            proves: ['AC-1'],
            intent: 'The output names Ada.',
            next: 'farewell',
          },
          farewell: {
            action: 'assert_output',
            source: 'greet',
            contains: 'goodbye',
            proves: ['AC-2'],
            intent: 'The output says goodbye.',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
      },
    }),
  );
  const farmslot = (...args: string[]) =>
    new Promise<{ code: number; json: Record<string, unknown> }>((resolve, reject) => {
      execFile(
        process.execPath,
        [CLI, '--json', ...args],
        { cwd: repo, env, timeout: 30_000 },
        (error, stdout, stderr) => {
          try {
            resolve({ code: Number(error?.code ?? 0), json: JSON.parse(stdout) });
          } catch (cause) {
            reject(new Error(`farmslot ${args.join(' ')}: ${stdout}${stderr}`, { cause }));
          }
        },
      );
    });
  return { root, repo, env, base, connections, git, write, farmslot };
}

const RUN = ['recipe', 'run', 'proof.recipe.json', '--project-root', '.', '--artifacts-dir'];

describe('proof without a gateway', { concurrency: true }, () => {
  test('a recipe becomes a static page and pull request text, and opens no connection', async (t) => {
    const { root, repo, base, connections, git, farmslot } = repository(t);
    const run = await farmslot(...RUN, '.proof/run');
    assert.equal(run.code, 1, 'The missing farewell fails the run');
    const { code, json } = await farmslot(
      ...['recipe', 'bundle', '.proof/run', '--ask', 'Greet by name.', '--out', '.proof/site'],
    );
    assert.equal(code, 0, JSON.stringify(json));

    const site = path.join(repo, '.proof/site');
    const page = fileURLToPath(String(json.reviewUrl));
    const bundle: unknown = JSON.parse(
      fs.readFileSync(path.join(path.dirname(page), 'bundle.json'), 'utf8'),
    );
    assertEvidenceReviewBundle(bundle);
    assert.deepEqual(bundle.repo, {
      name: 'acme/notes',
      baseSha: base,
      headSha: git('rev-parse', 'HEAD'),
    });
    assert.deepEqual(
      bundle.criteria.map(({ id, verdict }) => [id, verdict]),
      [
        ['AC-1', 'proven'],
        ['AC-2', 'failed'],
      ],
    );

    const html = fs.readFileSync(page, 'utf8');
    const links = [...html.matchAll(/(?:src|href|poster)="([^"]*)"/gu)].map((match) => match[1]!);
    const media = links.filter((link) => link !== 'data:,');
    assert.ok(media.length > 0, 'The page shows the still');
    for (const link of media) {
      const file = path.resolve(path.dirname(page), link);
      assert.ok(file.startsWith(fs.realpathSync(site)) && fs.existsSync(file), link);
    }
    assert.doesNotMatch(html, /<script/u);

    const markdown = fs.readFileSync(path.join(site, 'pr-proof.md'), 'utf8');
    assert.equal(json.prMarkdown, path.join(fs.realpathSync(repo), '.proof/site/pr-proof.md'));
    assert.match(markdown, /^❌ The recipe run failed\.$/mu);
    assert.match(markdown, /^\| AC-1 \| greet prints the name \\\| it is given \| ✅ proven \|/mu);
    assert.match(markdown, /^\| AC-2 \| greet says goodbye \| ❌ failed \|/mu);
    const named = /`(bundles\/[0-9a-f]{64}\/index\.html)`/u.exec(markdown)?.[1];
    assert.equal(named && path.join(fs.realpathSync(site), named), page);
    assert.ok(!markdown.includes(root), 'No local path reaches the pull request');

    assert.equal(fs.existsSync(connections), false, 'No process tried to connect');
    assert.equal(fs.existsSync(path.join(root, 'farm')), false, 'No farm state was made');
  });

  test('--evidence off writes the verdict table alone and sends nothing, even with --publish', async (t) => {
    const { root, repo, connections, farmslot } = repository(t);
    await farmslot(...RUN, '.proof/run');
    const folder = await farmslot(
      ...['recipe', 'bundle', '.proof/run', '--ask', 'Greet.', '--out', '.proof/off'],
      ...['--evidence', 'off'],
    );
    assert.equal(folder.code, 0, JSON.stringify(folder.json));
    assert.equal(folder.json.published, false);
    assert.deepEqual(fs.readdirSync(path.join(repo, '.proof/off')), ['pr-proof.md']);
    const markdown = fs.readFileSync(path.join(repo, '.proof/off/pr-proof.md'), 'utf8');
    assert.match(markdown, /^Evidence media is off for this pull request: verdicts only\.$/mu);
    assert.match(markdown, /^\| AC-2 \| greet says goodbye \| ❌ failed \| 1 failed \|$/mu);
    assert.doesNotMatch(markdown, /Evidence page|bundles\//u);
    // Farmslot Drops needs a gateway; mode off never asks for one.
    const sent = await farmslot(
      ...['recipe', 'bundle', '.proof/run', '--ask', 'Greet.', '--publish', '--evidence', 'off'],
    );
    assert.equal(sent.code, 0, JSON.stringify(sent.json));
    assert.equal(sent.json.prSummary, markdown.trimEnd());
    // A folder that still holds an earlier page would be shared with the media off turned away.
    fs.mkdirSync(path.join(repo, '.proof/reused/bundles'), { recursive: true });
    const reused = await farmslot(
      ...['recipe', 'bundle', '.proof/run', '--ask', 'Greet.', '--out', '.proof/reused'],
      ...['--evidence', 'off'],
    );
    assert.equal(reused.code, 1);
    assert.match(String((reused.json.error as { message: string }).message), /empty folder/u);
    assert.equal(fs.existsSync(connections), false, 'No process tried to connect');
    assert.equal(fs.existsSync(path.join(root, 'farm')), false, 'No farm state was made');
  });

  test('the connection guard sees a command that does need a gateway', async (t) => {
    const { connections, farmslot } = repository(t);
    assert.notEqual((await farmslot('fleet', 'status')).code, 0);
    assert.equal(fs.existsSync(connections), true);
  });

  test('a run over uncommitted changes proves no commit', async (t) => {
    const { write, farmslot } = repository(t);
    write('greet.mjs', 'console.log("hello Ada, goodbye");');
    assert.equal((await farmslot(...RUN, '.proof/run')).code, 0);
    const { code, json } = await farmslot(
      ...['recipe', 'bundle', '.proof/run', '--ask', 'Greet.', '--out', '.proof/site'],
    );
    assert.equal(code, 1);
    assert.equal((json.error as { code: string }).code, 'EVIDENCE_SOURCE_DIRTY');
  });

  test('recipe view serves the run folder', async (t) => {
    const { repo, env, connections, farmslot } = repository(t);
    await farmslot(...RUN, '.proof/run');
    const view = spawn(process.execPath, [CLI, '--json', 'recipe', 'view', '.proof/run'], {
      cwd: repo,
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = once(view, 'exit');
    try {
      let text = '';
      for await (const line of createInterface({ input: view.stdout })) {
        text += line;
        if (line === '}' || line.endsWith('"}')) break;
      }
      const { url } = JSON.parse(text) as { url: string };
      const response = await fetch(url);
      assert.equal(response.status, 200);
      assert.match(await response.text(), /Greet by name/u);
      assert.equal(fs.existsSync(connections), false);
    } finally {
      view.kill('SIGTERM');
      await exited;
    }
  });
});
