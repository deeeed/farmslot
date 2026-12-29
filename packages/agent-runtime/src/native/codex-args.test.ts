import assert from 'node:assert/strict';
import test from 'node:test';

import { buildCodexAppServerArgs, codexShellEnvironmentPolicy } from './codex-args.js';

test('codexShellEnvironmentPolicy allows non-secret workflow vars, strips secret-like/invalid names, and sets ZDOTDIR', () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
  let policy = '';
  try {
    policy = codexShellEnvironmentPolicy([
      'FARMSLOT_SIGNAL_ATTEMPT_ID',
      'FARMSLOT_REVIEW_SUPPORT',
      'DISABLE_OMX',
      'DISABLE_OMC',
      'GH_TOKEN',
      'API_KEY',
      'MY_SECRET',
      'DB_PASSWORD',
      'AWS_CREDENTIAL_FILE',
      'BAD-NAME',
      'STAR_*',
    ]);
  } finally {
    console.warn = originalWarn;
  }

  assert.match(policy, /^shell_environment_policy=\{inherit="all",exclude=\[\],include_only=\[/);
  assert.match(policy, /set=\{ZDOTDIR="\/var\/empty"\}\}$/);
  assert(policy.includes('"FARMSLOT_SIGNAL_ATTEMPT_ID"'));
  assert(policy.includes('"FARMSLOT_REVIEW_SUPPORT"'));
  assert(policy.includes('"DISABLE_OMX"'));
  assert(policy.includes('"DISABLE_OMC"'));
  assert(policy.includes('"PATH"'));
  assert(policy.includes('"ZDOTDIR"'));

  for (const forbidden of [
    'GH_TOKEN',
    'API_KEY',
    'MY_SECRET',
    'DB_PASSWORD',
    'AWS_CREDENTIAL_FILE',
    'BAD-NAME',
    'STAR_*',
  ]) {
    assert(!policy.includes(`"${forbidden}"`), `expected ${forbidden} to be stripped`);
  }
  assert.equal(warnings.length, 1);
  assert(warnings[0].includes('GH_TOKEN'));
});

test('buildCodexAppServerArgs includes shell_environment_policy only when filesystemPolicy is set', () => {
  const withoutPolicy = buildCodexAppServerArgs({
    cwd: '/tmp/repo',
    shellEnvironmentNames: ['FARMSLOT_SIGNAL_ATTEMPT_ID'],
  });
  assert.deepEqual(withoutPolicy, ['app-server']);

  const withPolicy = buildCodexAppServerArgs({
    cwd: '/tmp/repo',
    filesystemPolicy: {
      readOnlyRoots: ['/tmp/repo'],
      writableRoots: ['/tmp/task'],
    },
    shellEnvironmentNames: ['FARMSLOT_SIGNAL_ATTEMPT_ID', 'CUSTOM_SUPPORT_VAR', 'GH_TOKEN'],
    modelQuestions: 'off',
  });
  assert.equal(withPolicy[withPolicy.length - 1], 'app-server');
  assert(withPolicy.includes('features.hooks=false'));
  assert(withPolicy.some((arg) => arg.includes('trust_level="untrusted"')));
  const envPolicyArg = withPolicy.find((arg) => arg.startsWith('shell_environment_policy='));
  assert(envPolicyArg, 'expected shell_environment_policy config arg');
  assert(envPolicyArg.includes('"FARMSLOT_SIGNAL_ATTEMPT_ID"'));
  assert(envPolicyArg.includes('"CUSTOM_SUPPORT_VAR"'));
  assert(!envPolicyArg.includes('"GH_TOKEN"'));
  assert(envPolicyArg.includes('set={ZDOTDIR="/var/empty"}'));
});

test('Codex lists no skills in a blind review trial only', () => {
  const args = (env: NodeJS.ProcessEnv) => buildCodexAppServerArgs({ cwd: '/slot', env });
  assert.deepEqual(args({}), ['app-server']);
  assert.deepEqual(args({ FARMSLOT_BLIND_NO_SKILLS: '1' }), [
    '--config',
    'skills.include_instructions=false',
    'app-server',
  ]);
});
