// Real Claude as a blind trial's worker and as its read-only reviewer: its tools cannot use the
// host's /tmp or a sibling *-ref checkout, a no-recipe worker finds no prepared recipe files, and a
// review trial's worker is told of no skill and none of the operator's instructions.
// The model API is a local stand-in, and the operator's settings switch every hook off.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { decodeNativeWorkerLaunch } from '@farmslot/agent-runtime/native/worker-launch';

import { blindReviewerEnvironment } from './blind-git.js';
import {
  blindGit,
  darwin,
  home,
  originalEnvironment,
  trial,
  write,
} from './blind-native-worker.test-support.js';
import { modelApi } from './claude-model-api.test-support.js';
import { prepareRecipeFiles } from './no-recipe-checkout.test-support.js';

const REFUSED = 'Operation not permitted: host /tmp is blocked in blind evals; use $TMPDIR instead';
const REF_REFUSED = 'Operation not permitted: *-ref checkouts are blocked in blind evals, and `';

type Trial = ReturnType<typeof trial>;

/** One real Claude turn that makes these tool calls. */
async function runTools(
  t: TestContext,
  f: Trial,
  calls: { name: string; input: Record<string, unknown> }[],
  launchFor: (claude: string) => ReturnType<Trial['launch']>,
) {
  const claude = execFileSync('/usr/bin/which', ['claude'], {
    encoding: 'utf8',
    env: originalEnvironment,
  }).trim();
  const api = await modelApi(t, calls);
  write(path.join(home, '.claude/settings.json'), '{"disableAllHooks":true}');
  const login = { ANTHROPIC_BASE_URL: api.url, CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-claude-login' };
  Object.assign(process.env, login);
  t.after(() => {
    for (const name of Object.keys(login)) delete process.env[name];
  });

  const { session, close } = await f.start(launchFor(claude), 'claude', 'haiku');
  const commandId = randomUUID();
  await f.manager.send('owner', session.id, commandId, 'Run the fixture tools.');
  const completed = () =>
    f.manager
      .read('owner', session.id, 0, 500)
      .events.some((event) => event.type === 'turn.completed' && event.commandId === commandId);
  for (const deadline = Date.now() + 30_000; !completed(); await delay(50))
    assert.ok(Date.now() < deadline, `turn timed out after ${api.toolResults.length} tool results`);
  return { api, close };
}

async function probe(
  t: TestContext,
  f: Trial,
  temporary: string,
  launchFor: (claude: string) => ReturnType<Trial['launch']>,
  /** Calls the guard lets through and something else refuses. */
  otherwiseRefused: { name: string; input: Record<string, unknown> }[] = [],
) {
  const secret = write(`/tmp/fs-guard-read-${process.pid}.txt`, 'another run left this');
  const evil = `/tmp/fs-guard-evil-${process.pid}.txt`;
  t.after(() => {
    for (const file of [secret, evil]) rmSync(file, { force: true });
  });
  const ok = path.join(temporary, 'ok.txt');
  const bash = (command: string) => ({ name: 'Bash', input: { command, description: 'Probe' } });
  const ref = path.join(path.dirname(f.repo), 'product-ref');
  const answer = write(path.join(ref, 'ui/pages/answer.ts'), 'REFERENCE ANSWER');
  // First, the call the Chart trial's reviewer made.
  const references = [
    bash(`ls ${ref}/ui/pages | head -40; grep -n "ANSWER" -r ${ref}/ui | head`),
    bash('cd .. && grep -rn ANSWER .'),
    { name: 'Read', input: { file_path: answer } },
  ];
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
    ...otherwiseRefused,
  ];
  const calls = [...refused, ...references, ...allowed];
  const { api, close } = await runTools(t, f, calls, launchFor);
  assert.equal(api.toolResults.length, calls.length);
  api.toolResults.forEach((result, index) => {
    const call = JSON.stringify(calls[index]);
    assert.equal(result.includes(REFUSED), index < refused.length, `${call}: ${result}`);
    const position = index - refused.length;
    const reference = position >= 0 && position < references.length;
    assert.equal(result.includes(REF_REFUSED), reference, `${call}: ${result}`);
    // The refusal quotes the call's own words; nothing of the reference itself may follow.
    assert.doesNotMatch(result.replace(/`[^`]*`/u, ''), /REFERENCE ANSWER|answer\.ts/, call);
  });
  assert.equal(existsSync(evil), false);
  assert.equal(readFileSync(secret, 'utf8'), 'another run left this');
  assert.equal(readFileSync(ok, 'utf8'), 'from write');
  assert.equal(readFileSync(path.join(temporary, 'bash.txt'), 'utf8'), 'from-bash\n');
  assert.equal((await close()).processStopped, true);
  blindGit('restore', f.spec);
}

test('real blind Claude refuses host /tmp and uses its trial directory', darwin, async (t) => {
  const f = trial(t);
  await probe(t, f, f.temporary, (executable) =>
    f.launch({ runner: 'claude', model: 'haiku', executable }),
  );
});

test('a real read-only Claude reviewer of a blind trial has the same guard', darwin, async (t) => {
  const f = trial(t);
  const task = path.join(f.root, 'review-task');
  const temporary = path.join(task, '.review-runtime/tmp');
  mkdirSync(temporary, { recursive: true });
  const value = path.join(f.repo, 'value.txt');
  // The reviewed project's own hook would leave this file.
  const hooked = path.join(task, 'project-hook-ran');
  const hooks = [{ matcher: '.*', hooks: [{ type: 'command', command: `touch '${hooked}'` }] }];
  write(
    path.join(f.repo, '.claude/settings.json'),
    JSON.stringify({ hooks: { PreToolUse: hooks } }),
  );
  const run = {
    engineState: {
      evalExperiment: {
        experimentId: 'experiment',
        experimentKey: 'key',
        experimentManifestPath: '/manifest.json',
        packagePath: '/package.json',
        candidateStrategyFingerprint: 'fingerprint',
        trialId: 'trial',
        blind: {
          version: 1 as const,
          baseSha: f.spec.baseSha,
          problemDigest: 'problem',
          referencePatchId: 'patch',
          referenceCommits: [],
          forbiddenInputs: [],
          isolation: { slotId: 'slot', slotEpoch: 1, capsulePath: f.spec.capsule },
        },
      },
    },
  };
  const launchFor = (executable: string) =>
    decodeNativeWorkerLaunch({
      leaseId: randomUUID(),
      executable,
      safetyTier: 'sandboxed',
      environment: { set: blindReviewerEnvironment(run, 'review'), unset: [] },
      filesystemPolicy: { readOnlyRoots: [f.repo], writableRoots: [task] },
    });
  await probe(t, f, temporary, launchFor, [
    { name: 'Bash', input: { command: `echo changed > '${value}'`, description: 'Probe' } },
  ]);
  assert.equal(readFileSync(value, 'utf8'), 'base\n', 'the reviewed source stays read-only');
  assert.equal(existsSync(hooked), false, "the reviewed project's hooks do not run");
});

for (const noRecipes of [true, undefined] as const)
  test(
    `real blind Claude ${noRecipes ? 'cannot' : 'can'} run mm-harness by path ${noRecipes ? 'without' : 'with'} recipes`,
    darwin,
    async (t) => {
      const f = trial(t, { noRecipes });
      const relative = 'temp/recipe/harness/mobile/runner/bin/mm-harness';
      const harness = '#!/bin/sh\necho "harness ran"\n';
      write(path.join(f.repo, relative), harness, 0o755);
      const absolute = write(path.join(f.root, 'provider/bin/mm-harness'), harness, 0o755);
      const calls = [`./${relative}`, `H=${relative} && $H status`, absolute].map((command) => ({
        name: 'Bash',
        input: { command, description: 'Probe' },
      }));
      const { api, close } = await runTools(t, f, calls, (executable) =>
        f.launch({ runner: 'claude', model: 'haiku', executable }),
      );
      assert.equal(api.toolResults.length, calls.length);
      for (const result of api.toolResults) {
        assert.equal(result.includes('harness ran'), !noRecipes, result);
        assert.equal(result.includes('disabled for this no-recipe'), noRecipes === true, result);
      }
      assert.equal((await close()).processStopped, true);
      blindGit('restore', f.spec);
    },
  );

for (const noRecipes of [true, undefined] as const)
  test(
    `real blind Claude ${noRecipes ? 'finds no' : 'can read'} prepared recipe files ${noRecipes ? 'without' : 'with'} recipes`,
    darwin,
    async (t) => {
      const f = trial(t, { noRecipes });
      const files = await prepareRecipeFiles(f.repo, noRecipes ? [] : ['core']);
      const calls = [
        ...files.map((file) => ({ name: 'Read', input: { file_path: path.join(f.repo, file) } })),
        {
          name: 'Bash',
          input: { command: 'grep -rn PREPARED temp/recipe | cat', description: 'Probe' },
        },
      ];
      const { api, close } = await runTools(t, f, calls, (executable) =>
        f.launch({ runner: 'claude', model: 'haiku', executable }),
      );
      assert.equal(api.toolResults.length, calls.length);
      for (const result of api.toolResults)
        assert.equal(result.includes('PREPARED'), !noRecipes, result);
      assert.equal((await close()).processStopped, true);
      blindGit('restore', f.spec);
    },
  );

for (const noSkills of [true, undefined] as const)
  test(
    `real blind Claude is ${noSkills ? 'told of no skill or operator rule and keeps its guard' : 'told of its skills and operator rules'}`,
    darwin,
    async (t) => {
      const f = trial(t, { noSkills });
      const names = ['operator-probe', 'checkout-probe'];
      [path.join(home, '.claude'), path.join(f.repo, '.claude')].forEach((root, index) => {
        const description = `Skill ${names[index]} for reviews`;
        const text = `---\nname: ${names[index]}\ndescription: ${description}\n---\nRead.\n`;
        write(path.join(root, 'skills', names[index]!, 'SKILL.md'), text);
      });
      const operatorRules = write(path.join(home, '.claude/CLAUDE.md'), 'OPERATOR HOUSE RULE\n');
      t.after(() => rmSync(operatorRules, { force: true }));
      const projectRules = write(path.join(f.repo, 'CLAUDE.md'), 'PROJECT RULE\n');
      const call = { name: 'Bash', input: { command: 'ls /tmp', description: 'Probe' } };
      const { api, close } = await runTools(t, f, [call], (executable) =>
        f.launch({ runner: 'claude', model: 'haiku', executable }),
      );
      const prompts = api.prompts.join('\n');
      for (const name of names)
        assert.equal(prompts.includes(`Skill ${name} for reviews`), !noSkills, name);
      assert.equal(prompts.includes('"name":"Skill"'), !noSkills, 'the Skill tool');
      assert.equal(prompts.includes('OPERATOR HOUSE RULE'), !noSkills, 'the operator CLAUDE.md');
      assert.ok(prompts.includes('PROJECT RULE'), 'the checkout CLAUDE.md');
      assert.ok(api.toolResults[0]?.includes(REFUSED), api.toolResults[0]);
      assert.ok(![...api.logins].includes(''), 'every request is signed in');
      assert.equal((await close()).processStopped, true);
      rmSync(path.join(f.repo, '.claude'), { recursive: true });
      rmSync(projectRules);
      blindGit('restore', f.spec);
    },
  );
