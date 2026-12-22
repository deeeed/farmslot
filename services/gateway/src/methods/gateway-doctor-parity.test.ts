import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type { NodeParityFacts } from '../../../../scripts/lib/node-parity-probe.mjs';

import {
  nodeDeployTarget,
  nodeParityChecks,
  type NodeParityReport,
  nodeParitySection,
} from './gateway-doctor-parity.js';
import { helper, nodeInstall, put } from './gateway-doctor-parity.test-support.js';

const facts = (changes: Partial<NodeParityFacts> = {}): NodeParityFacts => ({
  runtimes: {
    CORE_NODE_BIN: { bin: '/n/nodejs/26.12.1/bin', version: 'v26.12.1', yarnShim: true },
  },
  litellmKey: 'aaaa1111',
  modelsJson: 'bbbb2222',
  tokens: { GITHUB_TOKEN_OWNER: 'cccc3333' },
  skills: { sha: 'd'.repeat(40), dirty: false },
  captureHelper: '0.4.2',
  claudeLoggedIn: true,
  ...changes,
});
const node = (machine: string, changes?: Partial<NodeParityFacts>): NodeParityReport => ({
  machine,
  host: `${machine}.local`,
  skillsDir: '/skills',
  deploy: { instance: 'prod' },
  facts: facts(changes),
});

test('matching nodes pass every parity check', () => {
  const checks = nodeParityChecks([node('a'), node('b'), node('c')]);
  assert.deepEqual(
    checks.filter((check) => !check.ok || check.warn),
    [],
  );
  assert.equal(checks.length, 8);
});

test('each missing or drifted setting names the node and a fix command for it', () => {
  const broken = node('c', {
    runtimes: {
      CORE_NODE_BIN: { bin: '/n/nodejs/26.0.0/bin', version: 'v26.0.0', yarnShim: false },
    },
    litellmKey: null,
    modelsJson: 'eeee5555',
    tokens: {},
    skills: { sha: 'f'.repeat(40), dirty: false },
    captureHelper: '0.3.0',
    claudeLoggedIn: false,
  });
  const checks = new Map(
    nodeParityChecks([node('a'), node('b'), broken]).map((check) => [check.id, check]),
  );
  const expected: Record<string, [RegExp, RegExp]> = {
    'node:CORE_NODE_BIN': [
      /expected v26\.12\.1; c: v26\.0\.0/,
      /c\.local 'asdf install nodejs 26\.12\.1'/,
    ],
    'yarn:CORE_NODE_BIN': [
      /c: missing/,
      /corepack enable --install-directory .*26\.0\.0\/bin.* yarn/,
    ],
    'litellm-key': [/c: missing/, /scp -3p a\.local:\.config\/litellm\/api-key c\.local:/],
    'models-json': [/c: eeee5555/, /scp -3p a\.local:\.pi\/agent\/models\.json c\.local:/],
    'token:GITHUB_TOKEN_OWNER': [/c: missing/, /key-rotation\/GITHUB_TOKEN_OWNER c\.local:/],
    skills: [/c: f{12}/, /c\.local .*checkout d{40}/],
    'capture-helper': [/c: 0\.3\.0/, /deploy-node\.sh c/],
    'claude-auth': [/c: missing/, /ssh -t c\.local 'claude auth login'/],
  };
  assert.equal(checks.size, Object.keys(expected).length);
  for (const [id, [detail, hint]] of Object.entries(expected)) {
    const check = checks.get(id);
    assert.equal(check?.ok, false, id);
    assert.match(check?.detail ?? '', detail, id);
    assert.match(check?.hint ?? '', hint, id);
  }
});

const fixFor = (reports: NodeParityReport[], id: string) =>
  nodeParityChecks(reports).find((check) => check.id === id)?.fixes?.[0];
const manualReason = (reports: NodeParityReport[], id: string) => {
  const fix = fixFor(reports, id);
  return fix && 'manualReason' in fix ? fix.manualReason : undefined;
};
const action = (reports: NodeParityReport[], id: string) => {
  const fix = fixFor(reports, id);
  return fix && 'action' in fix ? fix.action : undefined;
};

test('safe repairs are typed actions for the node that differs', () => {
  const c = node('c', {
    runtimes: { CORE_NODE_BIN: { bin: '/n/bin', version: 'v26.12.1', yarnShim: false } },
    litellmKey: null,
    modelsJson: null,
    skills: { sha: 'f'.repeat(40), dirty: false },
    captureHelper: '0.3.0',
  });
  const nodes = [node('a'), node('b'), c];
  const hosts = { machine: 'c', sourceHost: 'a.local', targetHost: 'c.local' };
  assert.deepEqual(action(nodes, 'litellm-key'), {
    kind: 'copy-file',
    ...hosts,
    relativePath: '.config/litellm/api-key',
    secret: true,
  });
  assert.deepEqual(action(nodes, 'models-json'), {
    kind: 'copy-file',
    ...hosts,
    relativePath: '.pi/agent/models.json',
    secret: false,
  });
  assert.deepEqual(action(nodes, 'yarn:CORE_NODE_BIN'), {
    kind: 'corepack-enable',
    machine: 'c',
    targetHost: 'c.local',
    binDir: '/n/bin',
  });
  const sync = {
    kind: 'skills-sync',
    machine: 'c',
    targetHost: 'c.local',
    skillsDir: '/skills',
    baselineHost: 'a.local',
    baselineDir: '/skills',
    sha: 'd'.repeat(40),
    clone: false,
  };
  assert.deepEqual(action(nodes, 'skills'), sync);
  const absent = [node('a'), node('c', { skills: null })];
  assert.deepEqual(action(absent, 'skills'), { ...sync, clone: true });
  assert.deepEqual(action(nodes, 'capture-helper'), {
    kind: 'node-deploy',
    machine: 'c',
    instance: 'prod',
  });
});

test('a repair that needs an operator has a reason instead of an action', () => {
  const dirty = { sha: 'f'.repeat(40), dirty: true };
  const missing = { bin: '/gone', version: null, yarnShim: false };
  const cases: [string, NodeParityReport, RegExp][] = [
    ['claude-auth', node('c', { claudeLoggedIn: false }), /interactive/],
    ['skills', node('c', { skills: dirty }), /local changes/],
    ['skills', { ...node('c', { skills: null }), skillsDir: undefined }, /not configured/],
    ['node:CORE_NODE_BIN', node('c', { runtimes: { CORE_NODE_BIN: missing } }), /pool config/],
    ['yarn:CORE_NODE_BIN', node('c', { runtimes: { CORE_NODE_BIN: missing } }), /no working Node/],
    ['probe:c', { ...node('c'), facts: undefined, error: 'timed out' }, /could not be checked/],
    [
      'capture-helper',
      { ...node('c', { captureHelper: null }), deploy: nodeDeployTarget('c', '/x') },
      /token/,
    ],
    ['litellm-key', { ...node('c', { litellmKey: null }), host: '-oProxyCommand=x' }, /unsafe/],
  ];
  for (const [id, broken, reason] of cases)
    assert.match(manualReason([node('a'), node('b'), broken], id) ?? '', reason, id);

  const dirtyBaseline = [node('a', { skills: dirty }), node('c', { skills: null })];
  assert.match(manualReason(dirtyBaseline, 'skills') ?? '', /baseline checkout on a/);
  const loopback = [{ ...node('a'), host: 'me@localhost' }, node('c', { skills: null })];
  assert.match(manualReason(loopback, 'skills') ?? '', /loopback/);
});

test('without a majority no value is copied or replaced', () => {
  const nodes = [node('a'), node('b', { litellmKey: 'ffff9999' }), node('c', { litellmKey: null })];
  const fixes = nodeParityChecks(nodes).find(({ id }) => id === 'litellm-key')?.fixes ?? [];
  assert.deepEqual(
    fixes.map((fix) => [fix.machine, 'action' in fix]),
    [
      ['b', false],
      ['c', false],
    ],
  );
});

test('only a default instance on the gateway machine can be deployed unattended', () => {
  const self = { hostname: 'mac.local', home: '/Users/me' };
  assert.deepEqual(nodeDeployTarget('mac', '/Users/me/.farmslot', self), { instance: 'prod' });
  assert.deepEqual(nodeDeployTarget('mac', '/Users/me/.farmslot-dev', self), { instance: 'dev' });
  for (const home of ['/srv/test/farmslot', '/srv/.farmslot', undefined])
    assert.match(JSON.stringify(nodeDeployTarget('mac', home, self)), /default dev or prod/);
  assert.match(JSON.stringify(nodeDeployTarget('mini', '/Users/me/.farmslot', self)), /token-file/);
});

test('a 2-1-1 split is no majority', () => {
  const nodes = ['a', 'b', 'c', 'd'].map((name, index) =>
    node(name, { litellmKey: ['aaaa1111', 'aaaa1111', 'bbbb2222', 'cccc3333'][index] }),
  );
  const fixes = nodeParityChecks(nodes).find(({ id }) => id === 'litellm-key')?.fixes ?? [];
  assert.deepEqual(
    fixes.map((fix) => 'action' in fix),
    [false, false],
  );
});

test('fix commands survive spaces and a home-relative path', () => {
  const source = { ...node('a'), host: 'me@a.local', skillsDir: '/my work/skills' };
  const target = { ...node('b', { skills: null }), host: 'me@b.local', skillsDir: '~/my skills' };
  const check = nodeParityChecks([source, target]).find(({ id }) => id === 'skills');
  // What the node's shell receives once the operator's shell has read the hint.
  const hint = check?.hint ?? '';
  const words = execFileSync('sh', ['-c', `ssh() { printf '%s\\n' "$@"; }; ${hint}`], {
    encoding: 'utf8',
  });
  assert.equal(words, "me@b.local\ngit clone 'me@a.local:/my work/skills' ~/'my skills'\n");
});

test('a node that cannot be probed fails by name and does not hide the others', async () => {
  // Build parity has its own tests; this gateway reports no build to compare.
  const { checks } = await nodeParitySection(
    async () => [node('a'), { ...node('b'), facts: undefined, error: 'timed out' }],
    {},
  );
  assert.deepEqual(
    checks.filter((check) => !check.ok).map(({ id, detail }) => ({ id, detail })),
    [{ id: 'probe:b', detail: 'timed out' }],
  );
});

const probeFile = fileURLToPath(
  new URL('../../../../scripts/lib/node-parity-probe.mjs', import.meta.url),
);

function runProbe(request: object, env: NodeJS.ProcessEnv): string {
  return execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { main } from ${JSON.stringify(probeFile)}; console.log(JSON.stringify(await main(JSON.parse(process.argv[1]))));`,
      JSON.stringify(request),
    ],
    { encoding: 'utf8', env },
  );
}

test('the probe reports the capture-helper the node service resolves, not the bundled one', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'node-parity-helper-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await nodeInstall(path.join(home, 'node'));
  await helper(path.join(home, 'node/packages/capture-helper/native/capture-helper'), '0.4.2');
  await helper(path.join(home, 'override/capture-helper'), '0.3.9');
  const helperOf = (env: NodeJS.ProcessEnv = {}, nodeRoot = '~/node') =>
    (
      JSON.parse(
        runProbe(
          { nodeBins: {}, nodeRoot, captureHelperOnly: true },
          { HOME: home, PATH: '/usr/bin:/bin', ...env },
        ),
      ) as Pick<NodeParityFacts, 'captureHelper'>
    ).captureHelper;

  assert.equal(helperOf(), '0.4.2', 'the install workspace binary precedes the bundled one');
  // A blind trial links the file the service runs (blind-trial.ts).
  assert.deepEqual(
    JSON.parse(
      runProbe(
        { nodeBins: {}, nodeRoot: '~/node', captureHelperOnly: true },
        { HOME: home, PATH: '/usr/bin:/bin' },
      ),
    ),
    {
      captureHelper: '0.4.2',
      captureHelperPath: path.join(
        await realpath(home),
        'node/packages/capture-helper/native/capture-helper',
      ),
    },
  );
  const override = path.join(home, 'override/capture-helper');
  assert.equal(helperOf({ CAPTURE_HELPER_PATH: override }), '0.3.9');
  assert.equal(helperOf({ SITEED_CAPTURE_HELPER_BIN: override }), '0.3.9');
  // Every rule of the service's resolver applies, including its checkout override.
  await helper(path.join(home, 'checkout/packages/capture-helper/native/capture-helper'), '0.5.0');
  const checkout = path.join(home, 'checkout');
  assert.equal(helperOf({ FARMSLOT_CAPTURE_HELPER_REPO_ROOT: checkout }), '0.5.0');
  // A configured override that cannot run is what the service runs too: no silent fallback.
  await put(path.join(home, 'broken'), '#!/bin/sh\nexit 1\n');
  assert.equal(helperOf({ CAPTURE_HELPER_PATH: path.join(home, 'broken') }), null);
  // An install without that resolver (unknown or older) still honors the service's overrides.
  assert.equal(helperOf({ CAPTURE_HELPER_PATH: override }, '~/absent'), '0.3.9');
  assert.equal(helperOf({ SITEED_CAPTURE_HELPER_BIN: override }, '~/absent'), '0.3.9');
  // Then PATH; the version is the helper's own, not another version field it prints.
  const onPath = '#!/bin/sh\necho \'{"osVersion":"27.2.1","version":"0.6.0"}\'\n';
  await put(path.join(home, 'bin/capture-helper'), onPath);
  assert.equal(helperOf({ PATH: `${home}/bin:/usr/bin:/bin` }, '~/absent'), '0.6.0');
  // ...naming the file PATH runs, past an entry that cannot run, so a blind trial can link it.
  await put(path.join(home, 'stale/capture-helper'), onPath, 0o644);
  assert.deepEqual(
    JSON.parse(
      runProbe(
        { nodeBins: {}, nodeRoot: '~/absent', captureHelperOnly: true },
        { HOME: home, PATH: `${home}/stale:${home}/bin:/usr/bin:/bin` },
      ),
    ),
    { captureHelper: '0.6.0', captureHelperPath: path.join(home, 'bin/capture-helper') },
  );
  // A relative entry counts from the home the helper runs in, and keeps its place.
  await put(path.join(home, 'first/capture-helper'), onPath.replace('0.6.0', '0.6.1'));
  assert.deepEqual(
    JSON.parse(
      runProbe(
        { nodeBins: {}, nodeRoot: '~/absent', captureHelperOnly: true },
        { HOME: home, PATH: `first:${home}/bin:/usr/bin:/bin` },
      ),
    ),
    { captureHelper: '0.6.1', captureHelperPath: path.join(home, 'first/capture-helper') },
  );
  // Without PATH the system default applies, never the home the helper runs in.
  await put(path.join(home, 'capture-helper'), onPath);
  assert.deepEqual(
    JSON.parse(
      runProbe({ nodeBins: {}, nodeRoot: '~/absent', captureHelperOnly: true }, { HOME: home }),
    ),
    { captureHelper: null, captureHelperPath: null },
  );
});

test('the probe reports fingerprints and sign-in state, never secrets or account details', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'node-parity-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const write = async (file: string, content: string, mode = 0o600) => {
    await mkdir(path.dirname(path.join(home, file)), { recursive: true });
    await writeFile(path.join(home, file), content);
    await chmod(path.join(home, file), mode);
  };
  await write('.config/litellm/api-key', 'litellm-secret\n');
  await write('.config/key-rotation/GITHUB_TOKEN_OWNER', 'github-secret\n');
  await write('.config/key-rotation/NPM_TOKEN', 'npm-secret\n');
  await write('.pi/agent/models.json', '{"apiKey":"models-secret"}');
  await write(
    'bin/claude',
    '#!/bin/sh\necho \'{"loggedIn":true,"email":"person@example.com"}\'\n',
    0o755,
  );
  await write('lib/corepack/dist/yarn.js', '');
  await symlink('../lib/corepack/dist/yarn.js', path.join(home, 'bin/yarn'));
  await symlink(process.execPath, path.join(home, 'bin/node'));

  const stdout = runProbe(
    { nodeBins: { CORE_NODE_BIN: '~/bin' }, skillsDir: '~/absent' },
    { HOME: home, PATH: `${home}/bin:/usr/bin:/bin` },
  );
  assert.doesNotMatch(stdout, /secret|person@example/);
  const found = JSON.parse(stdout) as Omit<NodeParityFacts, 'captureHelper'>;
  assert.match(found.litellmKey ?? '', /^[0-9a-f]{8}$/);
  assert.match(found.modelsJson ?? '', /^[0-9a-f]{8}$/);
  assert.deepEqual(Object.keys(found.tokens), ['GITHUB_TOKEN_OWNER']);
  assert.deepEqual(found.runtimes.CORE_NODE_BIN, {
    bin: path.join(home, 'bin'),
    version: process.version,
    yarnShim: true,
  });
  assert.equal(found.skills, null);
  assert.equal(found.claudeLoggedIn, true);
});
