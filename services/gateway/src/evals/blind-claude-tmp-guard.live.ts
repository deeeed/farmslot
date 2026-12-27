// Real Claude as a native worker in a real blind capsule: its tools cannot use the host's /tmp.
// The model API is a local stand-in, and the operator's settings switch every hook off.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  blindGit,
  darwin,
  home,
  originalEnvironment,
  trial,
  write,
} from './blind-native-worker.test-support.js';
import { modelApi } from './claude-model-api.test-support.js';

const REFUSED = 'Operation not permitted: host /tmp is blocked in blind evals; use $TMPDIR instead';

test('real blind Claude refuses host /tmp and uses its trial directory', darwin, async (t) => {
  const claude = execFileSync('/usr/bin/which', ['claude'], {
    encoding: 'utf8',
    env: originalEnvironment,
  }).trim();
  const f = trial(t);
  const secret = write(`/tmp/fs-guard-read-${process.pid}.txt`, 'another run left this');
  const evil = `/tmp/fs-guard-evil-${process.pid}.txt`;
  t.after(() => {
    for (const file of [secret, evil]) rmSync(file, { force: true });
  });
  const ok = path.join(f.temporary, 'ok.txt');
  const bash = (command: string) => ({ name: 'Bash', input: { command, description: 'Probe' } });
  const refused = [
    { name: 'Read', input: { file_path: secret } },
    { name: 'Read', input: { file_path: `/private${secret}` } },
    { name: 'Write', input: { file_path: evil, content: 'x' } },
    { name: 'Edit', input: { file_path: secret, old_string: 'another', new_string: 'x' } },
    bash(`echo x > ${evil}`),
    bash(`cat ${secret}`),
  ];
  const allowed = [
    { name: 'Write', input: { file_path: ok, content: 'from write' } },
    { name: 'Read', input: { file_path: ok } },
    bash('cat "$TMPDIR/ok.txt" && echo from-bash > "$TMPDIR/bash.txt"'),
  ];
  const api = await modelApi(t, [...refused, ...allowed]);
  write(path.join(home, '.claude/settings.json'), '{"disableAllHooks":true}');
  const login = { ANTHROPIC_BASE_URL: api.url, CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-claude-login' };
  Object.assign(process.env, login);
  t.after(() => {
    for (const name of Object.keys(login)) delete process.env[name];
  });

  const launch = f.launch({ runner: 'claude', model: 'haiku', executable: claude });
  const { session, close } = await f.start(launch, 'claude', 'haiku');
  const commandId = randomUUID();
  await f.manager.send('owner', session.id, commandId, 'Run the fixture tools.');
  const completed = () =>
    f.manager
      .read('owner', session.id, 0, 500)
      .events.some((event) => event.type === 'turn.completed' && event.commandId === commandId);
  for (const deadline = Date.now() + 30_000; !completed(); await delay(50))
    assert.ok(Date.now() < deadline, `turn timed out after ${api.toolResults.length} tool results`);

  assert.equal(api.toolResults.length, refused.length + allowed.length);
  api.toolResults.forEach((result, index) => {
    const call = JSON.stringify([...refused, ...allowed][index]);
    assert.equal(result.includes(REFUSED), index < refused.length, `${call}: ${result}`);
  });
  assert.equal(existsSync(evil), false);
  assert.equal(readFileSync(secret, 'utf8'), 'another run left this');
  assert.equal(readFileSync(ok, 'utf8'), 'from write');
  assert.equal(readFileSync(path.join(f.temporary, 'bash.txt'), 'utf8'), 'from-bash\n');
  assert.equal((await close()).processStopped, true);
  blindGit('restore', f.spec);
});
