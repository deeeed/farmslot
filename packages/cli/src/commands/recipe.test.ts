import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Command, CommanderError } from 'commander';

import { shellQuote } from '@farmslot/recipe-cli/harness';

import { CLI_HANG_MS, fixtureHarness } from '../../test/helpers/project-doctor.js';

import { registerDoctorCommand } from './doctor.js';
import { registerRecipeCommand } from './recipe.js';
import { projectRecipeHostOptions } from './recipe-project.js';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const driver = `
  import { Command } from 'commander';
  import { registerRecipeCommand } from '${new URL('./recipe.ts', import.meta.url).href}';
  const program = new Command().name('farmslot').option('--json');
  registerRecipeCommand(program);
  await program.parseAsync(process.argv.slice(1), {from:'user'});
`;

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

function callFixture(t: TestContext, cleanup = true) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-call-')));
  if (cleanup) t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pack = path.join(root, 'projects/example');
  fs.mkdirSync(pack, { recursive: true });
  fs.mkdirSync(path.join(root, 'artifacts'));
  fs.writeFileSync(
    path.join(pack, 'project.json'),
    JSON.stringify({
      name: 'example',
      paths: { runtimeDir: 'runtime', artifactDir: 'artifacts' },
      recipe: { adapter: 'headless', provider: { module: 'provider.mjs' } },
    }),
  );
  fs.writeFileSync(
    path.join(pack, 'manifest.json'),
    JSON.stringify({
      $schema: 'https://farmslot.io/schemas/action-manifest-v1.schema.json',
      actions: {
        command: {
          description: 'Execute an operator command.',
          schema: {
            type: 'object',
            properties: { cmd: { type: 'string' } },
            required: ['cmd'],
            additionalProperties: false,
          },
          examples: [
            {
              action: 'command',
              cmd: 'printf checked',
              intent: 'Read a command result',
              next: 'done',
            },
          ],
        },
        end: { description: 'Finish execution.', examples: [{ action: 'end', status: 'pass' }] },
      },
    }),
  );
  fs.writeFileSync(
    path.join(pack, 'provider.mjs'),
    `
    import fs from 'node:fs';
    export const providerCommands = ['call','run'].map(name => ({name,example:name+' command',contract:{options:{
      '--sandbox':{kind:'boolean'}, '--consent-file':{kind:'value'}, '--finalize-fail':{kind:'boolean'}
    }}}));
    export function createProvider(context) {
      const log = context.target.value + '/artifacts/factory.json';
      fs.writeFileSync(log, JSON.stringify(context.options));
      return {
        runtime: {
          id: 'headless', sdkVersion: 1, headless: true,
          runtimeStatus: async () => ({decision:'ready', reasons:[]}),
          resolveSlotPorts() {}, logSources: () => [], appLogSource: () => null,
          devServer: {}, hints: {launch:'unused',relaunch:'unused',runtimeProbeRecovery:()=>''},
          harness: ${fixtureHarness(pack)}, runtimeContext: {forbiddenFields:[]}, launch: async () => 0,
          actions: {manifestPath: () => new URL('./manifest.json', import.meta.url).pathname, semantic: [], cdpTarget: {transport:'none'}},
        },
        cancel: async () => {
          fs.appendFileSync(context.target.value + '/artifacts/hooks.log', 'cancel\\n');
        },
        finalize: async () => {
          fs.appendFileSync(context.target.value + '/artifacts/hooks.log', 'finalize\\n');
          fs.writeFileSync(context.target.value + '/artifacts/finalized', 'yes');
          if (context.options.finalizeFail) throw new Error('finalization failed');
        },
      };
    }
  `,
  );
  return root;
}

function publicCall(
  root: string,
  args: string[],
  operation: 'call' | 'run' | 'status' | 'launch' | 'reload' | 'stop' | 'logs' = 'call',
) {
  const env = {
    ...process.env,
    FARMSLOT_HOME: root,
    FARMSLOT_POOL_DIR: path.join(root, 'no-pool'),
    TSX_TSCONFIG_PATH: path.join(packageRoot, 'tsconfig.json'),
  };
  return {
    args: [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      driver,
      '--',
      '--json',
      'recipe',
      operation,
      ...(operation === 'run' || operation === 'call' ? ['--unbound'] : []),
      ...args,
      '--target',
      root,
      '--projects-dir',
      path.join(root, 'projects'),
      '--project',
      'example',
    ],
    options: {
      cwd: packageRoot,
      env,
      encoding: 'utf8' as const,
    },
  };
}

function standaloneRun(root: string, file: string) {
  const command = publicCall(root, [file], 'run');
  command.args = command.args.slice(0, command.args.indexOf('--target'));
  command.args.push(
    '--artifacts-dir',
    path.join(root, 'artifacts'),
    '--action-manifest',
    path.join(root, 'projects/example/manifest.json'),
  );
  return command;
}

function callPublic(
  root: string,
  args: string[],
  operation: 'call' | 'run' | 'status' | 'launch' | 'reload' | 'stop' | 'logs' = 'call',
  entry: 'command' | 'bin' = 'command',
) {
  const command = publicCall(root, args, operation);
  const argv =
    entry === 'bin'
      ? [
          // Loaded ahead of the bin, TSX keeps its transform cache in this file's private TMPDIR;
          // the bin turns the shared one off, and each start would transform the CLI again.
          '--import',
          'tsx',
          path.join(packageRoot, 'bin/farmslot.mjs'),
          ...command.args.slice(command.args.indexOf('--') + 1),
        ]
      : command.args;
  const result = spawnSync(process.execPath, argv, { ...command.options, timeout: CLI_HANG_MS });
  assert.ifError(result.error);
  return result;
}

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
      const childScript = `require('node:fs').writeFileSync(${JSON.stringify(ready)}, JSON.stringify({pid:process.pid}));setInterval(()=>{},50)`;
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
      const deadline = Date.now() + 4500;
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

function runFixture(t: TestContext) {
  const root = callFixture(t);
  const file = path.join(root, 'recipe.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      description: 'Observe explicit execution and read-only planning.',
      workflow: {
        entry: 'effect',
        nodes: {
          effect: {
            action: 'command',
            intent: 'Write an observable result',
            cmd: 'printf checked > artifacts/effect',
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
      },
    }),
  );
  return { root, file };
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

test('public run refuses proof without plan before provider construction', (t) => {
  const { root, file } = runFixture(t);
  const result = callPublic(root, [file, '--proof'], 'run');
  assert.notEqual(result.status, 0);
  const output = JSON.parse(result.stdout);
  assert.equal(output.error.code, 'CLI_INVALID_OPTION_VALUE');
  assert.match(output.error.message, /--proof requires --plan/u);
  assert.equal(fs.existsSync(path.join(root, 'artifacts/factory.json')), false);
  assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
});

test('public JSONL retains artifact paths when the host closes successfully', (t) => {
  const { root, file } = runFixture(t);
  const result = callPublic(root, [file, '--json-stream'], 'run');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const events = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(events.filter((event) => event.event === 'complete').length, 1);
  assert.equal(events.filter((event) => event.event === 'error').length, 0);
  const complete = events.at(-1);
  assert.equal(complete.status, 'pass');
  for (const key of ['artifactManifestPath', 'tracePath', 'summaryPath', 'reportPath'])
    assert.ok(fs.statSync(complete[key]).isFile(), `${key} was retained`);
  assert.equal(fs.readFileSync(path.join(root, 'artifacts/finalized'), 'utf8'), 'yes');
});

for (const mode of ['list', 'invalid recipe'] as const) {
  test(`public JSONL closes once when ${mode} refusal and finalization fail`, (t) => {
    const { root, file } = runFixture(t);
    if (mode === 'invalid recipe') {
      const document = JSON.parse(fs.readFileSync(file, 'utf8'));
      delete document.workflow.nodes.effect.cmd;
      fs.writeFileSync(file, JSON.stringify(document));
    }
    const result = callPublic(
      root,
      [...(mode === 'list' ? ['--list'] : [file]), '--json-stream', '--finalize-fail'],
      'run',
    );
    assert.notEqual(result.status, 0);
    const events = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(events.filter((event) => event.event === 'error').length, 1);
    assert.equal(events.filter((event) => event.event === 'complete').length, 1);
    assert.equal(events.at(-1).status, 'fail');
    assert.equal(events.at(-1).exitCode, result.status);
    assert.ok(events.some((event) => event.error?.message === 'finalization failed'));
    assert.match(
      result.stderr,
      mode === 'list' ? /JSON_STREAM_UNSUPPORTED_MODE/u : /RECIPE_VALIDATION_FAILED/u,
    );
    assert.equal(fs.readFileSync(path.join(root, 'artifacts/finalized'), 'utf8'), 'yes');
    assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
  });
}

test('public run JSONL reports finalizer failure once after the command effect', (t) => {
  const { root, file } = runFixture(t);
  const result = callPublic(root, [file, '--json-stream', '--finalize-fail'], 'run');
  assert.notEqual(result.status, 0, result.stdout);
  const events = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(events.filter((event) => event.event === 'complete').length, 1);
  assert.equal(events.filter((event) => event.event === 'error').length, 1);
  assert.equal(events.at(-1).status, 'fail');
  assert.equal(result.status, events.at(-1).exitCode);
  assert.equal(fs.readFileSync(path.join(root, 'artifacts/effect'), 'utf8'), 'checked');
});

for (const [refusal, flags, code, hint] of [
  ['grammar', ['--plna'], 'CLI_UNKNOWN_OPTION', /--plan/u],
  ['binding', [], 'PROJECT_NOT_FOUND', /--project/u],
  [
    'standalone-option',
    ['--library-source', 'unused'],
    'CLI_INVALID_OPTION_VALUE',
    /--library name=path.*--project-root <path> --action-manifest <path> --artifacts-dir <path>/u,
  ],
] as const) {
  test(`public run JSONL preserves ${refusal} refusal guidance before constructing a provider`, (t) => {
    const { root, file } = runFixture(t);
    if (refusal === 'binding') fs.unlinkSync(path.join(root, 'projects/example/project.json'));
    const result = callPublic(root, [file, '--json-stream', ...flags], 'run');
    assert.notEqual(result.status, 0);
    const events = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(events.filter((event) => event.event === 'complete').length, 1);
    const errors = events.filter((event) => event.event === 'error');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].error.code, code);
    assert.match(errors[0].error.userAction, hint);
    assert.equal(events.at(-1).status, 'fail');
    assert.equal(result.status, events.at(-1).exitCode);
    assert.equal(fs.existsSync(path.join(root, 'artifacts/factory.json')), false);
    assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
  });
}

test('standalone execution refuses project flags with a preview before any command', (t) => {
  const { root, file } = runFixture(t);
  // callPublic adds --target and --project, which no standalone mode accepts.
  const result = callPublic(root, [file, '--project-root', root, '--plan'], 'run');
  assert.notEqual(result.status, 0);
  assert.equal(JSON.parse(result.stdout).error.code, 'CLI_UNKNOWN_OPTION');
  assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
});

function declaredLibraryFixture(t: TestContext) {
  const { root, file } = runFixture(t);
  const library = path.join(root, 'team-library');
  fs.mkdirSync(path.join(library, 'recipes'), { recursive: true });
  fs.copyFileSync(file, path.join(library, 'recipes/library-only.recipe.json'));
  const projectFile = path.join(root, 'projects/example/project.json');
  const project = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
  project.recipe.libraries = [
    { name: 'team', source: { projectPath: 'team-library' }, owner: 'example' },
  ];
  fs.writeFileSync(projectFile, JSON.stringify(project));
  return root;
}

test('public run executes a recipe found only in its declared library', (t) => {
  const root = declaredLibraryFixture(t);
  const result = callPublic(root, ['library-only'], 'run');
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.readFileSync(path.join(root, 'artifacts/effect'), 'utf8'), 'checked');
  const output = JSON.parse(result.stdout);
  const summary = JSON.parse(fs.readFileSync(output.result.summaryPath, 'utf8'));
  assert.ok(
    summary.recipeLibraries.sources.some((source: { name: string }) => source.name === 'team'),
  );
});

for (const flag of ['--list', '--describe'] as const) {
  test(`public run ${flag} uses the declared library`, (t) => {
    const root = declaredLibraryFixture(t);
    const result = callPublic(root, flag === '--list' ? [flag] : ['library-only', flag], 'run');
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /library-only/u);
    assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
  });
}

for (const mode of ['describe', 'plan', 'run', 'untrusted'] as const) {
  test(`public project ${mode} includes the adjacent task library before declared libraries`, (t) => {
    const root = declaredLibraryFixture(t);
    const task = path.join(root, 'task');
    const localRecipes = path.join(task, 'recipe-library/recipes');
    fs.mkdirSync(localRecipes, { recursive: true });
    const child = JSON.parse(fs.readFileSync(path.join(root, 'recipe.json'), 'utf8'));
    child.workflow.nodes.effect.cmd = 'printf local > artifacts/effect';
    const childName = mode === 'plan' || mode === 'describe' ? 'task-only' : 'library-only';
    fs.writeFileSync(path.join(localRecipes, `${childName}.recipe.json`), JSON.stringify(child));
    const file = path.join(task, 'recipe.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
        description: 'Run a child recipe from the task library.',
        workflow: {
          entry: 'child',
          nodes: {
            child: {
              action: 'call',
              ref: childName,
              intent: 'Use the task recipe before the declared recipe of the same name',
              next: 'done',
            },
            done: { action: 'end', status: 'pass' },
          },
        },
      }),
    );
    const manifestPath = path.join(root, 'projects/example/manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.actions.call = {
      description: 'Run a child recipe.',
      examples: [{ action: 'call', ref: childName, intent: 'Run the child recipe', next: 'done' }],
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const flags =
      mode === 'plan' || mode === 'describe'
        ? [`--${mode}`]
        : mode === 'untrusted'
          ? ['--source-trust', 'untrusted', '--source-kind', 'task']
          : [];
    const result = callPublic(root, [file, ...flags], 'run');
    const output = JSON.parse(result.stdout);
    if (mode === 'untrusted') {
      assert.notEqual(result.status, 0);
      assert.equal(output.error.code, 'RECIPE_TRUST_REQUIRED');
      assert.ok(
        output.error.details.blocked.some(
          (node: { action: string; source: string }) =>
            node.action === 'command' && node.source === 'task',
        ),
        JSON.stringify(output.error.details.blocked),
      );
      assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
      return;
    }
    assert.equal(result.status, 0, result.stderr || result.stdout);
    if (mode === 'describe') {
      assert.deepEqual(output.recipe.unresolvedRecipes, []);
      assert.ok(output.recipe.nestedRecipes.includes(childName));
      assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
      return;
    }
    assert.equal(output.status, 'pass');
    if (mode === 'plan') {
      assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
    } else {
      assert.equal(fs.readFileSync(path.join(root, 'artifacts/effect'), 'utf8'), 'local');
      const summary = JSON.parse(fs.readFileSync(output.result.summaryPath, 'utf8'));
      const names = summary.recipeLibraries.sources.map((source: { name: string }) => source.name);
      assert.equal(names[0], 'task-local');
      assert.ok(names.indexOf('team') > 0);
    }
  });
}

test('original manifest/artifact invocation preserves the default root and result envelope', (t) => {
  const { root, file } = runFixture(t);
  const recipe = JSON.parse(fs.readFileSync(file, 'utf8'));
  recipe.workflow.nodes.effect.cmd = 'pwd';
  fs.writeFileSync(file, JSON.stringify(recipe));
  const command = standaloneRun(root, file);
  const result = spawnSync(process.execPath, command.args, {
    ...command.options,
    timeout: CLI_HANG_MS,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const output = JSON.parse(result.stdout);
  assert.equal(output.status, 'ok');
  assert.equal(output.data.status, 'pass');
  const trace = JSON.parse(fs.readFileSync(output.data.tracePath, 'utf8'));
  const entries = Array.isArray(trace) ? trace : trace.entries;
  assert.equal(entries[0].output.stdout.trim(), fs.realpathSync(packageRoot));
});

for (const stream of [false, true]) {
  test(`public run keeps one ${stream ? 'JSONL terminal' : 'JSON result'} when refusal and finalization both fail`, (t) => {
    const { root, file } = runFixture(t);
    const result = callPublic(
      root,
      [
        file,
        '--source-trust',
        'untrusted',
        '--source-kind',
        'task',
        '--finalize-fail',
        ...(stream ? ['--json-stream'] : []),
      ],
      'run',
    );
    assert.notEqual(result.status, 0);
    assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
    assert.equal(fs.readFileSync(path.join(root, 'artifacts/finalized'), 'utf8'), 'yes');
    if (stream) {
      const events = result.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(events.filter((event) => event.event === 'complete').length, 1);
      assert.equal(events.at(-1).status, 'fail');
      assert.equal(events.at(-1).exitCode, result.status);
      assert.equal(events.filter((event) => event.event === 'error').length, 1);
      assert.match(result.stderr, /RECIPE_TRUST_REQUIRED/u);
      assert.ok(events.some((event) => event.error?.message === 'finalization failed'));
    } else {
      const output = JSON.parse(result.stdout);
      assert.equal(output.status, 'error');
      assert.match(output.error.message, /finalization failed/u);
      assert.match(result.stderr, /RECIPE_TRUST_REQUIRED/u);
    }
  });
}

for (const operation of ['status', 'launch', 'reload', 'stop', 'logs'] as const) {
  test(`public recipe ${operation} uses the bound provider and finalizes it`, (t) => {
    const root = callFixture(t);
    const file = path.join(root, 'projects/example/provider.mjs');
    const logFile = path.join(root, 'runtime.log');
    fs.writeFileSync(logFile, 'runtime ready\n');
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, 'utf8')
        .replace("['call','run']", "['call','run','launch']")
        .replace('headless: true', 'headless: false')
        .replace(
          'runtime: {',
          `commandOptions: {
          status: {checkoutView: target => ({json:{source:'project',target},text:'project readiness'})},
          stop: {companions: async () => [{label:'owned companion', pid:12345}]}
        }, runtime: {`,
        )
        .replace(
          'logSources: () => []',
          `logSources: () => [{label:'runtime', path:${JSON.stringify(logFile)}}]`,
        )
        .replace(
          'devServer: {}',
          `devServer: {stop: () => ({kind:'stopped', status:0, summary:'owned server stopped', signalled:0})}`,
        )
        .replace(
          'launch: async () => 0',
          `
        launch: async ({options, target, adapter}) => {
          console.log(JSON.stringify({command:'launch', target, adapter, verify:options.verify, sandbox:options.sandbox}));
          return 0;
        },
        reload: async target => { console.log(JSON.stringify({command:'reload', target})); return 0; }
      `,
        ),
    );
    const result = callPublic(
      root,
      operation === 'launch' ? ['--verify', '--sandbox'] : operation === 'logs' ? ['--full'] : [],
      operation,
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.command, operation);
    assert.equal(output.target, root);
    assert.equal(fs.readFileSync(path.join(root, 'artifacts/hooks.log'), 'utf8'), 'finalize\n');
    if (operation === 'launch') {
      assert.equal(output.verify, true);
      assert.equal(output.sandbox, true);
    }
    if (operation === 'logs') assert.equal(output.logFile, logFile);
    if (operation === 'status') assert.deepEqual(output.view, { source: 'project', target: root });
    if (operation === 'stop') assert.equal(output.signalled, 1);
  });
}

test('public launch rejects a provider flag typo before construction', (t) => {
  const root = callFixture(t);
  const result = callPublic(root, ['--verfiy'], 'launch');
  assert.notEqual(result.status, 0);
  assert.equal(JSON.parse(result.stdout).error.code, 'CLI_UNKNOWN_OPTION');
  assert.equal(fs.existsSync(path.join(root, 'artifacts/factory.json')), false);
});

for (const [label, flags, expected] of [
  ['omitted lines', [], 'compact'],
  ['explicit events', ['--events', '7'], 'compact'],
  ['explicit lines', ['--lines', '1'], 'raw'],
  ['JSON inspection', ['--json'], 'metadata'],
  ['raw/event conflict', ['--events', '2', '--lines', '1'], 'refusal'],
  ['owned window JSON', ['--window', '--json'], 'window'],
] as const) {
  test(`public log grammar preserves ${label}`, (t) => {
    const root = callFixture(t);
    const file = path.join(root, 'projects/example/provider.mjs');
    const logFile = path.join(root, 'runtime.log');
    const marker = path.join(root, 'artifacts/log-view.json');
    fs.writeFileSync(logFile, 'older line\nnewest line\n');
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, 'utf8')
        .replace(
          'runtime: {',
          `commandOptions: { logs: {
        compact: async request => { fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(request)); return 0; },
        window: async request => ({ window: 'owned', logFile: request.logFile, exitCode: 0 })
      } }, runtime: {`,
        )
        .replace(
          'logSources: () => []',
          `logSources: () => [{label:'runtime',path:${JSON.stringify(logFile)}}]`,
        ),
    );
    const command = publicCall(root, [...flags], 'logs');
    command.args.splice(command.args.indexOf('--json'), 1);
    command.args[command.args.indexOf('-e') + 1] =
      `Object.defineProperty(process.stdout, 'isTTY', {value:true});\n${driver}`;
    const result = spawnSync(process.execPath, command.args, {
      ...command.options,
      timeout: CLI_HANG_MS,
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected === 'refusal' ? 1 : 0, result.stdout + result.stderr);
    assert.equal(fs.existsSync(marker), expected === 'compact');
    if (expected === 'compact') {
      const request = JSON.parse(fs.readFileSync(marker, 'utf8'));
      assert.equal(request.logFile, logFile);
      assert.equal(
        request.events,
        label === 'explicit events' ? '7' : (process.env.RECIPE_LOG_EVENTS ?? '20'),
      );
    }
    if (expected === 'raw') {
      assert.match(result.stdout, /newest line/);
      assert.doesNotMatch(result.stdout, /older line/);
    }
    if (expected === 'metadata') assert.equal(JSON.parse(result.stdout).logFile, logFile);
    if (expected === 'window') assert.equal(JSON.parse(result.stdout).window, 'owned');
  });
}

test('public logs without a compact hook defaults to 20 bounded raw lines', (t) => {
  const root = callFixture(t);
  const file = path.join(root, 'projects/example/provider.mjs');
  const logFile = path.join(root, 'runtime.log');
  fs.writeFileSync(
    logFile,
    Array.from({ length: 30 }, (_, index) => `line-${index + 1}`).join('\n') + '\n',
  );
  fs.writeFileSync(
    file,
    fs
      .readFileSync(file, 'utf8')
      .replace(
        'logSources: () => []',
        `logSources: () => [{label:'runtime',path:${JSON.stringify(logFile)}}]`,
      ),
  );
  const command = publicCall(root, [], 'logs');
  command.args.splice(command.args.indexOf('--json'), 1);
  command.args[command.args.indexOf('-e') + 1] =
    `Object.defineProperty(process.stdout, 'isTTY', {value:true});\n${driver}`;
  const result = spawnSync(process.execPath, command.args, {
    ...command.options,
    timeout: CLI_HANG_MS,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.stdout.trim().split('\n'),
    Array.from({ length: 20 }, (_, index) => `line-${index + 11}`),
  );
});

test('public checkout commands forward an explicit recording opt-out reason', (t) => {
  const root = callFixture(t);
  const result = callPublic(root, [
    'command',
    'cmd=printf inspected',
    '--record-video=off',
    '--recording-reason',
    'performance baseline',
  ]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const options = JSON.parse(fs.readFileSync(path.join(root, 'artifacts/factory.json'), 'utf8'));
  assert.equal(options.recordVideo, false);
  assert.equal(options.recordingReason, 'performance baseline');
});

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
