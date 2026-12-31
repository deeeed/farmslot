import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const realApp = path.resolve(scripts, '../..');
const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);
Object.assign(gitEnv, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'companion-release-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'apps/companion');
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  cpSync(scripts, path.join(app, 'scripts/release'), { recursive: true });
  for (const name of ['eas.json', 'package.json'])
    cpSync(path.join(realApp, name), path.join(app, name));
  // release.sh looks for the release tag of the current version.
  execFileSync('git', ['init', '-q', '-b', 'main', root], { env: gitEnv });
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', root], { env: gitEnv });
  cpSync(path.join(realApp, 'fastlane'), path.join(app, 'fastlane'), { recursive: true });
  const log = path.join(root, 'calls.jsonl');
  const store = path.join(root, 'store.json');
  const release = (code) => ({ status: 'completed', versionCodes: [String(code)] });
  writeFileSync(
    store,
    JSON.stringify({
      internal: { releases: [release(14)] },
      alpha: { releases: [release(14)] },
      edits: {},
      sequence: 0,
    }),
  );
  const key = path.join(root, 'fixture-account.json');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  writeFileSync(
    key,
    JSON.stringify({
      client_email: 'fixture@example.invalid',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    }),
    { mode: 0o600 },
  );
  const network = path.join(root, 'store-stub.mjs');
  writeFileSync(
    network,
    `import fs from 'node:fs';
globalThis.fetch=async(url,options)=>{
 if(url.includes('oauth2'))return new Response(JSON.stringify({access_token:'fixture-token'}));
 const suffix=new URL(url).pathname.split('/edits')[1];
 fs.appendFileSync(process.env.RELEASE_TEST_LOG,JSON.stringify({method:options.method,suffix})+'\\n');
 const s=JSON.parse(fs.readFileSync(process.env.RELEASE_TEST_STORE));let body={};
 if(options.method==='POST'&&suffix===''){const id=String(++s.sequence);s.edits[id]={internal:s.internal,alpha:s.alpha};body={id};}
 else if(suffix.endsWith(':commit')){const id=suffix.slice(1,-7);s.internal=s.edits[id].internal;s.alpha=s.edits[id].alpha;delete s.edits[id];}
 else {const [,id,,track]=suffix.split('/');if(options.method==='DELETE')delete s.edits[id];else if(options.method==='GET')body=s.edits[id][track];else {if(track!=='alpha')throw Error('unexpected track');s.edits[id][track]=JSON.parse(options.body);}}
 fs.writeFileSync(process.env.RELEASE_TEST_STORE,JSON.stringify(s));return new Response(JSON.stringify(body));
};\n`,
  );
  const easStubBody = `const fs=require('node:fs');const args=process.argv.slice(2);
const binName=require('node:path').basename(process.argv[1]);
fs.appendFileSync(process.env.RELEASE_TEST_LOG,JSON.stringify({bin:binName,args,promote:process.env.SUPPLY_TRACK_PROMOTE_TO})+'\\n');
if(binName==='npx'){
  if(args[0]!=='--yes'||!(args[1]||'').startsWith('eas-cli@')){console.error('unexpected npx args: '+args.join(' '));process.exit(2);}
  console.error('★ eas-cli@28.0.0 is now available.');
}
if(args.includes('build')||args.includes('build:list')){const pIdx=args.indexOf('--platform');const platform=(pIdx>=0?args[pIdx+1]:'android').toUpperCase();const status=process.env.RELEASE_TEST_BUILD_STATUS||'FINISHED';console.log(JSON.stringify([{id:'returned-'+platform.toLowerCase()+'-build-id',status,platform,buildProfile:'production',distribution:'STORE',appBuildVersion:'15'}]));}
if(args.includes('submit')){if(process.env.RELEASE_TEST_SUBMIT_FAIL)process.exit(9);const pIdx=args.indexOf('--platform');if(pIdx>=0&&args[pIdx+1]==='android'){const s=JSON.parse(fs.readFileSync(process.env.RELEASE_TEST_STORE));s.internal={releases:[{status:'completed',versionCodes:['15']}]};fs.writeFileSync(process.env.RELEASE_TEST_STORE,JSON.stringify(s));}}
`;
  writeFileSync(path.join(bin, 'npx'), `#!/usr/bin/env node\n${easStubBody}`, { mode: 0o755 });
  writeFileSync(path.join(bin, 'fastlane'), `#!/usr/bin/env node\n${easStubBody}`, { mode: 0o755 });
  writeFileSync(path.join(bin, 'custom-eas'), `#!/usr/bin/env node\n${easStubBody}`, {
    mode: 0o755,
  });
  writeFileSync(
    path.join(bin, 'yarn'),
    `#!/usr/bin/env node
console.error('unexpected yarn invocation: ' + process.argv.slice(2).join(' '));
process.exit(1);
`,
    { mode: 0o755 },
  );
  const run = (args = [], extra = {}, options = {}) => {
    const env = {
      ...process.env,
      PATH: bin + path.delimiter + process.env.PATH,
      NODE_OPTIONS: '--import ' + network,
      FARMSLOT_PLAY_SERVICE_ACCOUNT_KEY: key,
      RELEASE_TEST_LOG: log,
      RELEASE_TEST_STORE: store,
    };
    delete env.NODE_TEST_CONTEXT;
    delete env.EAS_CLI_BIN;
    delete env.FASTLANE_BIN;
    delete env.EAS_CLI_VERSION;
    Object.assign(env, extra);
    return spawnSync('/bin/bash', [path.join(app, 'scripts/release/release.sh'), ...args], {
      env,
      encoding: 'utf8',
      timeout: 15000,
      ...options,
    });
  };
  return {
    root,
    app,
    bin,
    run,
    calls: () =>
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    store: () => JSON.parse(readFileSync(store, 'utf8')),
  };
}

/** Commits the real native inputs to the fixture and optionally tags them as a shipped build. */
function nativeRepo(f, { tag } = {}) {
  const repoFile = (name) => path.join(f.root, name);
  for (const name of [
    'app.config.ts',
    'package.json',
    'deps',
    'modules',
    'plugins',
    'scripts/install-ghostty-prebuilts.mjs',
    'scripts/install-sherpa-prebuilts.mjs',
  ])
    cpSync(path.join(realApp, name), path.join(f.app, name), { recursive: true });
  for (const name of ['yarn.lock', '.yarn/patches'])
    cpSync(path.resolve(realApp, '../..', name), repoFile(name), { recursive: true });
  // The guard reads the manifests of the shared packages Companion uses.
  const lockfile = readFileSync(repoFile('yarn.lock'), 'utf8');
  for (const [, dir] of lockfile.matchAll(
    /^ {2}resolution: ".+@workspace:((?:packages|services)\/.+)"$/gm,
  ))
    cpSync(path.resolve(realApp, '../..', dir, 'package.json'), repoFile(`${dir}/package.json`));
  const git = (...args) =>
    execFileSync('git', args, { cwd: f.root, env: gitEnv, encoding: 'utf8' });
  const edit = (name, from, to) => {
    const before = readFileSync(repoFile(name), 'utf8');
    const after = before.replaceAll(from, to);
    assert.notEqual(after, before, `${name} holds ${from}`);
    writeFileSync(repoFile(name), after);
  };
  const setVersion = (version) =>
    edit('apps/companion/package.json', /"version": "[^"]+"/g, `"version": "${version}"`);
  setVersion('0.17.0');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('add', '-A', '--', '.', ':!apps/companion/fastlane');
  git('commit', '-q', '-m', 'chore: native build');
  if (tag) git('tag', tag);
  return { git, edit, setVersion, repoFile };
}

const companionEntry = /^"@farmslot\/mobile@workspace:[\s\S]*?\n\n/gm;
const updateOnly = ['--update-only', '--message', 'test', '--execute'];

test('default dry run shows production Android and both test tracks without calling tools', (t) => {
  const f = fixture(t);
  const result = f.run(['--message', 'test']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Variant: production/);
  assert.match(result.stdout, /Platform: android/);
  assert.match(
    result.stdout,
    /npx --yes eas-cli@18\.13\.0 build --platform android --profile production --non-interactive/,
  );
  assert.match(
    result.stdout,
    /npx --yes eas-cli@18\.13\.0 update --platform android --channel production --environment production/,
  );
  assert.match(
    result.stdout,
    /npx --yes eas-cli@18\.13\.0 submit --platform android --profile production --id/,
  );
  assert.doesNotMatch(result.stdout, /yarn dlx/);
  assert.match(result.stdout, /promote/);
  assert.doesNotMatch(result.stdout, /--platform ios/);
  assert.equal(f.store().sequence, 0);
});

test('EAS_CLI_VERSION and EAS_CLI_BIN override the default npx eas-cli invocation', (t) => {
  const f = fixture(t);
  const versionDry = f.run(['--platform', 'ios', '--skip-update'], {
    EAS_CLI_VERSION: '19.0.1',
  });
  assert.equal(versionDry.status, 0, versionDry.stderr);
  assert.match(
    versionDry.stdout,
    /npx --yes eas-cli@19\.0\.1 build --platform ios --profile production --non-interactive/,
  );
  assert.doesNotMatch(versionDry.stdout, /eas-cli@18\.13\.0|yarn dlx/);

  const versionExec = f.run(['--platform', 'ios', '--skip-update', '--execute'], {
    EAS_CLI_VERSION: '19.0.1',
  });
  assert.equal(versionExec.status, 0, versionExec.stderr);
  const versionCalls = f.calls().filter((entry) => entry.bin);
  assert.equal(versionCalls.length, 1);
  assert.equal(versionCalls[0].bin, 'npx');
  assert.deepEqual(versionCalls[0].args.slice(0, 3), ['--yes', 'eas-cli@19.0.1', 'build']);

  const customBin = path.join(f.bin, 'custom-eas');
  const binDry = f.run(['--platform', 'ios', '--skip-update'], {
    EAS_CLI_VERSION: '19.0.1',
    EAS_CLI_BIN: customBin,
  });
  assert.equal(binDry.status, 0, binDry.stderr);
  assert.match(binDry.stdout, /custom-eas build --platform ios --profile production/);
  assert.doesNotMatch(binDry.stdout, /npx --yes|eas-cli@|yarn dlx/);

  const binExec = f.run(['--platform', 'ios', '--submit', '--skip-update', '--execute'], {
    EAS_CLI_BIN: customBin,
  });
  assert.equal(binExec.status, 0, binExec.stderr);
  const calls = f.calls().filter((entry) => entry.bin === 'custom-eas');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args[0], 'build');
  assert.equal(calls[1].args[0], 'submit');
  assert.ok(calls[1].args.includes('returned-ios-build-id'));

  const relativeBinExec = f.run(
    ['--platform', 'ios', '--skip-update', '--execute'],
    { EAS_CLI_BIN: './bin/custom-eas' },
    { cwd: f.root },
  );
  assert.equal(relativeBinExec.status, 0, relativeBinExec.stderr);
  const relativeCalls = f.calls().filter((entry) => entry.bin === 'custom-eas');
  assert.equal(relativeCalls.length, 3);
  assert.equal(relativeCalls[2].args[0], 'build');
});

test('real script with stubbed EAS and Play uploads once, promotes the returned version and verifies both tracks', (t) => {
  const f = fixture(t);
  const result = f.run(['--execute', '--message', 'test']);
  assert.equal(result.status, 0, result.stderr);
  const commands = f
    .calls()
    .filter((entry) => entry.args)
    .map((entry) => entry.args);
  assert.equal(commands.filter((args) => args.includes('submit')).length, 1);
  const submit = commands.find((args) => args.includes('submit'));
  assert.ok(submit.includes('returned-android-build-id'));
  assert.ok(!submit.includes('--latest'));
  assert.ok(commands.find((args) => args.includes('build')).includes('--non-interactive'));
  const update = commands.find((args) => args.includes('update'));
  assert.equal(update[update.indexOf('--platform') + 1], 'android');
  for (const track of ['internal', 'alpha'])
    assert.deepEqual(f.store()[track].releases[0].versionCodes, ['15']);
  assert.match(result.stdout, /"internal":\[15\],"alpha":\[15\]/);
  assert.ok(!f.calls().some((entry) => /production|bundles|apks/.test(entry.suffix || '')));
});

test('submission failure stops before alpha promotion', (t) => {
  const f = fixture(t);
  const result = f.run(['--execute', '--skip-update'], { RELEASE_TEST_SUBMIT_FAIL: '1' });
  assert.equal(result.status, 9, result.stderr);
  assert.ok(!f.calls().some((entry) => entry.method === 'PUT'));
});

test('skip-build captures clean EAS list JSON and promotes its returned build', (t) => {
  const f = fixture(t);
  const result = f.run(['--execute', '--skip-build', '--skip-update']);
  assert.equal(result.status, 0, result.stderr);
  const commands = f
    .calls()
    .filter((entry) => entry.args)
    .map((entry) => entry.args);
  assert.ok(commands.some((args) => args.includes('build:list')));
  assert.ok(!commands.some((args) => args.includes('build')));
  assert.equal(commands.filter((args) => args.includes('submit')).length, 1);
  assert.ok(commands.find((args) => args.includes('submit')).includes('returned-android-build-id'));
  for (const track of ['internal', 'alpha'])
    assert.deepEqual(f.store()[track].releases[0].versionCodes, ['15']);
});

test('iOS requires the explicit platform and does not call Play', (t) => {
  const f = fixture(t);
  const result = f.run(['--platform', 'ios', '--message', 'test']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /build --platform ios/);
  assert.doesNotMatch(result.stdout, /play-tracks|submit|--platform android/);
  assert.notEqual(f.run(['--platform', 'all']).status, 0);
});

test('iOS with --submit waits for the build and submits its exact build id instead of --latest', (t) => {
  const f = fixture(t);
  const dry = f.run(['--platform', 'ios', '--submit', '--skip-update']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(
    dry.stdout,
    /build --platform ios --profile production --non-interactive --wait --json/,
  );
  assert.match(
    dry.stdout,
    /submit --platform ios --profile production --id \\<built-production-ios-id\\> --wait --non-interactive/,
  );
  assert.doesNotMatch(dry.stdout, /--latest|play-tracks/);

  const exec = f.run(['--platform', 'ios', '--submit', '--skip-update', '--execute']);
  assert.equal(exec.status, 0, exec.stderr);
  const commands = f
    .calls()
    .filter((entry) => entry.args)
    .map((entry) => entry.args);
  const build = commands.find((args) => args.includes('build'));
  assert.ok(build.includes('--wait'));
  assert.ok(build.includes('--json'));
  const submit = commands.find((args) => args.includes('submit'));
  assert.ok(submit.includes('--id'));
  assert.ok(submit.includes('returned-ios-build-id'));
  assert.ok(submit.includes('--wait'));
  assert.ok(!submit.includes('--latest'));
});

test('iOS --submit fails before updating or submitting when the awaited build did not finish cleanly', (t) => {
  const f = fixture(t);
  const result = f.run(['--platform', 'ios', '--submit', '--message', 'test', '--execute'], {
    RELEASE_TEST_BUILD_STATUS: 'CANCELED',
  });
  assert.notEqual(result.status, 0);
  const commands = f
    .calls()
    .filter((entry) => entry.args)
    .map((entry) => entry.args);
  assert.ok(!commands.some((args) => args.includes('update')));
  assert.ok(!commands.some((args) => args.includes('submit')));
});

test('preview iOS --submit is rejected before building or updating', (t) => {
  const f = fixture(t);
  const result = f.run(['--variant', 'preview', '--platform', 'ios', '--submit']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /preview iOS builds/);
});

test('iOS --skip-build --submit keeps --latest without invoking build', (t) => {
  const f = fixture(t);
  const result = f.run([
    '--platform',
    'ios',
    '--skip-build',
    '--skip-update',
    '--submit',
    '--execute',
  ]);
  assert.equal(result.status, 0, result.stderr);
  const commands = f
    .calls()
    .filter((entry) => entry.args)
    .map((entry) => entry.args);
  assert.ok(!commands.some((args) => args.includes('build')));
  const submit = commands.find((args) => args.includes('submit'));
  assert.ok(submit.includes('--latest'));
});

test('--update-only publishes one update to both platforms and never builds or submits', (t) => {
  const f = fixture(t);
  nativeRepo(f, { tag: 'companion-v0.17.0' });
  const result = f.run(['--update-only', '--message', 'test', '--execute']);
  assert.equal(result.status, 0, result.stderr);
  const commands = f.calls().map((entry) => entry.args);
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0].slice(2, 5), ['update', '--platform', 'all']);
  assert.ok(commands[0].includes('--non-interactive'));
  for (const extra of [['--submit'], ['--skip-update'], ['--platform', 'ios']])
    assert.notEqual(f.run(['--update-only', ...extra]).status, 0);
});

test('an update is allowed while native inputs match the tagged build', (t) => {
  const f = fixture(t);
  const repo = nativeRepo(f, { tag: 'companion-v0.17.0' });
  mkdirSync(path.join(f.app, 'src'));
  writeFileSync(path.join(f.app, 'src/screen.ts'), 'export const label = 1;\n');
  repo.edit('apps/companion/package.json', '"lint": "eslint src/"', '"lint": "eslint src"');
  // Not a Companion dependency, so its patch cannot reach the app.
  repo.edit('.yarn/patches/chokidar-npm-4.0.3-f401.patch', /$/g, '\n');
  // A build tool of a shared package, and formatting yarn.lock tolerates.
  repo.edit('yarn.lock', /(resolution: "typescript@npm:)[^"]+/g, '$199.0.0');
  repo.edit('yarn.lock', /^ {2}dependencies:$/gm, '  dependencies: ');
  repo.git('add', '-A', '--', 'apps', '.yarn', 'yarn.lock');
  repo.git('commit', '-q', '-m', 'feat: JavaScript only');
  const result = f.run(updateOnly);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Native inputs match companion-v0\.17\.0/);
  assert.equal(f.calls().length, 1);
});

function assertRefusesDrift(f, repo, cases) {
  for (const [named, change] of cases) {
    change();
    const result = f.run(updateOnly);
    assert.equal(result.status, 1, `${named} ${result.stdout}`);
    assert.match(result.stderr, /Native inputs changed since companion-v0\.17\.0/);
    assert.match(result.stderr, named);
    repo.git('checkout', '-q', '--', '.');
    repo.git('clean', '-qf', '--', 'apps/companion/deps');
  }
  assert.throws(() => f.calls(), { code: 'ENOENT' }, 'nothing was published');
}

test('an update is refused when a native dependency changed without a version bump', (t) => {
  const f = fixture(t);
  const repo = nativeRepo(f, { tag: 'companion-v0.17.0' });
  assertRefusesDrift(f, repo, [
    // A direct dependency, then one that moves only in yarn.lock.
    [
      /expo-camera/,
      () => repo.edit('yarn.lock', /(resolution: "expo-camera@npm:)[^"]+/g, '$199.0.0'),
    ],
    [
      /expo-modules-core/,
      () => repo.edit('yarn.lock', /(resolution: "expo-modules-core@npm:)[^"]+/g, '$199.0.0'),
    ],
    [
      /expo-battery/,
      () => {
        repo.edit(
          'apps/companion/package.json',
          '"devDependencies": {',
          '"devDependencies": {\n    "expo-battery": "1.0.0",',
        );
        repo.edit('yarn.lock', companionEntry, (entry) =>
          entry.replace('  dependencies:\n', '  dependencies:\n    expo-battery: "npm:1.0.0"\n'),
        );
        repo.edit(
          'yarn.lock',
          /$/g,
          '\n"expo-battery@npm:1.0.0":\n  resolution: "expo-battery@npm:1.0.0"\n',
        );
      },
    ],
    // Dropped from the tree without anything replacing it.
    [/expo-modules-core/, () => repo.edit('yarn.lock', /^ {4}expo-modules-core: .+\n/gm, '')],
  ]);
});

test('an update is refused when the app moves to a version another package already used', (t) => {
  const f = fixture(t);
  const repo = nativeRepo(f);
  const { dependencies } = JSON.parse(readFileSync(path.join(f.app, 'package.json'), 'utf8'));
  // Both versions stay in the tree before and after, only the app switches.
  for (const [name, range] of [
    ['expo-asset', dependencies['react-native-screens']],
    ['expo-font', '99.0.0'],
  ])
    repo.edit('yarn.lock', new RegExp(`^"${name}@npm[\\s\\S]*?  dependencies:\\n`, 'gm'), (entry) =>
      entry.concat(`    react-native-screens: "npm:${range}"\n`),
    );
  repo.edit(
    'yarn.lock',
    /$/g,
    '\n"react-native-screens@npm:99.0.0":\n  resolution: "react-native-screens@npm:99.0.0"\n',
  );
  repo.git('commit', '-qam', 'chore: two versions');
  repo.git('tag', 'companion-v0.17.0');
  assert.equal(f.run(['--update-only']).status, 0);

  repo.edit('apps/companion/package.json', /("react-native-screens": )"[^"]+"/g, '$1"99.0.0"');
  repo.edit('yarn.lock', companionEntry, (entry) =>
    entry.replace(/(react-native-screens: )"[^"]+"/, '$1"npm:99.0.0"'),
  );
  assert.match(f.run(['--update-only']).stderr, /react-native-screens/);
});

test('an update is refused when a native file changed without a version bump', (t) => {
  const f = fixture(t);
  const repo = nativeRepo(f, { tag: 'companion-v0.17.0' });
  const { dependencies } = JSON.parse(readFileSync(path.join(f.app, 'package.json'), 'utf8'));
  const routerPatch = dependencies['expo-router'].match(/\.yarn\/patches\/.+\.patch/)[0];
  const append = (name) => () => repo.edit(name, /$/g, '\n');
  const cases = [
    [/app\.config\.ts/, append('apps/companion/app.config.ts')],
    [/eas\.json/, append('apps/companion/eas.json')],
    [/install-ghostty-prebuilts/, append('apps/companion/scripts/install-ghostty-prebuilts.mjs')],
    [/install-sherpa-prebuilts/, append('apps/companion/scripts/install-sherpa-prebuilts.mjs')],
    [/withMetroPort\.cjs/, append('apps/companion/plugins/withMetroPort.cjs')],
    [/T3SourceText\.podspec/, append('apps/companion/modules/t3-source-text/T3SourceText.podspec')],
    [/deps\/new\.tgz/, () => writeFileSync(path.join(f.app, 'deps/new.tgz'), '')],
    [/expo-router.+\.patch/, append(routerPatch)],
    [
      /enriched-markdown/,
      () => repo.edit('apps/companion/package.json', '"enableMath": false', '"enableMath": true'),
    ],
    [
      /expo\.autolinking/,
      () =>
        repo.edit(
          'apps/companion/package.json',
          '"expo": {\n',
          '"expo": {\n    "autolinking": { "exclude": ["expo-video"] },\n',
        ),
    ],
  ];
  for (const [, change] of cases) change();
  const { stderr } = f.run(updateOnly);
  for (const [named] of cases) assert.match(stderr, named);
  for (const args of [['--update-only'], ['--skip-build', '--execute'], ['--execute']]) {
    const result = f.run(args);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /Native inputs changed/, `${args} is guarded too`);
  }
  assert.throws(() => f.calls(), { code: 'ENOENT' }, 'nothing was published');
});

test('an update is refused until the bumped version has a tagged native build', (t) => {
  const f = fixture(t);
  const repo = nativeRepo(f, { tag: 'companion-v0.17.0' });
  repo.setVersion('0.18.0');
  const untagged = f.run(updateOnly);
  assert.equal(untagged.status, 1);
  assert.match(untagged.stderr, /There is no companion-v0\.18\.0 tag/);
  repo.git('tag', 'companion-v0.18.0');
  const misplaced = f.run(updateOnly);
  assert.equal(misplaced.status, 1);
  assert.match(misplaced.stderr, /companion-v0\.18\.0 points at Companion 0\.17\.0/);
  assert.throws(() => f.calls(), { code: 'ENOENT' }, 'nothing was published');
  repo.git('tag', '-d', 'companion-v0.18.0');
  const firstBuild = f.run(['--platform', 'ios']);
  assert.equal(firstBuild.status, 0, firstBuild.stderr);
  assert.match(firstBuild.stdout, /this build starts 0\.18\.0/);
  const origin = path.join(f.root, 'origin.git');
  repo.git('clone', '-q', '--bare', '.', origin);
  execFileSync('git', ['-C', origin, 'tag', 'companion-v0.18.0'], { env: gitEnv });
  repo.git('remote', 'set-url', 'origin', origin);
  const refusesBuild = (message) => {
    const result = f.run(['--platform', 'ios', '--execute']);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, message);
  };
  refusesBuild(/exists on origin but not here/);
  rmSync(origin, { recursive: true });
  refusesBuild(/refusing this update\. git ls-remote/);
  // Without git there is no telling whether the version shipped.
  rmSync(path.join(f.root, '.git'), { recursive: true });
  refusesBuild(/refusing this update\. git tag/);
  assert.throws(() => f.calls(), { code: 'ENOENT' }, 'nothing was built or published');
});

test('an update is refused when yarn.lock does not match the dependencies', (t) => {
  const f = fixture(t);
  const repo = nativeRepo(f, { tag: 'companion-v0.17.0' });
  for (const [message, change] of [
    [
      /package\.json has 99\.0\.0\. Run yarn install/,
      () => repo.edit('apps/companion/package.json', /("zustand": )"[^"]+"/g, '$1"99.0.0"'),
    ],
    [
      /does not resolve expo-modules-core/,
      () => repo.edit('yarn.lock', /^"expo-modules-core@[\s\S]*?\n\n/gm, ''),
    ],
    [/has no entry for @farmslot\/mobile/, () => repo.edit('yarn.lock', companionEntry, '')],
  ]) {
    change();
    const result = f.run(updateOnly);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, message);
    repo.git('checkout', '-q', '--', '.');
  }
  assert.throws(() => f.calls(), { code: 'ENOENT' }, 'nothing was published');
});

test('--store-metadata plans the upload and runs fastlane only with --execute', (t) => {
  const f = fixture(t);
  for (const [platform, action] of [
    ['ios', 'deliver'],
    ['android', 'supply'],
  ]) {
    const dry = f.run(['--store-metadata', '--platform', platform]);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, new RegExp(`fastlane ${action}`));
    assert.match(dry.stdout, platform === 'ios' ? /draft version/ : /then publishes it/);
  }
  assert.throws(() => f.calls(), { code: 'ENOENT' }, 'a dry run calls no tool');

  const noKey = f.run(['--store-metadata', '--platform', 'ios', '--execute'], {
    APP_STORE_CONNECT_API_KEY_PATH: '',
  });
  assert.equal(noKey.status, 1);
  assert.match(noKey.stderr, /APP_STORE_CONNECT_API_KEY_PATH/);

  const run = f.run(['--store-metadata', '--execute'], { SUPPLY_TRACK_PROMOTE_TO: 'production' });
  assert.equal(run.status, 0, run.stderr);
  const [call, ...others] = f.calls();
  assert.equal(others.length, 0);
  assert.equal(call.bin, 'fastlane');
  assert.equal(call.args[0], 'supply');
  assert.equal(call.promote, undefined, 'an inherited fastlane option is dropped');
  assert.notEqual(f.run(['--store-metadata', '--submit']).status, 0);
});

test('--store-metadata refuses a listing the stores would reject', (t) => {
  const f = fixture(t);
  const listing = path.join(f.app, 'fastlane/play-metadata/en-US');
  writeFileSync(path.join(listing, 'short_description.txt'), 'x'.repeat(81));
  cpSync(path.join(listing, 'images/icon.png'), path.join(listing, 'images/featureGraphic.png'));
  rmSync(path.join(listing, 'images/phoneScreenshots'), { recursive: true });
  const tablet = path.join(listing, 'images/tenInchScreenshots');
  cpSync(path.join(listing, 'images/icon.png'), path.join(tablet, '01_home_tablet.png'));
  writeFileSync(path.join(tablet, 'old.jpg'), '');
  writeFileSync(path.join(tablet, '.DS_Store'), '');
  mkdirSync(path.join(f.app, 'fastlane/play-metadata/fr-FR'));
  symlinkSync(listing, path.join(f.app, 'fastlane/play-metadata/de-DE'));
  const result = f.run(['--store-metadata', '--execute']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /01_home_tablet\.png is 512x512/);
  assert.match(result.stderr, /old\.jpg is unexpected/);
  assert.match(result.stderr, /play-metadata\/fr-FR is unexpected/);
  assert.match(result.stderr, /play-metadata\/de-DE is unexpected/);
  assert.doesNotMatch(result.stderr, /DS_Store/);
  assert.match(result.stderr, /short_description\.txt has 81 characters, the limit is 80/);
  assert.match(result.stderr, /featureGraphic\.png is 512x512, expected 1024x500/);
  assert.match(result.stderr, /phoneScreenshots has 0 images/);
  assert.throws(() => f.calls(), { code: 'ENOENT' }, 'nothing was uploaded');

  writeFileSync(path.join(f.app, 'fastlane/metadata/en-US/keywords.txt'), 'é'.repeat(51));
  const ios = f.run(['--store-metadata', '--platform', 'ios']);
  assert.match(ios.stderr, /keywords\.txt has 102 bytes, the limit is 100/);
});

test('--message never takes the next option as its text', (t) => {
  const f = fixture(t);
  for (const args of [
    ['--message', '--update-only', '--execute'],
    ['--message', '-h', '--execute'],
    ['--message'],
  ]) {
    const result = f.run(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--message needs a value/);
  }
  assert.throws(() => f.calls(), { code: 'ENOENT' }, 'nothing ran');
});
