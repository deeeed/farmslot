import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  isReservedSlotVarName,
  RESERVED_SLOT_VAR_NAMES,
  slotFixtureOverridesProblems,
  slotTemplateVarsProblems,
} from '@farmslot/protocol';

import {
  invalidateProjectVarsCache,
  loadSlotVars,
  type ProjectVars,
  type RawProjectJson,
  type SlotVars,
} from './config.js';
import { computeFixturePlan, fixtureOverrideFor, resolveFixtureOverridePath } from './fixtures.js';
import { expandTemplate, knownTemplatePlaceholders } from './hooks.js';

function slotVars(overrides: Partial<SlotVars> = {}): SlotVars {
  return {
    slotId: 'mme-2',
    machine: 'm',
    platform: 'cli',
    host: 'localhost',
    sshUser: 'x',
    osType: 'darwin',
    claudePath: '',
    codexPath: '',
    opencodePath: '',
    cursorPath: '',
    grokPath: '',
    dispatchCmd: '',
    recycleCmd: '',
    repo: '/repo',
    session: 'mme-2',
    slotMode: 'dispatch',
    slotEnabled: true,
    sshTarget: 'localhost',
    remoteRepo: '/repo',
    projectName: 'pack',
    resourceVars: { slot_id: 'mme-2', platform: 'cli' },
    ...overrides,
  };
}

function projectVars(fixturesDir: string, projectJson: RawProjectJson): ProjectVars {
  return {
    projectName: 'pack',
    projectConfig: path.join(fixturesDir, '..', 'project.json'),
    projectFixturesDir: fixturesDir,
    projectTemplatesDir: path.join(fixturesDir, '..', 'templates'),
    projectJson,
    runtimeDir: '.agent',
    artifactDir: '.task',
  };
}

const walletPack: RawProjectJson = {
  name: 'pack',
  vars: { wallet_label: 'shared', network: 'testnet' },
  fixtures: {
    templates: [
      { src: 'runtime/wallet-fixture.json', dst: '{{runtime_dir}}/wallet-fixture.json' },
      { src: 'runtime/notes.md', dst: '{{runtime_dir}}/notes.md' },
    ],
  },
};

function tempDir(t: test.TestContext, prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedPack(t: test.TestContext): string {
  const fixtures = path.join(tempDir(t, 'fixture-overrides-'), 'fixtures');
  mkdirSync(path.join(fixtures, 'runtime', 'wallets'), { recursive: true });
  writeFileSync(path.join(fixtures, 'runtime', 'wallet-fixture.json'), '{"account":"shared"}\n');
  writeFileSync(
    path.join(fixtures, 'runtime', 'notes.md'),
    'label={{wallet_label}} net={{network}}\n',
  );
  writeFileSync(
    path.join(fixtures, 'runtime', 'wallets', 'slot-2.json'),
    '{"account":"slot-2","label":"{{wallet_label}}"}\n',
  );
  return fixtures;
}

function withHome(t: test.TestContext, home: string): void {
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });
}

test('a pack-relative override replaces the default and renders slot vars over project vars', async (t) => {
  const fixtures = seedPack(t);
  const plan = await computeFixturePlan({
    slotVars: slotVars({
      fixtureOverrides: { '{{runtime_dir}}/wallet-fixture.json': 'runtime/wallets/slot-2.json' },
      templateVars: { wallet_label: 'hl-trader-2' },
    }),
    projectVars: projectVars(fixtures, walletPack),
  });
  assert.deepEqual(plan.files, [
    { dst: '.agent/wallet-fixture.json', content: '{"account":"slot-2","label":"hl-trader-2"}\n' },
    { dst: '.agent/notes.md', content: 'label=hl-trader-2 net=testnet\n' },
  ]);
  assert.deepEqual(plan.logs[0], {
    level: 'OVERRIDE',
    message: '.agent/wallet-fixture.json <- slot-2.json',
  });
});

test('~/ and absolute overrides resolve on the gateway host by expanded destination', async (t) => {
  const fixtures = seedPack(t);
  const home = tempDir(t, 'fixture-overrides-home-');
  withHome(t, home);
  mkdirSync(path.join(home, '.farmslot-dev', 'slot-fixtures'), { recursive: true });
  writeFileSync(path.join(home, '.farmslot-dev', 'slot-fixtures', 'hl-trader-2.json'), 'HOME\n');
  const absolute = path.join(tempDir(t, 'fixture-overrides-abs-'), 'notes.md');
  writeFileSync(absolute, 'ABSOLUTE\n');
  const plan = await computeFixturePlan({
    slotVars: slotVars({
      fixtureOverrides: {
        '.agent/wallet-fixture.json': '~/.farmslot-dev/slot-fixtures/hl-trader-2.json',
        '{{runtime_dir}}/notes.md': absolute,
      },
    }),
    projectVars: projectVars(fixtures, walletPack),
  });
  assert.deepEqual(
    plan.files.map((file) => file.content),
    ['HOME\n', 'ABSOLUTE\n'],
  );
});

test('a configured override that is missing fails closed instead of syncing the shared default', async (t) => {
  const fixtures = seedPack(t);
  await assert.rejects(
    computeFixturePlan({
      slotVars: slotVars({
        fixtureOverrides: { '.agent/wallet-fixture.json': 'runtime/wallets/absent.json' },
      }),
      projectVars: projectVars(fixtures, walletPack),
    }),
    (error: Error & { code?: string }) =>
      error.code === 'FIXTURE_OVERRIDE_MISSING' &&
      error.message ===
        `Slot mme-2 fixture override missing: ${path.join(fixtures, 'runtime/wallets/absent.json')}`,
  );
});

test('an override for no declared destination fails instead of being ignored', async (t) => {
  const fixtures = seedPack(t);
  await assert.rejects(
    computeFixturePlan({
      slotVars: slotVars({
        fixtureOverrides: { '.agent/typo.json': 'runtime/wallets/slot-2.json' },
      }),
      projectVars: projectVars(fixtures, walletPack),
    }),
    { code: 'FIXTURE_OVERRIDE_UNMATCHED' },
  );
});

test('an override replaces a compose entry even when its selection var is unset', async (t) => {
  const fixtures = seedPack(t);
  const plan = await computeFixturePlan({
    slotVars: slotVars({ fixtureOverrides: { 'CLAUDE.md': 'runtime/notes.md' } }),
    projectVars: projectVars(fixtures, {
      name: 'pack',
      fixtures: {
        templates: [
          { dst: 'CLAUDE.md', compose: { var: 'FLOW_TYPE', variants: { dev: 'missing.md' } } },
        ],
      },
    }),
  });
  assert.deepEqual(plan.files, [
    { dst: 'CLAUDE.md', content: 'label={{wallet_label}} net={{network}}\n' },
  ]);
});

test('override paths refuse traversal out of the pack fixtures', () => {
  assert.throws(() => resolveFixtureOverridePath('runtime/../../secret.json', '/pack/fixtures'), {
    code: 'INVALID_FIXTURE_OVERRIDE',
  });
  assert.equal(
    resolveFixtureOverridePath('runtime/wallets/slot-2.json', '/pack/fixtures'),
    '/pack/fixtures/runtime/wallets/slot-2.json',
  );
  assert.deepEqual(slotFixtureOverridesProblems({ '.agent/w.json': '../w.json' }), [
    `fixture_overrides[".agent/w.json"]: path must not contain '..' segments`,
  ]);
  assert.equal(slotFixtureOverridesProblems({ '.agent/w.json': '~bob/w.json' }).length, 1);
  assert.equal(slotFixtureOverridesProblems({ '../w.json': 'w.json' }).length, 1);
  assert.equal(slotFixtureOverridesProblems({ '.agent/w.json': 'w\n.json' }).length, 1);
  assert.equal(slotFixtureOverridesProblems({ '.agent/\tw.json': 'w.json' }).length, 1);
  assert.equal(slotFixtureOverridesProblems(['w.json']).length, 1);
  assert.deepEqual(slotFixtureOverridesProblems(undefined), []);
});

test('slot vars refuse reserved names, placeholders and control characters', () => {
  assert.ok(isReservedSlotVarName('SLOT_ID'));
  assert.ok(isReservedSlotVarName('run_id'));
  assert.equal(isReservedSlotVarName('wallet_label'), false);
  assert.deepEqual(slotTemplateVarsProblems({ wallet_label: 'hl-trader-2' }), []);
  assert.deepEqual(slotTemplateVarsProblems({ REPO: '/elsewhere' }), [
    'vars.REPO is reserved by Farmslot and cannot be set per slot',
  ]);
  assert.equal(slotTemplateVarsProblems({ 'wallet-label': 'x' }).length, 1);
  assert.equal(slotTemplateVarsProblems({ wallet_label: 'a\nb' }).length, 1);
  assert.equal(slotTemplateVarsProblems({ wallet_label: '{{slot_id}}' }).length, 1);
  assert.equal(slotTemplateVarsProblems({ wallet_label: 3 }).length, 1);
});

test('slot vars rank over project vars and under reserved slot values', (t) => {
  const fixtures = seedPack(t);
  const pv = projectVars(fixtures, {
    name: 'pack',
    vars: { wallet_label: 'shared', wallet_path: 'wallets/{{wallet_label}}.json' },
  });
  // Built directly: the loader refuses a reserved name, and expansion must hold even so.
  const vars = slotVars({ templateVars: { wallet_label: 'hl-trader-2', slot_id: 'evil' } });
  assert.equal(
    expandTemplate(
      '{{wallet_label}} {{WALLET_LABEL}} {{wallet_path}} {{slot_id}} {{SESSION}}',
      vars,
      pv,
    ),
    'hl-trader-2 hl-trader-2 wallets/hl-trader-2.json mme-2 mme-2',
  );
  assert.ok(knownTemplatePlaceholders(vars, pv).has('wallet_label'));
});

function pool(t: test.TestContext, slot: object): void {
  const root = tempDir(t, 'fixture-overrides-pool-');
  const previous = process.env.FARMSLOT_POOL_DIR;
  process.env.FARMSLOT_POOL_DIR = root;
  invalidateProjectVarsCache();
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_POOL_DIR;
    else process.env.FARMSLOT_POOL_DIR = previous;
    invalidateProjectVarsCache();
  });
  writeFileSync(
    path.join(root, 'm.json'),
    JSON.stringify({
      machine: 'm',
      host: 'localhost',
      ssh_user: 'u',
      platform: 'cli',
      project: '',
      slots: [{ id: 'a', repo: '/tmp/a', session: 'a', ...slot }],
    }),
  );
}

test('loadSlotVars carries valid overrides and keeps pools without them unchanged', async (t) => {
  pool(t, {
    fixture_overrides: { '.agent/wallet-fixture.json': '~/.farmslot-dev/slot-fixtures/a.json' },
    vars: { wallet_label: 'hl-trader-2' },
  });
  const vars = await loadSlotVars('a');
  assert.deepEqual(vars.fixtureOverrides, {
    '.agent/wallet-fixture.json': '~/.farmslot-dev/slot-fixtures/a.json',
  });
  assert.deepEqual(vars.templateVars, { wallet_label: 'hl-trader-2' });
});

test('loadSlotVars leaves both fields absent for a slot without overrides', async (t) => {
  pool(t, {});
  const vars = await loadSlotVars('a');
  assert.equal('fixtureOverrides' in vars, false);
  assert.equal('templateVars' in vars, false);
});

test('loadSlotVars refuses traversal, reserved vars and resource collisions', async (t) => {
  pool(t, {
    fixture_overrides: { '.agent/w.json': '../../w.json' },
    vars: { session: 'other', cdp_port_label: 'x', host_port: 'y' },
    resources: { browser: { host_port: 9 } },
  });
  await assert.rejects(loadSlotVars('a'), (error: Error & { code?: string }) => {
    assert.equal(error.code, 'INVALID_SLOT_OVERRIDES');
    assert.match(error.message, /'\.\.' segments/);
    assert.match(error.message, /vars\.session is reserved/);
    assert.match(error.message, /vars\.host_port collides with the slot resource field/);
    assert.doesNotMatch(error.message, /cdp_port_label/);
    return true;
  });
});

test('a pack-relative override that links out of the pack is refused, an in-pack link is not', async (t) => {
  const fixtures = seedPack(t);
  const outside = tempDir(t, 'fixture-outside-');
  writeFileSync(path.join(outside, 'secret.json'), '{"secret":true}\n');
  symlinkSync(
    path.join(outside, 'secret.json'),
    path.join(fixtures, 'runtime', 'wallets', 'link.json'),
  );
  symlinkSync(outside, path.join(fixtures, 'runtime', 'outside-dir'));
  symlinkSync(
    path.join(fixtures, 'runtime', 'wallets', 'slot-2.json'),
    path.join(fixtures, 'runtime', 'wallets', 'inside.json'),
  );
  const plan = (source: string) =>
    computeFixturePlan({
      slotVars: slotVars({ fixtureOverrides: { '.agent/wallet-fixture.json': source } }),
      projectVars: projectVars(fixtures, walletPack),
    });
  for (const source of ['runtime/wallets/link.json', 'runtime/outside-dir/secret.json']) {
    await assert.rejects(plan(source), { code: 'INVALID_FIXTURE_OVERRIDE' }, source);
  }
  assert.match((await plan('runtime/wallets/inside.json')).files[0].content, /"account":"slot-2"/);
  // An absolute path is the operator's own choice of file, links included.
  const absolute = await plan(path.join(fixtures, 'runtime', 'wallets', 'link.json'));
  assert.equal(absolute.files[0].content, '{"secret":true}\n');
});

test('pool.schema.json accepts exactly the slot override maps the shared validators accept', () => {
  const schema = JSON.parse(
    readFileSync(
      fileURLToPath(new URL('../../../schemas/pool.schema.json', import.meta.url)),
      'utf8',
    ),
  );
  const { fixture_overrides: overrides, vars } = schema.$defs.slot.properties;
  // JSON Schema 2020 patterns are ECMA-262 regexes in unicode mode, as Ajv compiles them.
  const matches = (rule: { pattern: string; minLength?: number }, value: string) =>
    value.length >= (rule.minLength ?? 0) && new RegExp(rule.pattern, 'u').test(value);
  const sources = [
    'runtime/w.json',
    '~/w.json',
    '/abs/w.json',
    '~',
    '~bob/w.json',
    '   ',
    ' w',
    '../w.json',
    'a/../w.json',
    'a/..',
    'a..b/w.json',
    'w\n.json',
    'a\u2028/../w.json',
    '\u2028',
    '\u2029w.json',
    '',
    '\u007f',
  ];
  for (const source of sources) {
    assert.equal(
      matches(overrides.additionalProperties, source),
      slotFixtureOverridesProblems({ '.agent/w.json': source }).length === 0,
      `source ${JSON.stringify(source)}`,
    );
  }
  const keys = [
    '.agent/w.json',
    '{{runtime_dir}}/w.json',
    '/abs',
    '~/x',
    '~',
    '../x',
    'a/../x',
    'a..b',
    '  ',
    '',
    '\tx',
    'a\u2028/../x',
    '\u2028',
  ];
  for (const key of keys) {
    assert.equal(
      matches(overrides.propertyNames, key),
      slotFixtureOverridesProblems({ [key]: 'w.json' }).length === 0,
      `key ${JSON.stringify(key)}`,
    );
  }
  const title = (name: string) =>
    name.replace(/(^|_)([a-z])/g, (_, sep, c) => sep + c.toUpperCase());
  const names = [...RESERVED_SLOT_VAR_NAMES].flatMap((name) => [
    name,
    name.toUpperCase(),
    title(name),
  ]);
  for (const name of [
    ...names,
    'wallet_label',
    'WALLET_LABEL',
    'slot_ids',
    '_x',
    '9a',
    'a-b',
    '',
  ]) {
    assert.equal(
      matches(vars.propertyNames, name),
      slotTemplateVarsProblems({ [name]: 'x' }).length === 0,
      `var name ${JSON.stringify(name)}`,
    );
  }
  for (const value of [
    'plain',
    '',
    '{{slot_id}}',
    '{{}}',
    'a{{b',
    '{{ open',
    'x}}',
    'a\nb',
    'a\u2028{{slot_id}}',
    '\u2029{{x}}',
  ]) {
    assert.equal(
      matches(vars.additionalProperties, value),
      slotTemplateVarsProblems({ wallet_label: value }).length === 0,
      `var value ${JSON.stringify(value)}`,
    );
  }
});

test('consumers read the verified file, not a link retargeted after the containment check', async (t) => {
  const fixtures = seedPack(t);
  const outside = tempDir(t, 'fixture-retarget-');
  writeFileSync(path.join(outside, 'secret.json'), '{"secret":true}\n');
  const link = path.join(fixtures, 'runtime', 'wallets', 'current.json');
  symlinkSync(path.join(fixtures, 'runtime', 'wallets', 'slot-2.json'), link);
  const override = await fixtureOverrideFor(
    slotVars({
      fixtureOverrides: { '.agent/wallet-fixture.json': 'runtime/wallets/current.json' },
    }),
    '{{runtime_dir}}/wallet-fixture.json',
    '.agent/wallet-fixture.json',
    fixtures,
  );
  unlinkSync(link);
  symlinkSync(path.join(outside, 'secret.json'), link);
  assert.equal(override?.path, path.join(fixtures, 'runtime', 'wallets', 'slot-2.json'));
  assert.match(readFileSync(override?.path ?? '', 'utf8'), /"account":"slot-2"/);
});

test('slotTemplateVarsProblems rejects case-equivalent keys and node-owned task commands', () => {
  const caseProblems = slotTemplateVarsProblems({
    wallet_label: 'a',
    WALLET_LABEL: 'b',
  });
  assert.ok(
    caseProblems.some((p) => p.includes('collides with vars.wallet_label')),
    `expected collision error, got ${JSON.stringify(caseProblems)}`,
  );
  for (const reserved of [
    'ac_cmd',
    'ARTIFACT_CHECK_CMD',
    'branch_update_script',
    'flow',
    'mark_cmd',
    'recipe_quality_feedback_cmd',
    'TEMPLATE',
  ]) {
    const problems = slotTemplateVarsProblems({ [reserved]: 'echo spoof' });
    assert.ok(
      problems.some((p) => p.includes('reserved')),
      `expected ${reserved} to be rejected`,
    );
  }
});

test('fixtureOverrideFor ignores inherited Object prototype keys', async (t) => {
  const fixtures = seedPack(t);
  const override = await fixtureOverrideFor(
    slotVars({
      fixtureOverrides: { '.agent/wallet-fixture.json': 'runtime/wallets/slot-2.json' },
    }),
    'constructor',
    'constructor',
    fixtures,
  );
  assert.equal(override, undefined);
});

test('fixtureSyncPaths isolates by FARMSLOT_HOME and encodes slashes and dots without collision', async () => {
  const { encodeFixtureSyncSlotKey, fixtureSyncPaths } = await import('./fixtures.js');
  const a = fixtureSyncPaths('slot-1', { FARMSLOT_HOME: '/tmp/farm-a' });
  const b = fixtureSyncPaths('slot-1', { FARMSLOT_HOME: '/tmp/farm-b' });
  assert.notEqual(a.record, b.record);
  assert.notEqual(a.lock, b.lock);
  assert.equal(a.dir, '/tmp/farm-a/state/fixture-sync');

  const slash = fixtureSyncPaths('team/slot-1', { FARMSLOT_HOME: '/tmp/farm-a' });
  const escaped = fixtureSyncPaths('team%2Fslot-1', { FARMSLOT_HOME: '/tmp/farm-a' });
  const traversal = fixtureSyncPaths('../escape', { FARMSLOT_HOME: '/tmp/farm-a' });
  assert.equal(path.dirname(slash.lock), a.dir);
  assert.equal(path.dirname(traversal.lock), a.dir);
  assert.notEqual(slash.record, escaped.record);
  assert.notEqual(
    encodeFixtureSyncSlotKey('team/slot-1'),
    encodeFixtureSyncSlotKey('team%2Fslot-1'),
  );
  // Case-insensitive filesystem safety: keys differing only by letter case stay distinct after folding.
  assert.notEqual(
    encodeFixtureSyncSlotKey('Slot-1').toLowerCase(),
    encodeFixtureSyncSlotKey('slot-1').toLowerCase(),
  );
});

test('computeFixturePlan rejects an expanded destination that escapes the checkout via a slot var', async (t) => {
  const fixtures = seedPack(t);
  const escapePack: RawProjectJson = {
    name: 'pack',
    fixtures: {
      templates: [
        { src: 'runtime/wallet-fixture.json', dst: '{{runtime_dir}}/{{subdir}}/out.json' },
      ],
    },
  };
  await assert.rejects(
    () =>
      computeFixturePlan({
        slotVars: slotVars({ templateVars: { subdir: '../../escape' } }),
        projectVars: projectVars(fixtures, escapePack),
      }),
    /escapes the slot checkout/,
  );
});

test('renderFixtureDirectory expands per-slot vars in directory files and skips test-artifacts', async (t) => {
  const { renderFixtureDirectory } = await import('./fixtures.js');
  const fixtures = seedPack(t);
  const staged = tempDir(t, 'fixture-dir-render-');
  mkdirSync(path.join(staged, 'nested'), { recursive: true });
  mkdirSync(path.join(staged, 'test-artifacts'), { recursive: true });
  writeFileSync(
    path.join(staged, 'nested', 'wallet.json'),
    '{"wallet":"{{wallet_label}}","domain":"{{domain}}"}\n',
  );
  writeFileSync(
    path.join(staged, 'test-artifacts', 'keep.json'),
    '{"wallet":"{{wallet_label}}"}\n',
  );
  await renderFixtureDirectory(
    staged,
    slotVars({ templateVars: { wallet_label: 'hl-dir-wallet' } }),
    projectVars(fixtures, walletPack),
    { domain: 'perps' },
  );
  assert.equal(
    readFileSync(path.join(staged, 'nested', 'wallet.json'), 'utf8'),
    '{"wallet":"hl-dir-wallet","domain":"perps"}\n',
  );
  assert.equal(
    readFileSync(path.join(staged, 'test-artifacts', 'keep.json'), 'utf8'),
    '{"wallet":"{{wallet_label}}"}\n',
  );
});
