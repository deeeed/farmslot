import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { claudeNativeAdapter } from './claude.js';
import { claudeBlindGuardArgs, claudePolicyArgs } from './claude-headless.js';
import type { NativeAdapterOptions, NativeAdapterSession } from './types.js';

const fixture = `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync('launch.json', JSON.stringify({
 argv: process.argv.slice(2),
 background: process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS,
 mcpBackground: process.env.CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND,
 preserved: process.env.SYNTHETIC_LAUNCH_VALUE,
}));
const flag = process.argv.includes('--resume') ? '--resume' : '--session-id';
const session_id = process.argv[process.argv.indexOf(flag) + 1];
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.type === 'control_request') send({type:'control_response',response:{request_id:m.request_id,subtype:'success',response:{}}});
 if (m.type === 'user') {
  send({...m,session_id});
  send({type:'result',session_id,subtype:'success',is_error:false});
 }
});
`;

const GUARD = "/work/it's a capsule/boundary/claude-tmp-guard.mjs";

function checkGuard(settings: {
  disableAllHooks: boolean;
  hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
}) {
  assert.equal(settings.disableAllHooks, false, 'an operator switch cannot skip the guard');
  const guarded = settings.hooks.PreToolUse[0]!;
  for (const tool of [
    'Bash',
    'Read',
    'Write',
    'Edit',
    'Glob',
    'Grep',
    'NotebookEdit',
    'WebSearch',
    'WebFetch',
    'mcp__fs__write_file',
  ])
    assert.match(tool, new RegExp(`^(?:${guarded.matcher})$`, 'u'));
  assert.deepEqual(
    execFileSync('/bin/sh', ['-c', `printf '%s\\n' ${guarded.hooks[0]!.command}`], {
      encoding: 'utf8',
    }).split('\n'),
    [process.execPath, GUARD, ''],
  );
}

test('Claude outside a guarded blind trial gets no settings of ours', () => {
  assert.deepEqual(claudeBlindGuardArgs({ PATH: '/usr/bin' }), []);
});

test('a blind review trial loads no skills or operator instructions and keeps its one guarded settings value', () => {
  const env = { FARMSLOT_BLIND_CLAUDE_GUARD: GUARD, HOME: '/op', CLAUDE_CONFIG_DIR: '/op/account' };
  const reviewArgs = ['--setting-sources', 'user', '--settings', '{"disableAllHooks":true}'];
  for (const filesystemPolicy of [undefined, { readOnlyRoots: ['/s'], writableRoots: ['/t'] }]) {
    const other = claudePolicyArgs({ env, filesystemPolicy }, reviewArgs);
    assert.ok(!other.includes('--disable-slash-commands'));
    const review = claudePolicyArgs(
      { env: { ...env, FARMSLOT_BLIND_NO_SKILLS: '1' }, filesystemPolicy },
      reviewArgs,
    );
    // The last `--setting-sources` applies, and it never names the operator's own.
    assert.equal(
      review[review.lastIndexOf('--setting-sources') + 1],
      filesystemPolicy ? '' : 'project',
    );
    assert.equal(review.filter((arg) => arg === '--settings').length, 1);
    const { claudeMdExcludes, ...settings } = JSON.parse(review[review.indexOf('--settings') + 1]!);
    // A checkout below the home directory finds the operator's file as a parent directory's.
    assert.deepEqual(claudeMdExcludes, [
      '/op/.claude/CLAUDE.md',
      '/op/.claude/rules/**',
      '/op/account/CLAUDE.md',
      '/op/account/rules/**',
    ]);
    checkGuard(settings);
    assert.deepEqual(settings, JSON.parse(other[other.indexOf('--settings') + 1]!));
  }
});

const paths: [string, Partial<NativeAdapterOptions>][] = [
  ['worker', {}],
  ['reviewer', { filesystemPolicy: { readOnlyRoots: ['/source'], writableRoots: ['/task'] } }],
  ['resume', { resumeSessionId: randomUUID() }],
];
for (const [name, options] of paths) {
  for (const modelQuestions of [undefined, 'off'] as const) {
    test(`headless Claude ${name} forbids background work with questions ${modelQuestions ?? 'on'}`, async (t) => {
      const cwd = await mkdtemp(join(tmpdir(), 'claude-headless-'));
      const executable = join(cwd, 'runner');
      await writeFile(executable, fixture, { mode: 0o700 });
      let session: NativeAdapterSession | undefined;
      t.after(async () => {
        await session?.close();
        await rm(cwd, { recursive: true, force: true });
      });
      const completed = new Set<string>();
      session = await claudeNativeAdapter.start(
        {
          cwd,
          executable,
          ...options,
          modelQuestions,
          env: {
            ...process.env,
            CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0',
            CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND: '0',
            SYNTHETIC_LAUNCH_VALUE: 'kept',
            FARMSLOT_BLIND_CLAUDE_GUARD: GUARD,
          },
        },
        (event) => {
          if (event.type === 'turn.completed' && event.commandId) completed.add(event.commandId);
        },
      );
      const launch = JSON.parse(await readFile(join(cwd, 'launch.json'), 'utf8'));
      assert.equal(
        launch.background,
        '1',
        'profile/project values cannot reenable background work',
      );
      assert.equal(launch.preserved, 'kept');
      assert.equal(launch.mcpBackground, '1');
      const argv: string[] = launch.argv;
      assert(argv.includes('--print'));
      assert.equal(argv.filter((arg) => arg === '--settings').length, 1);
      const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]!);
      checkGuard(settings);
      // A blind reviewer still skips the reviewed project's settings.
      const sources = argv.indexOf('--setting-sources');
      assert.equal(sources < 0 ? undefined : argv[sources + 1], options.filesystemPolicy && 'user');
      assert.equal(argv.filter((arg) => arg === '--disallowedTools').length, 1);
      const tools = argv.slice(
        argv.indexOf('--disallowedTools') + 1,
        argv.indexOf(options.resumeSessionId ? '--resume' : '--session-id'),
      );
      assert.deepEqual(
        tools,
        modelQuestions === 'off' ? ['Monitor', 'AskUserQuestion'] : ['Monitor'],
      );
      if (options.resumeSessionId)
        assert.equal(argv[argv.indexOf('--resume') + 1], options.resumeSessionId);
      for (const command of ['work', 'completion']) {
        await session.send('Synthetic turn', command);
        const deadline = Date.now() + 5000;
        while (!completed.has(command)) {
          assert(Date.now() < deadline, 'Turn must complete through the native protocol');
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    });
  }
}
