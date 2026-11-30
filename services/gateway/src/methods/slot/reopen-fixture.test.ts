import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

import type { ProjectVars, SlotVars } from '../../core/index.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'reopen-fixture-'));
const repo = path.join(root, "repo's space");
const runtime = path.join(repo, 'runtime');
const fixtures = path.join(root, 'pack/fixtures');
await mkdir(runtime, { recursive: true });
await mkdir(fixtures, { recursive: true });
after(() => rm(root, { recursive: true, force: true }));

const vars: SlotVars = {
  slotId: 'remote-terminal-1',
  machine: 'remote',
  platform: 'web',
  host: 'remote.invalid',
  sshUser: '',
  osType: 'darwin',
  claudePath: '',
  codexPath: '',
  opencodePath: '',
  cursorPath: '',
  grokPath: '',
  dispatchCmd: '',
  recycleCmd: '',
  repo,
  remoteRepo: repo,
  session: 'terminal-1',
  slotMode: 'dispatch',
  slotEnabled: true,
  sshTarget: '',
  projectName: 'terminal',
  resourceVars: { cdp_port: '9543', port: '9343' },
  machineEnv: {
    FARMSLOT_WORKSPACE: path.join(root, 'deployment'),
    PERPS_RECIPE_LIBRARY_ROOT: path.join(root, 'canonical-library'),
  },
};
const project: ProjectVars = {
  projectName: 'terminal',
  projectConfig: path.join(root, 'pack/project.json'),
  projectFixturesDir: fixtures,
  projectTemplatesDir: path.join(root, 'pack/templates'),
  runtimeDir: 'runtime',
  artifactDir: 'tasks',
  projectJson: {
    fixtures: { templates: [{ src: 'reopen.sh', dst: '{{runtime_dir}}/reopen-browser.sh' }] },
  },
};
const retained = '#!/bin/bash\necho retired-root >&2\nexit 127\n';
const realCore = await import('../../core/index.js');
const sourceSelections: string[] = [];
const executedCommands: string[] = [];
mock.module('../../sources/runtime.js', {
  namedExports: {
    withSlotSources: async (slotId: string, operation: () => Promise<unknown>) => {
      sourceSelections.push(slotId);
      if (!vars.slotEnabled) throw new Error('Offline node cannot admit sources');
      return operation();
    },
  },
});
// The node-support bundle the gateway selected for this slot; sync renders it as {{node_support_dir}}.
const selectedSupport = '/node/support/selected';
let supportReads = 0;
const realNodeSupport = await import('../../node-support/ensure.js');
mock.module('../../node-support/ensure.js', {
  namedExports: {
    ...realNodeSupport,
    fixtureCheckVars: async () => {
      supportReads++;
      return { node_support_dir: selectedSupport };
    },
  },
});
mock.module('../../core/index.js', {
  namedExports: {
    ...realCore,
    loadSlotVars: async () => vars,
    loadProjectVars: async () => project,
    slotFileExists: async (_vars: SlotVars, file: string) => existsSync(file),
    execOnSlot: async (_vars: SlotVars, command: string) => {
      executedCommands.push(command);
      const result = spawnSync('bash', ['-c', command], {
        encoding: 'utf8',
        timeout: 2000,
        env: { ...process.env, PERPS_RECIPE_LIBRARY_ROOT: '/retired/task-worktree' },
      });
      if (result.error) throw result.error;
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 };
    },
  },
});
const { slotReopen } = await import('./helpers.js');

beforeEach(async () => {
  vars.slotEnabled = true;
  sourceSelections.length = 0;
  executedCommands.length = 0;
  await writeFile(path.join(runtime, 'reopen-browser.sh'), retained);
  await writeFile(
    path.join(fixtures, 'reopen.sh'),
    [
      '#!/bin/bash',
      'printf "root=%s\\n" "{{farmslot_dir}}"',
      'printf "support=%s\\n" "{{node_support_dir}}"',
      'printf "directory=%s\\n" "$(dirname "${BASH_SOURCE[0]}")"',
      'printf "arg=%s\\n" "$@"',
    ].join('\n'),
  );
});

test('reopen renders the selected fixture with the current remote workspace, retaining the saved wrapper', async () => {
  const result = await slotReopen({ slotId: vars.slotId }, () => {});
  assert.deepEqual(sourceSelections, [vars.slotId]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`root=${vars.machineEnv?.FARMSLOT_WORKSPACE}`));
  assert.ok(result.stdout.includes(`support=${selectedSupport}\n`));
  assert.ok(result.stdout.includes(`directory=${runtime}\n`));
  assert.ok(result.stdout.includes(`arg=${vars.slotId}\n`));
  assert.ok(result.stdout.includes('arg=9543\n'));
  assert.ok(result.stdout.includes('arg=9343\n'));
  assert.equal(await readFile(path.join(runtime, 'reopen-browser.sh'), 'utf8'), retained);
  assert.deepEqual(await readdir(runtime), ['reopen-browser.sh']);
});

test('a failed selected launcher keeps its exit code and removes its temporary script', async () => {
  await writeFile(path.join(fixtures, 'reopen.sh'), 'echo selected-failure >&2\nexit 42\n');
  const result = await slotReopen({ slotId: vars.slotId }, () => {});
  assert.equal(result.exitCode, 42);
  assert.equal(result.stderr.trim(), 'selected-failure');
  assert.deepEqual(await readdir(runtime), ['reopen-browser.sh']);
  assert.equal(await readFile(path.join(runtime, 'reopen-browser.sh'), 'utf8'), retained);
});

test('an explicit runtime override still executes its retained launcher', async () => {
  const custom = path.join(repo, 'custom');
  await mkdir(custom, { recursive: true });
  await writeFile(
    path.join(custom, 'reopen-browser.sh'),
    'echo explicit-runtime\nprintf "%s\\n" "$PERPS_RECIPE_LIBRARY_ROOT"\n',
  );
  const result = await slotReopen({ slotId: vars.slotId, runtimeDir: 'custom' }, () => {});
  assert.equal(result.exitCode, 0);
  assert.equal(
    result.stdout.trim(),
    `explicit-runtime\n${vars.machineEnv?.PERPS_RECIPE_LIBRARY_ROOT}`,
  );
});

test('a missing declared source fails without running the stale retained launcher', async () => {
  await rm(path.join(fixtures, 'reopen.sh'));
  await assert.rejects(
    slotReopen({ slotId: vars.slotId }, () => {}),
    /ENOENT/,
  );
});

test('a disabled reopen skips source admission and execution even when its node is offline', async () => {
  vars.slotEnabled = false;
  const result = await slotReopen({ slotId: vars.slotId }, () => {});
  assert.equal(result.exitCode, 0);
  assert.deepEqual(sourceSelections, []);
  assert.deepEqual(executedCommands, []);
});

test('a slot override of a compose launcher is what reopen runs, and a missing one fails', async (t) => {
  const packJson = project.projectJson;
  project.projectJson = {
    fixtures: {
      templates: [
        {
          dst: '{{runtime_dir}}/reopen-browser.sh',
          compose: { var: 'FLOW_TYPE', variants: { dev: { file: 'reopen.sh' } } },
        },
      ],
    },
  };
  vars.fixtureOverrides = { 'runtime/reopen-browser.sh': 'slot-reopen.sh' };
  t.after(() => {
    project.projectJson = packJson;
    delete vars.fixtureOverrides;
  });
  await writeFile(path.join(fixtures, 'slot-reopen.sh'), 'echo "slot launcher for {{slot_id}}"\n');
  const result = await slotReopen({ slotId: vars.slotId }, () => {});
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim(), `slot launcher for ${vars.slotId}`);

  await rm(path.join(fixtures, 'slot-reopen.sh'));
  await assert.rejects(
    slotReopen({ slotId: vars.slotId }, () => {}),
    {
      code: 'SLOT_FIXTURES_MISSING',
    },
  );
  assert.equal(executedCommands.length, 1, 'the retained launcher never ran');
});

test('an unrelated template needing a binding this slot lacks does not block reopen', async (t) => {
  const packJson = project.projectJson;
  project.projectJson = {
    fixtures: {
      templates: [
        ...(packJson.fixtures?.templates ?? []),
        // demo-ff slots have no metro_port: expanding this destination would throw.
        { src: 'metro.env', dst: '{{runtime_dir}}/metro-{{metro_port}}.env' },
      ],
    },
  };
  t.after(() => {
    project.projectJson = packJson;
  });
  const result = await slotReopen({ slotId: vars.slotId }, () => {});
  assert.equal(result.exitCode, 0, result.stderr);
  assert.ok(result.stdout.includes(`arg=${vars.slotId}\n`));
});

test('a launcher declared under a variable name is found next to candidates this slot cannot expand', async (t) => {
  const packJson = project.projectJson;
  project.projectJson = {
    fixtures: {
      templates: [
        { src: 'metro.env', dst: '{{runtime_dir}}/metro-{{metro_port}}.env' },
        // Also a candidate (it could expand to any name), and it needs the missing metro_port.
        { src: 'metro.env', dst: '{{runtime_dir}}/{{metro_port}}' },
        { src: 'reopen.sh', dst: '{{runtime_dir}}/{{launcher_name}}' },
      ],
    },
  };
  vars.templateVars = { launcher_name: 'reopen-browser.sh' };
  vars.fixtureOverrides = { 'runtime/reopen-browser.sh': 'named-reopen.sh' };
  t.after(() => {
    project.projectJson = packJson;
    delete vars.templateVars;
    delete vars.fixtureOverrides;
  });
  await writeFile(path.join(fixtures, 'named-reopen.sh'), 'echo "named launcher {{slot_id}}"\n');
  const result = await slotReopen({ slotId: vars.slotId }, () => {});
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim(), `named launcher ${vars.slotId}`);
});

test('a pack with no template that could be the launcher makes no node-support read', async (t) => {
  const packJson = project.projectJson;
  project.projectJson = {
    fixtures: {
      templates: [{ src: 'metro.env', dst: '{{runtime_dir}}/metro-{{metro_port}}.env' }],
    },
  };
  t.after(() => {
    project.projectJson = packJson;
  });
  const before = supportReads;
  const result = await slotReopen({ slotId: vars.slotId }, () => {});
  // Nothing declared the launcher, so the retained checkout copy ran (it exits 127).
  assert.equal(result.exitCode, 127);
  assert.match(result.stderr, /retired-root/);
  // Remote slots pay one exec per read: reopen must not spend it on a pack with no launcher.
  assert.equal(supportReads, before);
});

test('reopen uses the applied --domain from the fixture sync record when rendering {{domain}}', async (t) => {
  const { fixtureSyncPaths } = await import('@farmslot/slot-config');
  const prevHome = process.env.FARMSLOT_HOME;
  const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'reopen-sync-domain-'));
  process.env.FARMSLOT_HOME = fakeHome;
  vars.fixtureOverrides = { 'runtime/reopen-browser.sh': 'domain-reopen.sh' };
  t.after(async () => {
    delete vars.fixtureOverrides;
    if (prevHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = prevHome;
    await rm(fakeHome, { recursive: true, force: true });
  });
  await writeFile(path.join(fixtures, 'domain-reopen.sh'), 'echo "domain={{domain}}"\n');
  const syncPaths = fixtureSyncPaths(vars.slotId);
  await mkdir(syncPaths.dir, { recursive: true });
  await writeFile(syncPaths.record, '{"state":"applied","domain":"spot","generation":"gen-1"}\n');
  const result = await slotReopen({ slotId: vars.slotId }, () => {});
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'domain=spot');
});
