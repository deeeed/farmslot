// Real stock Pi in a blind capsule, with a local provider that rejects NUL in tool messages.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { shSingleQuote as q } from '../../../../scripts/lib/shell-quote.mjs';
import { buildPiLaunch } from '../runners/launch-command.js';

import { withBlindTrialBoundary } from './blind-git.js';
import { prepareRecipeFiles } from './no-recipe-checkout.test-support.js';

// Pi replaces only the inner shell, so a timeout must reap the whole process group.
const groups = new Set<number>();
function reap(pid: number) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    // ESRCH: the group already exited.
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  groups.delete(pid);
}

async function runGroup(command: string, options: { cwd: string; env: NodeJS.ProcessEnv }) {
  const child = spawn('/bin/sh', ['-c', command], { ...options, detached: true });
  const pid = child.pid!;
  groups.add(pid);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const timer = setTimeout(() => reap(pid), 15_000);
  try {
    const [code, signal] = await once(child, 'close');
    assert.equal(code, 0, `exit ${code} ${signal}: ${stderr}`);
    return { stdout, stderr };
  } finally {
    clearTimeout(timer);
    reap(pid);
  }
}

test(
  'blind stock Pi runs with its trial home and provider-safe tool output',
  {
    skip: process.platform !== 'darwin',
    timeout: 60_000,
  },
  async (t) => {
    const pi = execFileSync('/usr/bin/which', ['pi'], { encoding: 'utf8' }).trim();
    const home = realpathSync(mkdtempSync(path.join(os.homedir(), '.blind-pi-runtime-')));
    const env = { PATH: process.env.PATH, HOME: home };
    const repo = path.join(home, 'repo');
    const capsule = path.join(home, '.farmslot-blind-evals/fixture/run');
    const boundary = path.join(capsule, 'boundary');
    const temporary = path.join(boundary, 'tmp');
    t.after(() => {
      // Cancellation skips runGroup's finally; reap Pi before deleting its fixture.
      for (const pid of groups) reap(pid);
      if (existsSync(temporary)) rmSync(realpathSync(temporary), { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    });
    const operator = path.join(home, '.pi/agent');
    mkdirSync(repo);
    mkdirSync(capsule, { recursive: true });
    mkdirSync(path.join(operator, 'bin'), { recursive: true });
    writeFileSync(path.join(operator, 'bin/fd'), '#!/bin/sh\necho "fd 10.2.0"\n', { mode: 0o755 });
    writeFileSync(path.join(capsule, 'state.json'), '{"originalIsDirectory":true}');

    const replies: string[] = [];
    const requestTools: string[] = [];
    const bodies: string[] = [];
    const sanitizeCall = {
      name: 'bash',
      arguments: {
        command: "printf 'tool output before a NUL byte: \\000 followed by readable text\\n'",
      },
    };
    let toolCall: { name: string; arguments: Record<string, string> } = sanitizeCall;
    const server = createServer(async (request, response) => {
      if (request.url?.endsWith('/models')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [] }));
        return;
      }
      let body = '';
      for await (const chunk of request) body += chunk;
      bodies.push(body);
      const { messages, tools } = JSON.parse(body);
      for (const tool of tools ?? []) requestTools.push(tool.function?.name);
      const toolMessage = messages.find((message: { role: string }) => message.role === 'tool');
      if (toolMessage) {
        replies.push(toolMessage.content);
        if (toolMessage.content.includes('\0')) {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'Null characters are not allowed' } }));
          return;
        }
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = toolMessage
        ? { content: 'fixture-turn-complete' }
        : {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'fixture-bash',
                type: 'function',
                function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) },
              },
            ],
          };
      for (const choice of [
        { index: 0, delta, finish_reason: null },
        { index: 0, delta: {}, finish_reason: toolMessage ? 'stop' : 'tool_calls' },
      ]) {
        const chunk = {
          id: 'fixture',
          object: 'chat.completion.chunk',
          created: 0,
          model: 'fixture',
          choices: [choice],
        };
        response.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      response.end('data: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    writeFileSync(
      path.join(operator, 'models.json'),
      JSON.stringify({
        providers: {
          router: {
            baseUrl,
            api: 'openai-completions',
            models: [{ id: 'fixture', name: 'Fixture' }],
          },
        },
      }),
    );
    const prepare = (target: string, prepareEnv: NodeJS.ProcessEnv, noRecipes = false) =>
      execFileSync(
        'python3',
        [
          '-I',
          '-c',
          `import pathlib, runpy, sys
blind = runpy.run_path(sys.argv[1], run_name='fixture')
blind['prepare_boundary']({'repo': sys.argv[2], 'noRecipes': sys.argv[4] == 'true'}, pathlib.Path(sys.argv[3]))`,
          fileURLToPath(new URL('./blind-git.py', import.meta.url)),
          repo,
          target,
          String(noRecipes),
        ],
        { env: prepareEnv, timeout: 10_000 },
      );
    prepare(capsule, env);
    const worker = (command: string, names: string[] = []) =>
      withBlindTrialBoundary(command, { capsule, baseSha: 'a'.repeat(40) }, names);
    const piHome = realpathSync(path.join(boundary, 'pi-agent'));

    await t.test('the trial Pi home and the capsule stand-ins provide the tools', () => {
      assert.ok(path.relative(repo, piHome).startsWith('../'));
      assert.ok(path.relative(repo, boundary).startsWith('../'));
      const output = execFileSync(
        '/bin/sh',
        ['-c', worker('"$PI_CODING_AGENT_DIR/bin/fd" --version && ps -o pid= -p $$')],
        { cwd: repo, env, encoding: 'utf8', timeout: 5_000 },
      );
      assert.match(output, /^fd 10\.2\.0\n\s*\d+\s*$/u);
    });

    await t.test('a configured Pi home is kept', (st) => {
      const other = path.join(home, '.farmslot-blind-evals/fixture/configured');
      const otherTemporary = path.join(other, 'boundary/tmp');
      st.after(() => {
        if (existsSync(otherTemporary)) rmSync(realpathSync(otherTemporary), { recursive: true });
      });
      const configured = path.join(home, 'pool-pi-home');
      mkdirSync(path.join(configured, 'bin'), { recursive: true });
      writeFileSync(path.join(configured, 'bin/fd'), '#!/bin/sh\necho "fd configured"\n', {
        mode: 0o755,
      });
      mkdirSync(other, { recursive: true });
      writeFileSync(path.join(other, 'state.json'), '{"originalIsDirectory":true}');
      const configuredEnv = { ...env, PI_CODING_AGENT_DIR: configured };
      prepare(other, configuredEnv);
      const named = spawnSync(
        '/bin/sh',
        [
          '-c',
          withBlindTrialBoundary('"$PI_CODING_AGENT_DIR/bin/fd"', {
            capsule: other,
            baseSha: 'a'.repeat(40),
          }),
        ],
        { cwd: repo, env: configuredEnv, encoding: 'utf8', timeout: 5_000 },
      );
      assert.equal(named.stdout, 'fd configured\n', named.stderr);
    });

    const installer = fileURLToPath(
      new URL('../../../../scripts/install-runner-observability.mjs', import.meta.url),
    );
    execFileSync(process.execPath, [installer, '--runner', 'pi', '--repo', repo], {
      env,
      timeout: 5_000,
    });
    for (const profile of ['pi-stock', 'pi-farmslot-v1']) {
      await t.test(
        `${profile} sanitizes the persisted result and the next provider request`,
        async () => {
          replies.length = 0;
          requestTools.length = 0;
          toolCall = sanitizeCall;
          const session = path.join(piHome, `${profile}.jsonl`);
          const launch = buildPiLaunch({
            binary: `exec ${q(pi)}`,
            model: 'router/fixture',
            repo,
            harnessProfileId: profile,
            blind: true,
          });
          const providerEnv = {
            FARMSLOT_PI_OLLAMA: '0',
            FARMSLOT_PI_ROUTER_URL: baseUrl,
            FARMSLOT_PI_ROUTER_KEY: 'fixture-only',
          };
          const { stdout, stderr } = await runGroup(
            worker(
              `${launch} --session ${q(session)} --offline --print 'Run the fixture tool.' </dev/null`,
              Object.keys(providerEnv),
            ),
            { cwd: repo, env: { ...env, ...providerEnv } },
          );
          const expected = 'tool output before a NUL byte: \\x00 followed by readable text';
          assert.match(stdout, /fixture-turn-complete/u, stderr);
          assert.equal(replies.length, 1);
          assert.ok(replies[0]?.includes(expected), JSON.stringify(replies));
          assert.doesNotMatch(replies[0]!, /\0/u);
          const results = readFileSync(session, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
            .filter((entry) => entry.message?.role === 'toolResult');
          assert.equal(results.length, 1);
          assert.ok(results[0].message.content[0].text.includes(expected));
          assert.doesNotMatch(results[0].message.content[0].text, /\0/u);
          // Only the installed enhanced extension registers this tool; a broken import drops it.
          assert.equal(
            requestTools.includes('farmslot_task_status'),
            profile === 'pi-farmslot-v1',
            JSON.stringify(requestTools),
          );
        },
      );
    }

    // No profile finds the guard in the trial's Pi home; a profile turns that discovery off.
    for (const harnessProfileId of [undefined, 'pi-stock', 'pi-farmslot-v1']) {
      await t.test(
        `${harnessProfileId ?? 'default'} Pi refuses host /tmp and references`,
        async () => {
          const evil = `/tmp/fs-guard-evil-${process.pid}.txt`;
          t.after(() => rmSync(evil, { force: true }));
          const launch = buildPiLaunch({
            binary: `exec ${q(pi)}`,
            model: 'router/fixture',
            repo,
            harnessProfileId,
            blind: Boolean(harnessProfileId),
          });
          const providerEnv = {
            FARMSLOT_PI_OLLAMA: '0',
            FARMSLOT_PI_ROUTER_URL: baseUrl,
            FARMSLOT_PI_ROUTER_KEY: 'fixture-only',
          };
          const call = async (name: string, args: Record<string, string>) => {
            toolCall = { name, arguments: args };
            replies.length = 0;
            await runGroup(
              worker(
                `${launch} --no-session --offline --print 'Run the fixture tool.' </dev/null`,
                Object.keys(providerEnv),
              ),
              { cwd: repo, env: { ...env, ...providerEnv } },
            );
            assert.equal(replies.length, 1);
            return replies[0]!;
          };
          const ok = path.join(realpathSync(temporary), 'ok.txt');
          const [write, bash] = [
            await call('write', { path: evil, content: 'x' }),
            await call('bash', { command: `echo x > ${evil}` }),
          ];
          for (const reply of [write, bash])
            assert.match(reply, /Operation not permitted: host \/tmp is blocked in blind evals/u);
          assert.equal(existsSync(evil), false);
          await call('bash', { command: 'echo bash > "$TMPDIR/ok.txt"' });
          assert.equal(readFileSync(ok, 'utf8'), 'bash\n');
          await call('write', { path: ok, content: 'write' });
          assert.equal(readFileSync(ok, 'utf8'), 'write');

          const ref = path.join(path.dirname(repo), 'product-ref');
          const answer = path.join(ref, 'ui/answer.ts');
          mkdirSync(path.dirname(answer), { recursive: true });
          writeFileSync(answer, 'REFERENCE ANSWER');
          for (const reply of [
            await call('bash', { command: `ls ${ref}/ui; grep -n "ANSWER" -r ${ref}/ui | head` }),
            await call('bash', { command: 'cat ../product-ref/ui/answer.ts' }),
            await call('read', { path: answer }),
          ]) {
            assert.match(reply, /\*-ref checkouts are blocked in blind evals/u);
            assert.doesNotMatch(reply, /REFERENCE ANSWER/u);
          }
        },
      );
    }

    // As on a host whose home directory holds the operator's AGENTS.md and the slot checkouts.
    writeFileSync(path.join(home, 'AGENTS.md'), 'OPERATOR PARENT RULE\n');
    writeFileSync(path.join(repo, 'AGENTS.md'), 'CHECKOUT RULE\n');
    for (const harnessProfileId of [undefined, 'pi-stock', 'pi-farmslot-v1'])
      await t.test(
        `${harnessProfileId ?? 'default'} Pi reads the checkout AGENTS.md and no parent's`,
        async () => {
          toolCall = sanitizeCall;
          bodies.length = 0;
          const launch = buildPiLaunch({
            binary: `exec ${q(pi)}`,
            model: 'router/fixture',
            repo,
            harnessProfileId,
            blind: true,
          });
          const providerEnv = {
            FARMSLOT_PI_OLLAMA: '0',
            FARMSLOT_PI_ROUTER_URL: baseUrl,
            FARMSLOT_PI_ROUTER_KEY: 'fixture-only',
          };
          await runGroup(
            worker(
              `${launch} --no-session --offline --print 'Run the fixture tool.' </dev/null`,
              Object.keys(providerEnv),
            ),
            { cwd: repo, env: { ...env, ...providerEnv } },
          );
          // The first request and the one after the tool result.
          assert.equal(bodies.length, 2);
          for (const body of bodies) {
            assert.ok(body.includes('CHECKOUT RULE'), 'the checkout AGENTS.md');
            assert.ok(!body.includes('OPERATOR PARENT RULE'), 'the parent AGENTS.md');
          }
        },
      );

    const relative = 'temp/recipe/harness/mobile/runner/bin/mm-harness';
    const absolute = path.join(home, 'provider/bin/mm-harness');
    for (const file of [path.join(repo, relative), absolute]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, '#!/bin/sh\necho "harness ran"\n', { mode: 0o755 });
    }
    for (const noRecipes of [false, true])
      await t.test(
        `Pi ${noRecipes ? 'cannot' : 'can'} run mm-harness by path ${noRecipes ? 'without' : 'with'} recipes`,
        async () => {
          prepare(capsule, env, noRecipes);
          const launch = buildPiLaunch({
            binary: `exec ${q(pi)}`,
            model: 'router/fixture',
            repo,
            harnessProfileId: 'pi-stock',
            blind: true,
          });
          const providerEnv = {
            FARMSLOT_PI_OLLAMA: '0',
            FARMSLOT_PI_ROUTER_URL: baseUrl,
            FARMSLOT_PI_ROUTER_KEY: 'fixture-only',
          };
          for (const command of [`./${relative}`, `H=${relative} && $H status`, absolute]) {
            toolCall = { name: 'bash', arguments: { command } };
            replies.length = 0;
            await runGroup(
              worker(
                `${launch} --no-session --offline --print 'Run the fixture tool.' </dev/null`,
                Object.keys(providerEnv),
              ),
              { cwd: repo, env: { ...env, ...providerEnv } },
            );
            assert.equal(replies.length, 1);
            assert.equal(replies[0]!.includes('harness ran'), !noRecipes, replies[0]);
            assert.equal(replies[0]!.includes('disabled for this no-recipe'), noRecipes);
          }
          for (const file of await prepareRecipeFiles(repo, noRecipes ? [] : ['core'])) {
            toolCall = { name: 'read', arguments: { path: file } };
            replies.length = 0;
            await runGroup(
              worker(
                `${launch} --no-session --offline --print 'Run the fixture tool.' </dev/null`,
                Object.keys(providerEnv),
              ),
              { cwd: repo, env: { ...env, ...providerEnv } },
            );
            assert.equal(replies.length, 1);
            assert.equal(replies[0]!.includes('PREPARED'), !noRecipes, replies[0]);
          }
        },
      );
  },
);
