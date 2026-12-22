// Runs the real spawn path against a stand-in `claude` executable; no model is called.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  callClaudeReadOnly,
  claudeReadOnlyArgv,
  ClaudeReadOnlyError,
  readOnlyViolation,
} from './claude-read-only.js';

const INIT = {
  type: 'system',
  subtype: 'init',
  tools: [] as string[],
  mcp_servers: [] as string[],
  apiKeySource: 'none',
  model: 'claude-opus-5-6',
};

async function standIn(t: TestContext, init: object, result: object = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'claude-stand-in-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'claude');
  const answer = { type: 'result', is_error: false, result: 'done', ...result };
  await writeFile(
    file,
    `#!${process.execPath}
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(path.join(dir, 'seen.json'))}, JSON.stringify({
  prompt, args: process.argv.slice(2), files: fs.readdirSync('.'), env: Object.keys(process.env),
}));
console.log(${JSON.stringify(JSON.stringify(init))});
setTimeout(() => {
  fs.writeFileSync(${JSON.stringify(path.join(dir, 'answered'))}, '');
  console.log(${JSON.stringify(JSON.stringify(answer))});
}, 300);
`,
  );
  await chmod(file, 0o755);
  return {
    dir,
    call: () =>
      callClaudeReadOnly({
        model: 'opus',
        prompt: "it's quoted",
        usageRole: 'test',
        timeoutMs: 10_000,
        claudeBin: file,
      }),
  };
}

test('the call sends the prompt on stdin with every tool source off and no paid route', async (t) => {
  const { dir, call } = await standIn(t, INIT);
  const result = await call();
  assert.equal(result.text, 'done');
  assert.equal(result.usage.model, 'claude-opus-5-6', 'the reported model, not the alias');
  const seen = JSON.parse(await readFile(path.join(dir, 'seen.json'), 'utf8'));
  assert.equal(seen.prompt, "it's quoted");
  assert.deepEqual(seen.files, []);
  const value = (flag: string) => seen.args[seen.args.indexOf(flag) + 1];
  assert.equal(value('--tools'), '');
  assert.equal(value('--setting-sources'), '');
  for (const flag of ['-p', '--strict-mcp-config', '--disable-slash-commands'])
    assert.ok(seen.args.includes(flag), flag);
  const argv = claudeReadOnlyArgv('opus');
  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']) {
    assert.equal(argv[argv.indexOf(name) - 1], '-u', name);
    assert.ok(!seen.env.includes(name), name);
  }
});

test('a session that starts with a tool, a server or an API key is stopped before it answers', async (t) => {
  for (const [init, reason] of [
    [{ ...INIT, tools: ['Bash'] }, /1 tools/u],
    [{ ...INIT, mcp_servers: ['slack'] }, /1 mcp_servers/u],
    [{ ...INIT, apiKeySource: 'ANTHROPIC_API_KEY' }, /subscription login/u],
  ] as const) {
    const { dir, call } = await standIn(t, init);
    await assert.rejects(call(), reason);
    assert.equal(existsSync(path.join(dir, 'answered')), false);
  }
  assert.match(readOnlyViolation(undefined) ?? '', /no session start/u);
});

test('an error result fails with a redacted reason, not an answer', async (t) => {
  const result = `usage limit reached in ${homedir()}/private`;
  const { call } = await standIn(t, INIT, { is_error: true, result });
  await assert.rejects(
    call(),
    (error: Error) =>
      error instanceof ClaudeReadOnlyError &&
      /usage limit reached/u.test(error.message) &&
      !error.message.includes(homedir()),
  );
});

test("an error result that matches the operator's deny patterns is withheld", async (t) => {
  const result = `${'x'.repeat(295)} orchid-742`;
  const { dir, call } = await standIn(t, INIT, { is_error: true, result });
  await mkdir(path.join(dir, 'handoff'));
  await writeFile(
    path.join(dir, 'handoff/learning.config.json'),
    JSON.stringify({
      schemaVersion: 1,
      scrub: { extraDenyPatterns: [{ kind: 'codename', pattern: 'orchid-\\d+' }] },
    }),
  );
  const farmslotHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = dir;
  t.after(() => {
    if (farmslotHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = farmslotHome;
  });
  await assert.rejects(call(), /failed \(exit 0\): diagnostic withheld$/u);
});
