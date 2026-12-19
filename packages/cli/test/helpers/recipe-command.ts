import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CLI_HANG_MS, fixtureHarness } from './project-doctor.js';

export const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
export const driver = `
  import { Command } from 'commander';
  import { registerRecipeCommand } from '${new URL('../../src/commands/recipe.ts', import.meta.url).href}';
  const program = new Command().name('farmslot').option('--json');
  registerRecipeCommand(program);
  await program.parseAsync(process.argv.slice(1), {from:'user'});
`;

export function callFixture(t: TestContext, cleanup = true) {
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

export function publicCall(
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

export function standaloneRun(root: string, file: string) {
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

export function callPublic(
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

export function runFixture(t: TestContext) {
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
