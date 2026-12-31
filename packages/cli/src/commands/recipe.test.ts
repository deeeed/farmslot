import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { Command, CommanderError } from 'commander';

import { shellQuote } from '@farmslot/recipe-cli/harness';

import { CLI_HANG_MS, fixtureHarness } from '../../test/helpers/project-doctor.js';
import {
  callFixture,
  callPublic,
  driver,
  packageRoot,
  publicCall,
  runFixture,
  standaloneRun,
} from '../../test/helpers/recipe-command.js';

import { registerDoctorCommand } from './doctor.js';
import { registerRecipeCommand } from './recipe.js';
import { projectRecipeHostOptions } from './recipe-project.js';

test('recipe commands resolve registry and pool from the selected root before the workspace', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-registry-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const selected = path.join(root, 'selected');
  const workspace = path.join(root, 'workspace');
  const configured = path.join(root, 'configured-projects');
  const explicit = path.join(root, 'explicit-projects');
  for (const directory of [
    path.join(selected, 'projects'),
    path.join(workspace, 'farmslot/projects'),
    configured,
    explicit,
  ]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  const keys = [
    'FARMSLOT_ROOT',
    'FARMSLOT_WORKSPACE',
    'FARMSLOT_POOL_DIR',
    'FARMSLOT_PROJECTS_DIR',
  ] as const;
  const previous = keys.map((key) => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.FARMSLOT_ROOT = selected;
  process.env.FARMSLOT_WORKSPACE = workspace;
  delete process.env.FARMSLOT_POOL_DIR;
  delete process.env.FARMSLOT_PROJECTS_DIR;
  for (const command of ['actions', 'doctor']) {
    const resolved = await projectRecipeHostOptions(command, undefined, {});
    assert.equal(resolved.projectsDir, path.join(selected, 'projects'));
    assert.equal(resolved.slotPoolDir, path.join(selected, 'pool'));
    process.env.FARMSLOT_PROJECTS_DIR = path.relative(process.cwd(), configured);
    const environment = await projectRecipeHostOptions(command, undefined, {});
    assert.equal(environment.projectsDir, configured);
    const override = await projectRecipeHostOptions(command, undefined, { projectsDir: explicit });
    assert.equal(override.projectsDir, explicit);
    process.env.FARMSLOT_PROJECTS_DIR = '  ';
    const empty = await projectRecipeHostOptions(command, undefined, {});
    assert.equal(empty.projectsDir, path.join(selected, 'projects'));
  }
  process.env.FARMSLOT_ROOT = '  ';
  const fallback = await projectRecipeHostOptions('actions', undefined, {});
  assert.equal(fallback.projectsDir, path.join(workspace, 'farmslot/projects'));
  assert.equal(fallback.slotPoolDir, path.join(workspace, 'farmslot/pool'));
});

function discovery(t: TestContext, flags: string[]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-actions-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(root, 'project.json'),
    JSON.stringify({
      name: 'example',
      recipe: { adapter: 'headless', provider: { module: 'provider.mjs' } },
    }),
  );
  fs.writeFileSync(path.join(root, 'provider.mjs'), "throw new Error('unapproved import');");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, FARMSLOT_HOME: root };
  for (const name of [
    'FARMSLOT_ROOT',
    'FARMSLOT_POOL_DIR',
    'FARMSLOT_WORKSPACE',
    'RECIPE_RUNTIME_CONTEXT',
    'RECIPE_RUNTIME_DIR',
    'RECIPE_LIBRARY_PATH',
  ])
    delete env[name];
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      driver,
      '--',
      '--json',
      'recipe',
      'actions',
      '--target',
      root,
      ...flags,
    ],
    {
      cwd: packageRoot,
      env: { ...env, TSX_TSCONFIG_PATH: path.join(packageRoot, 'tsconfig.json') },
      encoding: 'utf8',
      timeout: CLI_HANG_MS,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(fs.existsSync(path.join(root, '.agent')), false);
  return JSON.parse(result.stdout);
}

test('public recipe actions refuses discovered executable code before import', (t) => {
  const result = discovery(t, []);
  assert.equal(result.error.code, 'PROVIDER_UNAUTHORIZED');
});

test('public recipe actions refuses an invalid explicit slot before provider import', (t) => {
  const result = discovery(t, ['--slot', 'missing-slot']);
  assert.equal(result.error.code, 'SLOT_NOT_FOUND');
});

test('public project call list prints a working action-detail hint', async (t) => {
  const root = callFixture(t);
  const env = {
    FARMSLOT_HOME: root,
    FARMSLOT_POOL_DIR: path.join(root, 'no-pool'),
    NO_COLOR: '1',
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function invoke(args: string[], expectedExit = 0): Promise<string> {
    const chunks: string[] = [];
    const program = new Command().name('farmslot').option('--json').exitOverride();
    program.configureOutput({ writeOut: (text) => chunks.push(text) });
    registerRecipeCommand(program);
    const write = process.stdout.write;
    const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    const exitCode = process.exitCode;
    process.exitCode = 0;
    process.stdout.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
      if (typeof chunk !== 'string')
        return (write as (...items: unknown[]) => boolean).call(process.stdout, chunk, ...args);
      chunks.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      await program.parseAsync(args, { from: 'user' });
      assert.equal(process.exitCode, expectedExit, chunks.join(''));
    } catch (error) {
      if (!(error instanceof CommanderError && error.code === 'commander.helpDisplayed'))
        throw error;
    } finally {
      process.stdout.write = write;
      if (tty) Object.defineProperty(process.stdout, 'isTTY', tty);
      else Reflect.deleteProperty(process.stdout, 'isTTY');
      process.exitCode = exitCode;
    }
    return chunks.join('');
  }

  const listing = await invoke([
    'recipe',
    'call',
    '--list',
    '--project',
    'example',
    '--projects-dir',
    path.join(root, 'projects'),
    '--adapter',
    'headless',
    '--target',
    root,
  ]);
  assert.match(listing, /invocable actions \(headless\)/u);
  function printedDetail(listOutput: string): string[] {
    const hint = listOutput
      .split('\n')
      .find((line) => line.includes('Details and examples: '))
      ?.split('Details and examples: ')[1];
    assert.ok(hint);
    assert.ok(hint.startsWith('farmslot recipe '));
    const parsed = spawnSync(
      '/bin/sh',
      ['-c', 'farmslot() { printf "%s\\0" "$@"; }\n' + hint.replace('<name>', 'command')],
      { encoding: 'utf8', timeout: 2000 },
    );
    assert.ifError(parsed.error);
    assert.equal(parsed.status, 0, parsed.stderr);
    return parsed.stdout.split('\0').filter(Boolean);
  }

  function assertSelectedSchema(detail: string): void {
    assert.match(detail, /Execute an operator command\./u);
    assert.match(detail, /Fields \(pass as <name>=<value>\):/u);
    assert.match(detail, /\bcmd\s+string \(required\)/u);
  }

  const registered = printedDetail(listing);
  assert.ok(!registered.includes('--authorize-provider'));
  assertSelectedSchema(await invoke(registered));

  const target = path.join(root, 'discovered');
  const registry = path.join(root, 'empty registry');
  fs.cpSync(path.join(root, 'projects/example'), target, { recursive: true });
  fs.mkdirSync(path.join(target, 'artifacts'));
  fs.mkdirSync(registry);
  const provider = path.join(target, 'provider.mjs');
  const discoveryArgs = ['--adapter', 'headless', '--projects-dir', registry, '--target', target];
  for (const listArgs of [['call', '--list'], ['actions']]) {
    const listOutput = await invoke([
      'recipe',
      ...listArgs,
      ...discoveryArgs,
      '--authorize-provider',
      'provider.mjs',
      '--authorize-provider',
      provider,
    ]);
    const replay = printedDetail(listOutput);
    assertSelectedSchema(await invoke(replay));
    const suppliedProviders = replay.flatMap((arg, index) =>
      arg === '--authorize-provider' ? [replay[index + 1]] : [],
    );
    assert.deepEqual(suppliedProviders, ['provider.mjs', provider]);
    const executionHint = listOutput.split('\n').find((line) => /^(Use|Run):/u.test(line));
    assert.ok(executionHint);
    assert.doesNotMatch(
      executionHint.split('  ·  Details and examples: ')[0]!,
      /--authorize-provider/u,
    );
    const missing = replay.filter(
      (arg, index) =>
        arg !== '--authorize-provider' && replay[index - 1] !== '--authorize-provider',
    );
    missing.push('--json');
    const denied = JSON.parse(await invoke(missing, 1));
    assert.equal(denied.error.code, 'PROVIDER_UNAUTHORIZED');
  }
});

test('public call refuses omitted diagnostic or task binding before executing', (t) => {
  const root = callFixture(t);
  const command = publicCall(root, ['command', 'cmd=printf unsafe > artifacts/effect']);
  const args = command.args.filter((argument) => argument !== '--unbound');
  const result = spawnSync(process.execPath, args, { ...command.options, timeout: CLI_HANG_MS });
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).error.code, 'RECIPE_TASK_UNBOUND');
  assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
});

test('public call rejects unknown flags before provider construction', (t) => {
  const root = callFixture(t);
  const result = callPublic(root, ['command', 'cmd=printf unsafe', '--plna']);
  assert.notEqual(result.status, 0, result.stdout);
  assert.equal(JSON.parse(result.stdout).error.code, 'CLI_UNKNOWN_OPTION');
  assert.equal(fs.existsSync(path.join(root, 'artifacts/factory.json')), false);
});

test('public call executes through the bound provider and finalizes before success', (t) => {
  const root = callFixture(t);
  const result = callPublic(root, [
    'command',
    'cmd=printf checked > artifacts/effect',
    '--sandbox',
    '--consent-file',
    'reviewed.json',
  ]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).status, 'pass');
  assert.equal(fs.readFileSync(path.join(root, 'artifacts/effect'), 'utf8'), 'checked');
  assert.equal(fs.readFileSync(path.join(root, 'artifacts/finalized'), 'utf8'), 'yes');
  const factory = JSON.parse(fs.readFileSync(path.join(root, 'artifacts/factory.json'), 'utf8'));
  assert.equal(factory.sandbox, true);
  assert.equal(factory.consentFile, 'reviewed.json');
});

test('public call emits one failure when provider finalization fails', (t) => {
  const root = callFixture(t);
  const result = callPublic(root, [
    'command',
    'cmd=printf checked > artifacts/effect',
    '--finalize-fail',
  ]);
  assert.notEqual(result.status, 0, result.stdout);
  const output = JSON.parse(result.stdout);
  assert.equal(output.status, 'error');
  assert.match(output.error.message, /finalization failed/u);
  assert.equal(fs.readFileSync(path.join(root, 'artifacts/effect'), 'utf8'), 'checked');
});

for (const { signal, standalone } of [
  { signal: 'SIGINT', standalone: false },
  { signal: 'SIGTERM', standalone: false },
  { signal: 'SIGHUP', standalone: false },
  { signal: 'SIGTERM', standalone: true },
] as const) {
  test(
    `public ${standalone ? 'standalone run' : 'call'} cleans its command child after ${signal}`,
    { skip: process.platform === 'win32' },
    async (t) => {
      const root = callFixture(t, false);
      const ready = path.join(root, 'artifacts/child.json');
      const pending = `${ready}.tmp`;
      // The poll below reads `ready` as soon as it exists, so publish it complete with a rename.
      const childScript = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(pending)}, JSON.stringify({pid:process.pid}));fs.renameSync(${JSON.stringify(pending)}, ${JSON.stringify(ready)});setInterval(()=>{},50)`;
      const cmd = `exec ${shellQuote(process.execPath)} -e ${shellQuote(childScript)}`;
      let command = publicCall(root, ['command', `cmd=${cmd}`]);
      if (standalone) {
        const file = path.join(root, 'interrupt.recipe.json');
        fs.writeFileSync(
          file,
          JSON.stringify({
            $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
            description: 'Observe standalone command cancellation.',
            workflow: {
              entry: 'child',
              nodes: {
                child: {
                  action: 'command',
                  cmd,
                  intent: 'Run an owned child until interrupted',
                  next: 'done',
                },
                done: { action: 'end', status: 'pass' },
              },
            },
          }),
        );
        command = standaloneRun(root, file);
      }
      const host = spawn(process.execPath, command.args, command.options);
      let stdout = '';
      let stderr = '';
      host.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      host.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      const exited = new Promise<number | null>((resolve, reject) => {
        host.once('error', reject);
        host.once('close', resolve);
      });
      const deadline = Date.now() + CLI_HANG_MS;
      let childPid: number | undefined;
      t.after(async () => {
        host.kill('SIGTERM');
        const force = setTimeout(() => host.kill('SIGKILL'), 300);
        try {
          await exited;
        } finally {
          clearTimeout(force);
          if (childPid !== undefined) {
            try {
              process.kill(childPid, 'SIGKILL');
            } catch (error) {
              assert.equal(
                (error as NodeJS.ErrnoException).code,
                'ESRCH',
                'Owned child cleanup failed',
              );
            }
          }
          fs.rmSync(root, { recursive: true, force: true });
        }
      });
      while (
        !fs.existsSync(ready) &&
        host.exitCode === null &&
        host.signalCode === null &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      assert.ok(fs.existsSync(ready), stdout + stderr);
      childPid = JSON.parse(fs.readFileSync(ready, 'utf8')).pid;
      host.kill(signal);
      const ceiling = setTimeout(() => host.kill('SIGKILL'), Math.max(1, deadline - Date.now()));
      let status: number | null;
      try {
        status = await exited;
      } finally {
        clearTimeout(ceiling);
      }
      assert.notEqual(status, 0, stdout);
      assert.equal(host.signalCode, null, stderr);
      const output = JSON.parse(stdout);
      if (standalone) {
        assert.equal(output.data.status, 'fail');
        const trace = fs.readFileSync(output.data.tracePath, 'utf8');
        assert.match(trace, /RECIPE_ABORTED/u);
        assert.equal(fs.existsSync(path.join(root, 'artifacts/factory.json')), false);
      } else {
        assert.equal(output.status, 'fail');
        assert.deepEqual(
          fs.readFileSync(path.join(root, 'artifacts/hooks.log'), 'utf8').trim().split('\n'),
          ['cancel', 'finalize'],
        );
      }
      assert.throws(() => process.kill(childPid!, 0), { code: 'ESRCH' });
      childPid = undefined;
    },
  );
}

test('public project run executes with bound manifests and artifact defaults', (t) => {
  const { root, file } = runFixture(t);
  const result = callPublic(root, [file], 'run');
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).status, 'pass');
  assert.equal(fs.readFileSync(path.join(root, 'artifacts/effect'), 'utf8'), 'checked');
  assert.equal(fs.readFileSync(path.join(root, 'artifacts/finalized'), 'utf8'), 'yes');
});

test('public project run plans without executing a command', (t) => {
  const { root, file } = runFixture(t);
  const result = callPublic(root, [file, '--plan'], 'run');
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.status, 'pass');
  assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
  assert.equal(fs.existsSync(path.join(root, 'runtime/operations')), false);
});

for (const operation of ['run', 'call'] as const) {
  test(`public ${operation} transport failure points to retained evidence instead of an unavailable last command`, (t) => {
    const { root, file } = runFixture(t);
    const provider = path.join(root, 'projects/example/provider.mjs');
    fs.writeFileSync(
      provider,
      fs
        .readFileSync(provider, 'utf8')
        .replace(
          "id: 'headless', sdkVersion:",
          "failurePatterns: { transport: /ECONNREFUSED/u }, id: 'headless', sdkVersion:",
        ),
    );
    const script =
      "require('node:net').connect(1,'127.0.0.1').on('error', error => { console.error(error.code); process.exitCode=1; })";
    const command = `${shellQuote(process.execPath)} -e ${shellQuote(script)}`;
    if (operation === 'run') {
      const document = JSON.parse(fs.readFileSync(file, 'utf8'));
      document.workflow.nodes.effect.cmd = command;
      fs.writeFileSync(file, JSON.stringify(document));
    }
    const result = callPublic(
      root,
      operation === 'run' ? [file] : ['command', `cmd=${command}`],
      operation,
    );
    assert.notEqual(result.status, 0);
    const output = JSON.parse(result.stdout);
    assert.equal(output.status, 'fail');
    assert.equal(
      output.error.code,
      operation === 'run' ? 'RECIPE_EXECUTION_FAILED' : 'ACTION_EXECUTION_FAILED',
    );
    const evidence = output.result ?? output;
    assert.match(output.error.userAction, /^inspect /u);
    for (const field of ['summaryPath', 'tracePath']) {
      assert.ok(fs.statSync(evidence[field]).isFile());
      assert.ok(output.error.userAction.includes(evidence[field]));
    }
    assert.doesNotMatch(output.error.userAction, /recipe last/u);
  });
}

for (const failure of ['runtime', 'closeout', 'usage']) {
  test(`public-bin failure diagnostics name the registered doctor command after ${failure} failure`, (t) => {
    const { root, file } = runFixture(t);
    const finalizeFail = failure === 'closeout';
    const provider = path.join(root, 'projects/example/provider.mjs');
    const source = fs.readFileSync(provider, 'utf8');
    const marker = 'actions: {manifestPath:';
    assert.ok(source.includes(marker));
    if (failure !== 'usage')
      fs.writeFileSync(
        provider,
        source.replace(
          marker,
          "actions: {adapters: async () => { throw new Error('adapter construction failed'); }, manifestPath:",
        ),
      );
    const result = callPublic(
      root,
      [
        file,
        '--json-stream',
        ...(finalizeFail ? ['--finalize-fail'] : []),
        ...(failure === 'usage' ? ['a=1', 'a=1'] : []),
      ],
      'run',
      'bin',
    );
    assert.notEqual(result.status, 0);
    const diagnostic = finalizeFail
      ? result.stderr
          .split('\n')
          .filter((line) => line.startsWith('{"code":'))
          .map((line) => JSON.parse(line))
          .find((entry) => entry.message === 'adapter construction failed')
      : result.stdout
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .find((event) => event.event === 'error')?.error;
    assert.ok(diagnostic, result.stderr);
    if (failure === 'usage') assert.equal(diagnostic.code, 'CLI_USAGE_ERROR');
    assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
    assert.match(diagnostic.userAction, /^farmslot doctor /u);
    const program = new Command('farmslot').option('--json');
    registerDoctorCommand(program);
    const doctor = program.commands.find((command) => command.name() === 'doctor');
    assert.ok(doctor);
    const supported = new Set([...doctor.options, ...program.options].map((option) => option.long));
    for (const flag of diagnostic.userAction.match(/--[a-z-]+/gu))
      assert.ok(supported.has(flag), flag);
    assert.ok(diagnostic.userAction.includes(root));
    assert.ok(diagnostic.userAction.includes('--project example'));
    assert.ok(diagnostic.userAction.includes('--projects-dir'));
    assert.doesNotMatch(diagnostic.userAction, /--target|--fix|recipe doctor/u);
  });
}

for (const operation of ['run', 'call'] as const) {
  test(`public-bin ${operation} overlay failure names the configured doctor command`, (t) => {
    const { root, file } = runFixture(t);
    const provider = path.join(root, 'projects/example/provider.mjs');
    const installer = path.join(root, 'projects/example/install.mjs');
    fs.writeFileSync(installer, 'process.exitCode = 1;');
    const harness = { install: { entry: installer, fallback: installer, node: true } };
    fs.writeFileSync(
      provider,
      fs
        .readFileSync(provider, 'utf8')
        .replace('headless: true', 'headless: false')
        .replace(
          `harness: ${fixtureHarness(path.dirname(provider))}`,
          `harness: {...${fixtureHarness(path.dirname(provider))}, install: ${JSON.stringify(harness.install)}}`,
        ),
    );
    const result = callPublic(
      root,
      operation === 'run' ? [file] : ['command', 'cmd=printf unsafe > artifacts/effect'],
      operation,
      'bin',
    );
    assert.notEqual(result.status, 0);
    const output = JSON.parse(result.stdout);
    assert.equal(output.error.code, 'OVERLAY_INSTALL_FAILED');
    assert.match(output.error.userAction, /^farmslot doctor /u);
    assert.ok(output.error.userAction.includes('--project example'));
    assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
  });
}

test('hosted JSON task watches stream while one-shot commands keep deferred final output', async () => {
  const watch = await projectRecipeHostOptions('status', undefined, { json: true, watch: true });
  const snapshot = await projectRecipeHostOptions('status', undefined, { json: true });
  assert.equal(watch.deferOutput, false);
  assert.equal(snapshot.deferOutput, true);
});

test('hosted status retains the caller gateway selector for its task lifecycle stream', async () => {
  const selected = await projectRecipeHostOptions('status', undefined, {
    gateway: 'selected-profile',
    url: 'ws://127.0.0.1:12345/ws',
  });
  assert.deepEqual(selected.hostHints?.taskRunCliArgs, [
    '--gateway',
    'selected-profile',
    '--url',
    'ws://127.0.0.1:12345/ws',
  ]);
});
