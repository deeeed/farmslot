import assert from 'node:assert/strict';
import test from 'node:test';

import type { WebSocket } from 'ws';

import { withProjectSources } from '@farmslot/slot-config';

import { registerNode, unregisterByWs } from '../fleet/machine-registry.js';
import { makeVars } from '../runners/test-fixtures.js';
import { sourceTestLock, sourceTestMaterialization } from '../sources/source.test-support.js';

import type { ProjectVars } from './config.js';
import {
  buildMachineEnvPrefix,
  buildProjectCommandEnvPrefix,
  machineShellEnv,
  PINNED_HARNESS_PATH,
  projectCommandEnvOptions,
  resolveProjectCommandEnv,
  withMachineEnv,
  withProjectMachineEnv,
} from './project-env.js';

test('frozen launch bindings override slot paths before expansion without hiding other unresolved values', () => {
  const project = {
    command_env: {
      unset: ['LIBRARY'],
      domains: { trading: { set: { LIBRARY: '{{slot_library}}', DOMAIN: 'trading' } } },
    },
  };
  assert.deepEqual(
    resolveProjectCommandEnv(project, {
      domain: 'trading',
      overrides: { LIBRARY: '/frozen/library' },
    }),
    {
      unset: [],
      set: { LIBRARY: '/frozen/library', DOMAIN: 'trading' },
    },
  );
  assert.throws(
    () => resolveProjectCommandEnv(project, { domain: 'trading', overrides: { OTHER: '/frozen' } }),
    /unresolved placeholder/,
  );
});

test('command_env with no domain preserves the existing base output', () => {
  const project = {
    command_env: {
      unset: ['OLD_VALUE'],
      set: { SHARED: 'literal {{unchanged}}', QUOTED: "it's safe" },
      domains: {
        perps: { set: { LIBRARY: 'perps={{repo}}' } },
      },
    },
  };
  assert.equal(
    buildProjectCommandEnvPrefix(project),
    "unset OLD_VALUE && export SHARED='literal {{unchanged}}' && export QUOTED='it'\\''s safe'",
  );
});

test('domain command_env overlays base values and expands only domain set values', () => {
  const resolved = resolveProjectCommandEnv(
    {
      command_env: {
        unset: ['BASE_UNSET', 'RESTORED'],
        set: { SHARED: 'base', REMOVED: 'base' },
        domains: {
          perps: {
            unset: ['REMOVED'],
            set: { SHARED: 'domain', RESTORED: '{{repo}}/library' },
          },
        },
      },
    },
    {
      domain: 'perps',
      expandDomainValue: (value) => value.replace('{{repo}}', '/worker/repo'),
    },
  );
  assert.deepEqual(resolved, {
    unset: ['BASE_UNSET', 'REMOVED'],
    set: { SHARED: 'domain', RESTORED: '/worker/repo/library' },
  });
});

test('unknown domains apply only base command_env and unresolved domain placeholders fail', () => {
  const project = {
    command_env: {
      set: { SHARED: 'base' },
      domains: { perps: { set: { LIBRARY: '{{repo}}/library' } } },
    },
  };
  assert.deepEqual(resolveProjectCommandEnv(project, { domain: 'other' }), {
    unset: [],
    set: { SHARED: 'base' },
  });
  assert.throws(
    () => resolveProjectCommandEnv(project, { domain: 'perps' }),
    /contains an unresolved placeholder/,
  );
});

test('invalid domain environment names fail before command construction', () => {
  assert.throws(
    () =>
      buildProjectCommandEnvPrefix(
        {
          command_env: {
            domains: { perps: { set: { 'BAD-NAME': 'value' } } },
          },
        },
        { domain: 'perps' },
      ),
    /invalid variable name/,
  );
});

test('machine env exports pool.env values, quoted, ahead of the command', () => {
  assert.equal(
    buildMachineEnvPrefix({ MM_HARNESS_BIN: "/Users/me/it's/mm-harness", OTHER: 'x' }),
    "export MM_HARNESS_BIN='/Users/me/it'\\''s/mm-harness' && export OTHER='x'",
  );
  assert.equal(
    withMachineEnv('cd /repo && claude', { machineEnv: { MM_HARNESS_BIN: '/opt/mm-harness' } }),
    `export MM_HARNESS_BIN='/opt/mm-harness' && ${PINNED_HARNESS_PATH} && cd /repo && claude`,
  );
  assert.equal(withMachineEnv('cd /repo && claude', {}), 'cd /repo && claude');
  assert.equal(withMachineEnv('cd /repo && claude', { machineEnv: {} }), 'cd /repo && claude');
});

test('remote machine shells target the gateway URL their node dials, never a credential', () => {
  const ws = {} as WebSocket;
  const remote = { machine: 'fixture-remote-node', host: '10.0.0.9' };
  registerNode(
    remote.machine,
    1,
    ws,
    undefined,
    undefined,
    undefined,
    undefined,
    'ws://10.0.0.5:7777',
  );
  try {
    assert.deepEqual(machineShellEnv(remote), { GW_URL: 'ws://10.0.0.5:7777' });
    assert.equal(
      withMachineEnv('cd /repo && claude', remote),
      `export GW_URL='ws://10.0.0.5:7777' && cd /repo && claude`,
    );
    // An operator-pinned pool value wins over the node's own URL.
    assert.deepEqual(machineShellEnv({ ...remote, machineEnv: { GW_URL: 'wss://pinned' } }), {
      GW_URL: 'wss://pinned',
    });
    // Gateway-local slots keep the operator's CLI profile (and its credential).
    assert.deepEqual(machineShellEnv({ machine: remote.machine, host: 'localhost' }), {});
  } finally {
    unregisterByWs(ws);
  }
  assert.deepEqual(machineShellEnv(remote), {});
  for (const unsafe of ['ws://x; id', 'http://gw:7801', 'ws://user:secret@gw:7801']) {
    registerNode(remote.machine, 1, ws, undefined, undefined, undefined, undefined, unsafe);
    try {
      assert.deepEqual(machineShellEnv(remote), {});
    } finally {
      unregisterByWs(ws);
    }
  }
  // A URL that parses yet carries shell syntax is exported inert.
  registerNode(remote.machine, 1, ws, undefined, undefined, undefined, undefined, "ws://gw/'$(id)");
  try {
    assert.equal(withMachineEnv('true', remote), "export GW_URL='ws://gw/'\\''$(id)' && true");
  } finally {
    unregisterByWs(ws);
  }
});

test('a bound task resolves its named RECIPE_LIBRARY_PATH entries to the retained copies', () => {
  const project = {
    command_env: {
      domains: {
        perps: { set: { RECIPE_LIBRARY_PATH: 'perps={{perps}}:shared=/libraries/shared:/plain' } },
      },
    },
  };
  const options = {
    domain: 'perps',
    expandDomainValue: (value: string) => value.replace('{{perps}}', '/dev/recipe-perps'),
  };
  const pins = new Map([['perps', '/home/task-pins/p1/inputs/39/recipe-perps']]);
  assert.equal(
    resolveProjectCommandEnv(project, { ...options, taskLibraries: pins }).set.RECIPE_LIBRARY_PATH,
    'perps=/home/task-pins/p1/inputs/39/recipe-perps:shared=/libraries/shared:/plain',
  );
  assert.equal(
    resolveProjectCommandEnv(project, options).set.RECIPE_LIBRARY_PATH,
    'perps=/dev/recipe-perps:shared=/libraries/shared:/plain',
    'an unbound run keeps the shared checkout',
  );
  assert.equal(
    resolveProjectCommandEnv(project, {
      ...options,
      taskLibraries: pins,
      overrides: { RECIPE_LIBRARY_PATH: 'perps=/frozen' },
    }).set.RECIPE_LIBRARY_PATH,
    'perps=/frozen',
    'a frozen launch binding still wins',
  );
});

test('a trial selection leaves only its libraries in RECIPE_LIBRARY_PATH', () => {
  const project = {
    command_env: {
      unset: ['RECIPE_LIBRARY_PATH'],
      domains: {
        assets: {
          set: { RECIPE_LIBRARY_PATH: 'core=/lib/core:assets={{assets}}:/lib/plain', KEPT: 'yes' },
        },
      },
    },
  };
  const resolve = (names: string[], bound: Array<[string, string]> = [], domain = 'assets') =>
    resolveProjectCommandEnv(project, {
      domain,
      expandDomainValue: (value) => value.replace('{{assets}}', '/dev/assets'),
      taskLibraries: new Map([['assets', '/pin/ignored']]),
      selectedLibraries: { names, bound: new Map(bound) },
    });
  assert.deepEqual(resolve(['core']).set, {
    RECIPE_LIBRARY_PATH: 'core=/lib/core',
    RECIPE_LIBRARY_SELECTION: 'core',
    MM_HARNESS_LIBRARIES: 'core',
    KEPT: 'yes',
  });
  assert.equal(
    resolve(['assets', 'core'], [['assets', '/pin/assets']]).set.RECIPE_LIBRARY_PATH,
    'core=/lib/core:assets=/pin/assets',
    'project order and pinned copies are kept',
  );
  assert.equal(resolve(['plain']).set.RECIPE_LIBRARY_PATH, '/lib/plain');
  assert.equal(
    resolve(['core'], [['provider', '/provider']]).set.RECIPE_LIBRARY_PATH,
    'core=/lib/core:provider=/provider',
    'a library the task bound without a project entry is named too',
  );
  const none = resolve(['core'], [], 'other');
  assert.equal(none.set.RECIPE_LIBRARY_PATH, '', 'an inherited value is overridden');
  assert.deepEqual(none.unset, []);
});

test('CI home, checkout and isolated runs do not add roots to legacy machine commands', (t) => {
  const ciEnv = {
    HOME: '/home/runner',
    FARMSLOT_HOME: '/home/runner/.farmslot',
    FARMSLOT_ROOT: '/home/runner/work/farmslot/farmslot',
    FARMSLOT_RUNS_DIR: '/tmp/farmslot-test-runs-ci',
    FARMSLOT_TEST_TMP: '1',
  };
  for (const [name, value] of Object.entries(ciEnv)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  for (const host of ['localhost', 'remote.invalid']) {
    const vars = { machine: 'legacy-ci-node', host };
    assert.deepEqual(machineShellEnv(vars), {});
    assert.equal(withMachineEnv('grok --resume session', vars), 'grok --resume session');
    assert.equal(
      withMachineEnv('claude', { ...vars, machineEnv: { MM_HARNESS_BIN: '/node/provider' } }),
      `export MM_HARNESS_BIN='/node/provider' && ${PINNED_HARNESS_PATH} && claude`,
    );
  }
});

test('launch and accounting share slot/project expansion with an explicit domain override', () => {
  const vars = makeVars({ domain: 'other', resourceVars: { port: '1234' } });
  const project: ProjectVars = {
    projectName: 'fixture',
    projectConfig: '/fixture/project.json',
    projectFixturesDir: '/fixture/fixtures',
    projectTemplatesDir: '/fixture/templates',
    runtimeDir: '.runtime',
    artifactDir: '.task',
    projectJson: {
      reference_repos: {
        trading_library: { repo_url: 'https://example.invalid/library.git', local_name: 'recipes' },
      },
      vars: { library_label: '{{domain}}-{{slot_id}}' },
      command_env: {
        domains: {
          trading: {
            set: {
              RECIPE_LIBRARY_PATH: 'trading={{trading_library_repo}}',
              LIBRARY_CONTEXT: '{{library_label}}:{{runtime_dir}}:{{repo}}:{{port}}',
            },
          },
        },
      },
    },
  };
  const resolved = resolveProjectCommandEnv(
    project.projectJson,
    projectCommandEnvOptions(vars, project, 'trading'),
  );
  assert.deepEqual(resolved, {
    unset: [],
    set: {
      RECIPE_LIBRARY_PATH: 'trading=/tmp/recipes',
      LIBRARY_CONTEXT: 'trading-runner-local-test-1:.runtime:/tmp/repo:1234',
    },
  });
  const command = withProjectMachineEnv('true', vars, project.projectJson, project, 'trading');
  for (const [name, value] of Object.entries(resolved.set)) {
    assert.ok(command.includes(`export ${name}='${value}'`));
  }
});

test('a locked execution unsets pool package roots while legacy commands keep them', () => {
  const materialization = sourceTestMaterialization(sourceTestLock(), 'gateway');
  const sources = {
    project: 'demo',
    pack: materialization.lock.packBindings.demo,
    materialization,
  };
  const machineEnv = { MM_HARNESS_PACKAGE_ROOT: '/pool/harness', MM_HARNESS_BIN: '/pool/bin' };
  const vars = makeVars({ machineEnv });
  const projectJson = { command_env: { set: { MM_HARNESS_PACKAGE_ROOT: '/project/harness' } } };
  const legacy = withProjectMachineEnv('true', vars, projectJson);
  assert.match(legacy, /export MM_HARNESS_PACKAGE_ROOT='\/pool\/harness'/);
  assert.doesNotMatch(legacy, /unset/);
  const locked = withProjectSources(sources, () => ({
    shell: withProjectMachineEnv('true', vars, projectJson),
    env: machineShellEnv({ machineEnv }),
  }));
  assert.doesNotMatch(locked.shell, /\/pool\/harness/);
  assert.ok(
    locked.shell.indexOf("export MM_HARNESS_PACKAGE_ROOT='/project/harness'") <
      locked.shell.indexOf('unset MM_HARNESS_PACKAGE_ROOT'),
    'the machine unset runs after project defaults',
  );
  assert.match(locked.shell, /export MM_HARNESS_BIN='\/pool\/bin'/);
  assert.match(locked.shell, /export FARMSLOT_SOURCE_LOCK_DIGEST=/);
  assert.deepEqual(locked.env, { MM_HARNESS_BIN: '/pool/bin' });
});
