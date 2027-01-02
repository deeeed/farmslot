import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildSync } from 'esbuild';

// The deploy's drain stage, fast and on its own; it runs wherever this suite runs.
import './deploy-node-drain.test.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const protocolTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'node-deploy-protocol-'));
after(() => fs.rmSync(protocolTemp, { recursive: true, force: true }));
const farmPathsModule = path.join(protocolTemp, 'farm-paths.mjs');
buildSync({
  entryPoints: [path.join(repo, 'packages/protocol/src/node/farm-paths.ts')],
  outfile: farmPathsModule,
  bundle: true,
  platform: 'node',
  format: 'esm',
});
const { legacyCliBinDirs } = await import(pathToFileURL(farmPathsModule).href);
// The node's compiled token check, as the deploy runs it from the synced dist/.
const nodeTokenCheck = buildSync({
  entryPoints: [path.join(repo, 'services/node/src/check-node-token.ts')],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
}).outputFiles[0].text;

// Both the platform matrix and owner cases read generated plists on Linux CI.
const readRenderedPlist = (file) =>
  JSON.parse(
    execFileSync(
      'python3',
      [
        '-c',
        'import plistlib,json,sys; print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))))',
        file,
      ],
      { encoding: 'utf8' },
    ),
  );

// A checkout copy holding the deploy script, the worker prefix it reads, and
// the workspace packages the node bundles. It is removed when its scope (a test,
// or the file for a shared one) ends, however that ends.
const deployFixture = (t, prefix) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    const pidFile = path.join(root, 'home/tmux-worker.pid');
    if (fs.existsSync(pidFile)) {
      try {
        process.kill(-Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const write = (relative, content, executable = false) => {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { mode: executable ? 0o755 : 0o644 });
  };
  for (const relative of [
    'scripts/deploy-node.sh',
    'scripts/build-dist-atomic.mjs',
    'scripts/finish-dist-build.mjs',
    'scripts/build-meta.mjs',
    'scripts/lib/worker-env-prefix.sh',
    'scripts/lib/tmux-bin.sh',
    'scripts/lib/node-cli-refresh.sh',
    'scripts/lib/node-token.sh',
    'scripts/lib/node-gateway-url.sh',
    'scripts/lib/drain-gateway-url.sh',
    'scripts/lib/node-member-machine.sh',
    'scripts/lib/systemd-unit-env.sh',
    'scripts/lib/launchd-reload.sh',
    'scripts/deploy-node-drain.sh',
    'scripts/lib/gateway-alias.cjs',
    'scripts/lib/deploy-paths.mts',
    'services/node/package.json',
  ])
    write(relative, fs.readFileSync(path.join(repo, relative)));
  // Built dist/ and its atomic builds stay out of git, as in the checkout.
  write(
    '.gitignore',
    fs
      .readFileSync(path.join(repo, '.gitignore'), 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('packages/*/'))
      .join('\n'),
  );
  for (const name of [
    'protocol',
    'capabilities',
    'agent-runtime',
    'skills',
    'slot-config',
    'adapter-sdk',
    'recipe-runner',
  ]) {
    write(
      `packages/${name}/package.json`,
      fs.readFileSync(path.join(repo, 'packages', name, 'package.json')),
    );
    fs.mkdirSync(path.join(root, 'packages', name, 'dist'), { recursive: true });
  }
  for (const name of ['farm-paths.ts', 'farm-paths-storage.ts', 'farmslot-home.ts'])
    write(
      `packages/protocol/src/node/${name}`,
      fs.readFileSync(path.join(repo, 'packages/protocol/src/node', name)),
    );
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  fs.symlinkSync(path.join(repo, 'node_modules/tsx'), path.join(root, 'node_modules/tsx'), 'dir');
  write(
    'packages/protocol/dist/node/slot-by-repo.js',
    buildSync({
      entryPoints: [path.join(repo, 'packages/protocol/src/node/slot-by-repo.ts')],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'esm',
    }).outputFiles[0].text,
  );
  // The node's own build, which the fake tsc copies into place like the packages' dist/.
  write('services/node/dist/index.js', 'export {};\n');
  write('services/node/dist/check-node-token.js', nodeTokenCheck);
  write('node-token', 'fixture-node-credential');
  // tsc for the atomic dist builds: logs the package it builds and emits the current dist
  // (plus a BUILT stamp) into the requested outDir.
  write('bin/tsc-stub.cjs', FAKE_TSC);
  write('bin/tsc', '#!/bin/sh\nexec node "$(dirname "$0")/tsc-stub.cjs" "$@"\n', true);
  return { root, write };
};

const FAKE_TSC = `const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const home = process.env.FAKE_TSC_HOME || process.env.HOME;
fs.appendFileSync(path.join(home, 'tsc.log'), path.basename(process.cwd()) + '\\n');
if (fs.existsSync(path.join(home, 'tsc-fails'))) process.exit(1);
if (fs.existsSync(path.join(home, 'tsc-fails-' + path.basename(process.cwd())))) process.exit(1);
// An edit while the compiler runs.
if (fs.existsSync(path.join(home, 'tsc-mutates'))) fs.appendFileSync('src/index.ts', '// edited\\n');
const out = args[args.indexOf('--outDir') + 1];
if (fs.existsSync('dist')) fs.cpSync('dist', out, { recursive: true, dereference: true });
else fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'BUILT'), String(process.hrtime.bigint()));
`;

// The deploy installs the node CLI from a committed revision of its checkout.
// Signing and hooks from the user's git config must not reach fixture commits.
const commitFixture = (root) => {
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=fixture',
        '-c',
        'user.email=fixture@example.com',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd: root, stdio: 'ignore' },
    );
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'fixture');
};

// Removed once the file's tests are done: fixtures that several tests share.
const fileCleanups = [];
after(() => {
  for (const cleanup of fileCleanups) cleanup();
});
const fileScope = { after: (cleanup) => fileCleanups.push(cleanup) };

// ssh [-o option]... host command: keep the documents the deploy streams over
// stdin and answer its remote probes for the platform and capture mode under test.
const RENDER_SSH = `#!/bin/bash
while [ "$1" = -o ]; do shift 2; done
shift
command="$*"
IFS= read -r -d '' body
case $body in
  '<?xml'*) printf '%s' "$body" > "$RENDER_ROOT/service.plist" ;;
  '[Unit]'*) printf '%s' "$body" > "$RENDER_ROOT/service.unit" ;;
  *) [[ $command != */package.json ]] || printf '%s' "$body" > "$RENDER_ROOT/standalone-package.json" ;;
esac
case $command in
  'uname -s') echo "$RENDER_OS" ;;
  'echo $HOME') echo /home/node-validation ;;
  'id -u') echo 501 ;;
  *'SHELL:-/bin/sh'*) if [ "$RENDER_OS" = Darwin ]; then echo /bin/zsh; else echo /bin/bash; fi ;;
  *'which yarn'*) echo no ;;
  'test -d '*) exit 1 ;;
  'test -f '*.plist*) [[ $RENDER_CAPTURE_MODE =~ ^(retained|legacy-bundled|missing-key|corrupt)$ ]] ;;
  '/usr/bin/plutil -extract EnvironmentVariables.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID '*)
    printf '%s\n' "$command" >> "$RENDER_ROOT/native-owner-probes"
    [ -n "$RENDER_NATIVE_OWNER" ] || exit 1
    [[ $command == *' -o /dev/null '* ]] || printf '%s\n' "$RENDER_NATIVE_OWNER"
    ;;
  *' FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID '*.service*)
    printf '%s\n' "$command" >> "$RENDER_ROOT/native-owner-probes"
    if [ "$RENDER_CAPTURE_MODE" = unreadable ]; then
      echo "PermissionError: permission denied" >&2
      exit 1
    fi
    if [ "$RENDER_CAPTURE_MODE" = bundled ]; then
      exit 0
    fi
    unit_file="$RENDER_ROOT/existing.service"
    if [ -n "$RENDER_NATIVE_OWNER_UNIT" ]; then
      printf '%s\n' "$RENDER_NATIVE_OWNER_UNIT" > "$unit_file"
    elif [ "$RENDER_CAPTURE_MODE" = retained ] && [ -n "$RENDER_NATIVE_OWNER" ]; then
      printf '[Service]\nEnvironment="FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID=%s"\n' "$RENDER_NATIVE_OWNER" > "$unit_file"
    else
      printf '[Service]\nEnvironment=GATEWAY_URL=ws://127.0.0.1:7777\n' > "$unit_file"
    fi
    # Execute the exact remote python3 snippet deploy-node.sh sends against our fixture unit file.
    eval "$(printf '%s' "$command" | sed "s|/home/node-validation/.config/systemd/user/[^ ]*\.service|$unit_file|g")"
    ;;
  '/usr/bin/plutil -lint '*) [ "$RENDER_CAPTURE_MODE" != corrupt ] ;;
  *'repaired capture-helper execute permission'*)
    # Execute the exact remote repair against the fixture's bundled binary.
    eval "$(printf '%s' "$command" | sed "s|/home/node-validation/farmslot-node|$RENDER_ROOT/remote|g")"
    ;;
  '/usr/bin/plutil -extract EnvironmentVariables.CAPTURE_HELPER_PATH '*)
    if [ "$RENDER_CAPTURE_MODE" = retained ]; then
      echo /opt/homebrew/bin/capture-helper
    elif [ "$RENDER_CAPTURE_MODE" = legacy-bundled ]; then
      echo /home/node-validation/farmslot-node/node_modules/@siteed/capture-helper/native/capture-helper
    else
      exit 1
    fi
    ;;
  '/usr/bin/plutil -extract '*) exit 1 ;;
esac
`;

// The deploy only reads its checkout, so the render cases share one, built by
// the first case to run; each case renders into its own directory.
const renderCheckouts = new Map();
const sharedRenderCheckout = (nativeOwnerDefault) => {
  if (renderCheckouts.has(nativeOwnerDefault)) return renderCheckouts.get(nativeOwnerDefault);
  const { root, write } = deployFixture(fileScope, 'node-deploy-render-');
  write('bin/ssh', RENDER_SSH, true);
  // These succeed doing nothing, as the bare binary: no shell to start per call.
  for (const command of ['rsync', 'yarn', 'sleep'])
    fs.symlinkSync('/usr/bin/true', path.join(root, 'bin', command));
  if (nativeOwnerDefault !== undefined)
    write('.env.local-auth', `FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID=${nativeOwnerDefault}\n`);
  commitFixture(root);
  renderCheckouts.set(nativeOwnerDefault, root);
  return root;
};

// Execute the actual deployment script with remote side effects replaced by command stubs.
// This proves generated service documents, not remote installation or runner execution.
for (const platform of ['Darwin', 'Linux']) {
  for (const native of [false, true]) {
    for (const captureMode of platform === 'Darwin'
      ? ['bundled', 'retained', 'legacy-bundled', 'override', 'ambient', 'missing-key', 'corrupt']
      : ['bundled']) {
      test(`deploy-node renders ${platform} service with native=${native}, capture=${captureMode}`, (t) => {
        const root = sharedRenderCheckout();
        const output = fs.mkdtempSync(path.join(os.tmpdir(), 'node-deploy-render-out-'));
        t.after(() => fs.rmSync(output, { recursive: true, force: true }));
        const env = {
          ...process.env,
          PATH: `${root}/bin:${process.env.PATH}`,
          RENDER_ROOT: output,
          RENDER_OS: platform,
          RENDER_CAPTURE_MODE: captureMode,
          // A path on the deploying machine: no remote service definition may carry it.
          CAPTURE_HELPER_PATH: ['override', 'ambient', 'retained'].includes(captureMode)
            ? '/stale/local/capture-helper'
            : '',
          FARMSLOT_NODE_PATH: platform === 'Darwin' ? '/opt/homebrew/bin/node' : '/usr/bin/node',
          FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: native ? 'fixture-owner' : '',
          FARMSLOT_NODE_INSTANCE: 'prod',
        };
        const deploy = () =>
          execFileSync(
            'bash',
            [
              path.join(root, 'scripts/deploy-node.sh'),
              'fixture-machine',
              '127.0.0.1',
              '--node-token-file',
              path.join(root, 'node-token'),
              ...(captureMode === 'override'
                ? ['--capture-helper-path', '/opt/qa & helpers/capture-helper']
                : []),
            ],
            {
              env,
              cwd: root,
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
              timeout: 30000,
            },
          );
        // Installed without its postinstall: the bundled binary has no execute bit.
        const bundled = path.join(output, 'remote/node_modules/@farmslot/capture-helper/native');
        fs.mkdirSync(bundled, { recursive: true });
        fs.writeFileSync(path.join(bundled, 'capture-helper'), '', { mode: 0o644 });
        if (captureMode === 'corrupt') {
          assert.throws(deploy, (error) => {
            assert.match(String(error.stderr), /cannot read a valid service plist/);
            return true;
          });
          assert.equal(fs.existsSync(path.join(output, 'service.plist')), false);
          return;
        }
        deploy();
        let args;
        let servicePath;
        if (platform === 'Darwin') {
          const document = readRenderedPlist(path.join(output, 'service.plist'));
          assert.equal(
            document.EnvironmentVariables.CAPTURE_HELPER_PATH,
            captureMode === 'override'
              ? '/opt/qa & helpers/capture-helper'
              : captureMode === 'retained'
                ? '/opt/homebrew/bin/capture-helper'
                : '/home/node-validation/farmslot-node/node_modules/@farmslot/capture-helper/native/capture-helper',
          );
          assert.equal(fs.statSync(path.join(bundled, 'capture-helper')).mode & 0o777, 0o755);
          args = document.ProgramArguments;
          servicePath = document.EnvironmentVariables.PATH;
          // A reload leaves the node's helpers and detached Chat hosts to its SIGTERM cleanup.
          assert.equal(document.AbandonProcessGroup, true);
          assert.equal(
            document.EnvironmentVariables.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID,
            native ? 'fixture-owner' : undefined,
          );
        } else {
          const unit = fs.readFileSync(path.join(output, 'service.unit'), 'utf8');
          // A restart signals the node alone, not every process in its cgroup (detached Chat hosts).
          assert.match(unit, /^\[Service\][^[]*^KillMode=process$/m);
          const command = unit
            .split('\n')
            .find((line) => line.startsWith('ExecStart='))
            .slice(10);
          args = JSON.parse(
            execFileSync(
              'python3',
              ['-c', 'import shlex,json,sys; print(json.dumps(shlex.split(sys.argv[1])))', command],
              { encoding: 'utf8' },
            ),
          );
          const pathLine = unit.split('\n').find((line) => line.startsWith('Environment="PATH='));
          assert.ok(
            pathLine && pathLine.endsWith('"'),
            `expected quoted PATH line, got: ${pathLine}`,
          );
          servicePath = pathLine.slice('Environment="PATH='.length, -1);
          assert.equal(unit.includes('FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID=fixture-owner'), native);
        }
        const pathEntries = servicePath.split(':');
        assert.equal(new Set(pathEntries).size, pathEntries.length);
        assert.ok(pathEntries.includes('/home/node-validation/.local/bin'));
        assert.ok(pathEntries.includes('/home/node-validation/.npm-global/bin'));
        // The bundled capture-helper floor. A deployed lockfile keeps whatever
        // satisfied the previous range; @farmslot/capture-helper@^2.2.0 brings
        // ADR-081 v2 streaming, persistent `serve` (`serve_ndjson_v1`) and
        // output-root limits (`output_roots_v1`) while keeping the parallel
        // capture broker (`parallel_sessions_v1`), WindowServer session guard,
        // and bounded SCK discovery. Only a raised range makes repeated
        // installs upgrade an older lockfile.
        const standalone = JSON.parse(
          fs.readFileSync(path.join(output, 'standalone-package.json'), 'utf8'),
        );
        assert.equal(
          standalone.dependencies['@farmslot/capture-helper'],
          platform === 'Darwin' ? '^2.2.0' : undefined,
          'macOS nodes bundle capture-helper at the supported floor; Linux nodes bundle none',
        );
        assert.equal(
          standalone.dependencies['@siteed/capture-helper'],
          undefined,
          'standalone package.json must no longer depend on deprecated @siteed/capture-helper',
        );
        for (const name of ['adapter-sdk', 'recipe-runner']) {
          const pkg = JSON.parse(
            fs.readFileSync(path.join(repo, 'packages', name, 'package.json'), 'utf8'),
          );
          for (const [dependency, version] of Object.entries(pkg.dependencies))
            if (!dependency.startsWith('@farmslot/'))
              assert.equal(
                standalone.dependencies[dependency],
                dependency === '@noble/hashes' ? '1.4.0' : version,
                dependency,
              );
        }
        if (native) {
          assert.deepEqual(args.slice(0, 2), [
            platform === 'Darwin' ? '/bin/zsh' : '/bin/bash',
            '-lc',
          ]);
          assert.equal(args.length, 3);
          // Unset after the login shell, so a profile export cannot bring it back.
          // Plain node runs the compiled build: no TypeScript loader.
          assert.equal(
            args[2],
            `exec /usr/bin/env -u FARMSLOT_ROOT -u NODE_OPTIONS ${env.FARMSLOT_NODE_PATH} /home/node-validation/farmslot-node/dist/index.js`,
          );
          assert.ok(servicePath.includes('/home/node-validation/.npm-global/bin'));
        } else {
          // The service runs with FARMSLOT_ROOT and NODE_OPTIONS unset, as the token check does.
          assert.deepEqual(args, [
            '/usr/bin/env',
            '-u',
            'FARMSLOT_ROOT',
            '-u',
            'NODE_OPTIONS',
            env.FARMSLOT_NODE_PATH,
            '/home/node-validation/farmslot-node/dist/index.js',
          ]);
        }
      });
    }
  }
}

// The node imports agent-runtime's dist, and dist/native/review-sandbox.js
// requires ../../scripts/review-filesystem.cjs, so a dist-only copy crashes every
// deployed node at boot with MODULE_NOT_FOUND. The stub captures rsync argv
// instead of exiting 0 silently, which is the only way to see what a deploy ships.
test("deploy-node syncs a bundled package's scripts/ and bin/ beside dist/ and skips packages without them", (t) => {
  const { root, write } = deployFixture(t, 'node-deploy-rsync-');
  // Only agent-runtime publishes scripts/ and bin/; protocol publishes neither,
  // so it must issue no such rsync.
  write('packages/agent-runtime/scripts/review-filesystem.cjs', 'module.exports = {};\n');
  write('packages/agent-runtime/bin/farmslot-agent.mjs', '#!/usr/bin/env node\n', true);
  write(
    'bin/ssh',
    `#!/usr/bin/env python3
import os,sys
with open(os.environ['SSH_LOG'],'a') as log: log.write(' '.join(sys.argv[1:3])+'\\n')
args=sys.argv[1:]
while args and args[0]=='-o': args=args[2:]
command=' '.join(args[1:])
sys.stdin.read()
if command=='uname -s': print(os.environ['RENDER_OS'])
elif command=='echo $HOME': print('/home/node-validation')
elif command=='id -u': print('501')
elif 'SHELL:-/bin/sh' in command: print('/bin/zsh')
elif 'which yarn' in command: print('no')
elif command.startswith('test -d '): sys.exit(1)
`,
    true,
  );
  // Record argv per invocation; one line per rsync the deploy runs.
  // The remote shell rsync uses (RSYNC_RSH) leads each line.
  write(
    'bin/rsync',
    '#!/bin/sh\nprintf \'%s | %s\\n\' "$RSYNC_RSH" "$*" >> "$RSYNC_LOG"\nexit 0\n',
    true,
  );
  for (const command of ['yarn', 'sleep']) write(`bin/${command}`, '#!/bin/sh\nexit 0\n', true);

  commitFixture(root);
  const rsyncLog = path.join(root, 'rsync.log');
  const sshLog = path.join(root, 'ssh.log');
  execFileSync(
    'bash',
    [
      path.join(root, 'scripts/deploy-node.sh'),
      'fixture-machine',
      '127.0.0.1',
      '--node-token-file',
      path.join(root, 'node-token'),
    ],
    {
      env: {
        ...process.env,
        PATH: `${root}/bin:${process.env.PATH}`,
        RENDER_ROOT: root,
        RENDER_OS: 'Darwin',
        RSYNC_LOG: rsyncLog,
        SSH_LOG: sshLog,
        FAKE_TSC_HOME: root,
        FARMSLOT_NODE_PATH: '/opt/homebrew/bin/node',
        FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: '',
        FARMSLOT_NODE_INSTANCE: 'prod',
      },
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000,
    },
  );

  const invocations = fs.readFileSync(rsyncLog, 'utf8').split('\n').filter(Boolean);
  // F56: a host name whose first address does not answer must not fail the
  // deploy, so every ssh and rsync to the node bounds its connect.
  const sshCalls = fs.readFileSync(sshLog, 'utf8').split('\n').filter(Boolean);
  assert.ok(sshCalls.length > 0);
  for (const call of sshCalls) assert.equal(call, '-o ConnectTimeout=10');
  for (const line of invocations) assert.ok(line.startsWith('ssh -o ConnectTimeout=10 | '), line);
  const remote = 'fixture-machine.local:/home/node-validation/farmslot-node';
  const syncOf = (source, destination) =>
    invocations.find(
      (line) =>
        line.includes('--delete') &&
        line.includes(`${path.join(root, source)}/`) &&
        line.includes(`${remote}/${destination}/`),
    );

  // The node itself is built like the packages, and its build is what the service runs.
  assert.ok(
    fs.readFileSync(path.join(root, 'tsc.log'), 'utf8').split('\n').includes('node'),
    'services/node was not built',
  );
  assert.ok(
    syncOf('services/node/dist', 'dist'),
    `no sync of the node build in:\n${invocations.join('\n')}`,
  );
  assert.equal(
    invocations.some((line) => line.includes(`${remote}/src/`)),
    false,
    'the TypeScript source is no longer shipped',
  );

  // What the fix ships: the package's own scripts/ and bin/ under node_modules,
  // beside the dist/ that requires them.
  assert.ok(
    syncOf('packages/agent-runtime/dist', 'node_modules/@farmslot/agent-runtime/dist'),
    `no dist sync for agent-runtime in:\n${invocations.join('\n')}`,
  );
  assert.ok(
    syncOf('packages/agent-runtime/scripts', 'node_modules/@farmslot/agent-runtime/scripts'),
    `agent-runtime scripts/ is not synced under node_modules — dist/native/review-sandbox.js will fail to require ../../scripts/review-filesystem.cjs. rsync invocations:\n${invocations.join('\n')}`,
  );
  assert.ok(
    syncOf('packages/agent-runtime/bin', 'node_modules/@farmslot/agent-runtime/bin'),
    `agent-runtime bin/ is not synced under node_modules. rsync invocations:\n${invocations.join('\n')}`,
  );
  // The task-helper copy of agent-runtime ships without dist/ or the atomic builds beside it.
  assert.match(
    invocations.find((line) => line.endsWith(`${remote}/packages/agent-runtime/`)) ?? '',
    / --exclude dist --exclude \.dist-\* /,
  );

  // A package that publishes neither directory issues no such rsync: the sync
  // is conditional on the source existing, not unconditional.
  for (const directory of ['scripts', 'bin']) {
    assert.equal(
      invocations.find((line) =>
        line.includes(`${remote}/node_modules/@farmslot/protocol/${directory}/`),
      ),
      undefined,
      `protocol has no ${directory}/ in the fixture, so the deploy must not sync one`,
    );
  }
});

for (const mode of ['local', 'remote']) {
  test(`deploy-node syncs published package files to a ${mode} destination`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-package-files-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const write = (relative, content) => {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    };
    const destination = 'node/node_modules/@farmslot/protocol';
    const files = {
      'recipe-shape.mjs': 'export const shape = {};\n',
      'recipe-shape.d.mts': 'export declare const shape: {};\n',
      'schemas/recipe.json': '{"type":"object"}\n',
      'schemas/nested/action.json': '{"type":"string"}\n',
      'helpers/nested/run.cjs': 'module.exports = {};\n',
      'assets/default.txt': 'default asset\n',
    };
    write(
      'packages/protocol/package.json',
      JSON.stringify({
        name: '@farmslot/protocol',
        files: [
          'recipe-shape.mjs',
          'recipe-shape.d.mts',
          'schemas/**/*.json',
          'helpers/nested/run.cjs',
          'assets',
          'missing/*.mjs',
        ],
      }),
    );
    for (const directory of ['src', 'dist', 'scripts', 'bin']) {
      files[`${directory}/current.js`] = `${directory}\n`;
      write(`${destination}/${directory}/stale.js`, 'removed upstream\n');
    }
    for (const [relative, content] of Object.entries(files))
      write(`packages/protocol/${relative}`, content);
    write('packages/protocol/schemas/private.txt', 'unpublished\n');
    const skillsManifest = fs.readFileSync(path.join(repo, 'packages/skills/package.json'));
    write('packages/skills/package.json', skillsManifest);
    const guide = 'skills/farmslot-session/SKILL.md';
    write(`packages/skills/${guide}`, 'session guide');
    write('packages/source-only/package.json', '{"name":"@farmslot/source-only"}\n');
    write('packages/source-only/src/index.ts', 'export {};\n');
    write('packages/source-only/private.txt', 'unpublished\n');
    // Run rsync's remote server locally; the test never connects to a host.
    write('ssh', '#!/bin/sh\nshift\nexec "$@"\n');
    fs.chmodSync(path.join(root, 'ssh'), 0o755);

    const deploy = fs.readFileSync(path.join(repo, 'scripts/deploy-node.sh'), 'utf8');
    const start = deploy.indexOf('echo "[deploy] syncing workspace packages..."');
    const end = deploy.indexOf('\n# Task files rendered for remote slots', start);
    assert.ok(start > 0 && end > start);
    execFileSync('bash', ['-euc', `run() { bash -euc "$1"; }\n${deploy.slice(start, end)}`], {
      env: {
        ...process.env,
        PACKAGES_DIR: path.join(root, 'packages'),
        REMOTE_DIR: path.join(root, 'node'),
        RSYNC_PREFIX: mode === 'remote' ? 'fixture-node:' : '',
        RSYNC_RSH: path.join(root, 'ssh'),
        FARMSLOT_DEPS:
          '@farmslot/protocol\tprotocol\t0\n@farmslot/source-only\tsource-only\t0\n@farmslot/skills\tskills\t1',
      },
      stdio: 'pipe',
      timeout: 4000,
    });
    const installed = path.join(root, 'node/node_modules/@farmslot/skills');
    assert.equal(fs.readFileSync(path.join(installed, guide), 'utf8'), 'session guide');
    for (const [relative, content] of Object.entries(files))
      assert.equal(fs.readFileSync(path.join(root, destination, relative), 'utf8'), content);
    for (const directory of ['src', 'dist', 'scripts', 'bin'])
      assert.equal(fs.existsSync(path.join(root, destination, directory, 'stale.js')), false);
    assert.equal(fs.existsSync(path.join(root, destination, 'schemas/private.txt')), false);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(root, destination, 'package.json'), 'utf8')),
      JSON.parse(fs.readFileSync(path.join(root, 'packages/protocol/package.json'), 'utf8')),
    );
    assert.equal(
      fs.readFileSync(
        path.join(root, 'node/node_modules/@farmslot/source-only/src/index.ts'),
        'utf8',
      ),
      'export {};\n',
    );
    assert.equal(
      fs.existsSync(path.join(root, 'node/node_modules/@farmslot/source-only/private.txt')),
      false,
    );
  });
}

test('node project sync updates templates and checklists without deleting unrelated data', (t) => {
  const deploy = fs.readFileSync(path.join(repo, 'scripts/deploy-node.sh'), 'utf8');
  const start = deploy.indexOf('for proj_dir in "$FARMSLOT_PROJECTS_DIR"/*/; do');
  const end = deploy.indexOf('\n}\n', start);
  assert.ok(start > 0 && end > start);
  const copyPhase = deploy.slice(start, end);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-config-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const target = path.join(root, 'node');
  const write = (base, relative, text) => {
    const file = path.join(base, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  write(source, 'projects/example/project.json', '{"name":"example"}\n');
  write(source, 'projects/example/setup/check-paths.sh', '#!/bin/sh\n');
  write(source, 'projects/example/scripts/preflight.sh', '#!/bin/sh\n');
  write(source, 'projects/example/templates/worker/dev.md', 'current contract\n');
  write(source, 'projects/example/checklists/dev/default.md', 'current checklist\n');
  write(source, 'projects/no-templates/project.json', '{}\n');
  write(target, 'projects/example/templates/worker/dev.md', 'old contract\n');
  write(target, 'projects/example/templates/worker/deleted.md', 'removed upstream\n');
  write(target, 'projects/example/checklists/dev/default.md', 'old checklist\n');
  write(target, 'projects/example/checklists/dev/deleted.md', 'removed upstream\n');
  write(target, 'projects/example/fixtures/retained', 'keep fixture\n');
  execFileSync(
    'bash',
    [
      '-euc',
      `FARMSLOT_PROJECTS_DIR=$1/projects; TARGET_PROJECTS_DIR=$2/projects; RSYNC_PREFIX=; run() { bash -euc "$1"; };\n${copyPhase}`,
      'project-sync',
      source,
      target,
    ],
    { stdio: 'pipe', timeout: 4000 },
  );
  assert.equal(
    fs.readFileSync(path.join(target, 'projects/example/templates/worker/dev.md'), 'utf8'),
    'current contract\n',
  );
  assert.equal(
    fs.existsSync(path.join(target, 'projects/example/templates/worker/deleted.md')),
    false,
  );
  assert.equal(
    fs.readFileSync(path.join(target, 'projects/example/fixtures/retained'), 'utf8'),
    'keep fixture\n',
  );
  assert.equal(
    fs.readFileSync(path.join(target, 'projects/example/checklists/dev/default.md'), 'utf8'),
    'current checklist\n',
  );
  assert.equal(
    fs.existsSync(path.join(target, 'projects/example/checklists/dev/deleted.md')),
    false,
  );
  for (const file of ['project.json', 'setup/check-paths.sh', 'scripts/preflight.sh']) {
    assert.equal(
      fs.readFileSync(path.join(target, 'projects/example', file), 'utf8'),
      fs.readFileSync(path.join(source, 'projects/example', file), 'utf8'),
    );
  }
  assert.equal(fs.existsSync(path.join(target, 'projects/no-templates/templates')), false);
  assert.equal(fs.existsSync(path.join(target, 'projects/no-templates/checklists')), false);
});

// Workers run the `farmslot` on their PATH, so a node deploy that skipped the CLI
// left worker-side fixes on whatever revision the CLI was last installed at. The
// ssh stub runs each remote command locally with HOME at a temp directory, so the
// snapshot, its links and the worker-shell verify are real files and processes.
// The tmux stub stands in for the node user's server: it runs a new session's
// command in the foreground. Each test runs one deploy.
const FAKE_CLI = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const home = process.env.HOME;
fs.appendFileSync(path.join(home, 'cli-calls.jsonl'), JSON.stringify({
  argv: process.argv.slice(2),
  script: fs.realpathSync(process.argv[1]),
  gwUrl: process.env.GW_URL ?? null,
  ...(process.env.FARMSLOT_URL ? { farmslotUrl: process.env.FARMSLOT_URL } : {}),
  farmslotHome: process.env.FARMSLOT_HOME ?? null,
  reconnectMs: process.env.FARMSLOT_GATEWAY_RECONNECT_MS ?? null,
  credentials: ['FARMSLOT_NODE_TOKEN', 'FARMSLOT_GATEWAY_TOKEN', 'FARMSLOT_GATEWAY_PASSWORD'].filter((name) => process.env[name]),
}) + '\\n');
if (fs.existsSync(path.join(home, 'cli-hangs'))) {
  fs.writeFileSync(path.join(home, 'cli-hang.pid'), String(process.pid));
  setInterval(() => {}, 1000);
} else if (process.argv[2] === '--version') console.log('0.0.0-fixture');
else if (fs.existsSync(path.join(home, 'gateway-down'))) { console.error('gateway unreachable'); process.exit(1); }
else if (process.argv.slice(2).join(' ') === '--json gateway list')
  console.log(fs.existsSync(path.join(home, 'gateways-list.json')) ? fs.readFileSync(path.join(home, 'gateways-list.json'), 'utf8') : '{"active":null,"gateways":[]}');
// GW_URL names no stored profile; a --gateway profile answers only when the fixture says so.
else if (fs.existsSync(path.join(home, 'gw-url-unmatched')) && process.argv.includes('rpc') && (!process.argv.includes('--gateway') || !fs.existsSync(path.join(home, 'gateway-alias-answers')))) { console.error('No stored gateway profile matches GW_URL'); process.exit(1); }
else if (process.argv.slice(2).join(' ').endsWith('--json node status') && fs.existsSync(path.join(home, 'nodes-list.json')))
  console.log(fs.readFileSync(path.join(home, 'nodes-list.json'), 'utf8'));
else console.log('{}');
`;
// The post-deploy freshness probe (warn_behind_nodes): kept apart from the calls a test asserts.
const isDriftProbe = (call) => call.argv.join(' ').endsWith('--json node status');

const cliFixture = (t, { tmuxServer = true } = {}) => {
  const { root, write } = deployFixture(t, 'node-deploy-cli-');
  const home = path.join(root, 'home');
  write('packages/cli/bin/farmslot.mjs', FAKE_CLI, true);
  // The repo ships this bin, and a snapshot is a git archive of the repo, so
  // the fixture must carry it too: without it every installed snapshot here
  // had a dangling farmslot-agent link that no assertion looked at.
  write('packages/agent-runtime/bin/farmslot-agent.mjs', FAKE_CLI, true);
  write('yarn.lock', '# fixture lockfile\n');
  commitFixture(root);
  write(
    'bin/ssh',
    '#!/bin/sh\nwhile [ "$1" = -o ]; do shift 2; done\nshift\nexec bash -c "$*"\n',
    true,
  );
  write('bin/uname', '#!/bin/sh\necho Linux\n', true);
  write(
    'bin/yarn',
    '#!/bin/sh\n' +
      'if [ "$1" = --version ]; then cat "$HOME/yarn-version" 2>/dev/null || echo 4.18.0; [ ! -f "$HOME/yarn-version-fails" ]; exit; fi\n' +
      'echo "$PWD $* immutable=$YARN_ENABLE_IMMUTABLE_INSTALLS via=${YARN_VIA:-path}" >> "$HOME/yarn.log"\n' +
      'case "$*" in install)\n' +
      // As Yarn before 4.10 does with a setting it does not know.
      '  if [ -f "$HOME/yarn-rejects-age-gate" ] && grep -q npmMinimalAgeGate .yarnrc.yml; then\n' +
      '    echo "Usage Error: Unrecognized or legacy configuration settings found: npmMinimalAgeGate"; exit 1\n' +
      '  fi\n' +
      '  [ ! -f "$HOME/yarn-install-fails" ] || { echo "fixture install failure"; exit 1; } ;;\n' +
      'workspaces\\ focus*)\n' +
      '  [ ! -f "$HOME/yarn-fails" ] || { echo "fixture yarn failure"; exit 1; }\n' +
      '  [ ! -f "$HOME/yarn-edits-lock" ] || echo "# resolved anew" >> yarn.lock ;;\n' +
      'workspace\\ @farmslot/recipe-cli\\ build)\n' +
      '  [ ! -f "$HOME/build-fails" ] || { echo "fixture build failure"; exit 1; } ;;\nesac\n',
    true,
  );
  write(
    'bin/tmux',
    `#!/bin/sh
if [ -f "$HOME/tmux-unresponsive" ] && [ "$(cat "$HOME/tmux-unresponsive")" = "$1" ]; then
  echo $$ > "$HOME/tmux-unresponsive.pid"
  exec node -e 'setInterval(() => {}, 60000)'
fi
case "$1" in
  list-sessions) [ -f "$HOME/tmux-server" ] ;;
  new-session)
    for arg; do command=$arg; done
    echo "$command" >> "$HOME/tmux.log"
    if [ ! -f "$HOME/tmux-hangs" ]; then
      node - "$command" "$HOME/tmux-worker.pid" <<'SPAWN'
const { spawn } = require('node:child_process');
const child = spawn('bash', ['-c', process.argv[2]], { detached: true, stdio: 'ignore' });
require('node:fs').writeFileSync(process.argv[3], String(child.pid));
child.unref();
SPAWN
    fi ;;
  kill-session) echo "$*" >> "$HOME/tmux-kills.log" ;;
esac
`,
    true,
  );
  // Like tmux, new-session returns before its command finishes. Give the CLI the
  // worker-body timeout rather than the five-second tmux-client timeout.
  // Deliberately hung fixtures still skip the wait.
  write(
    'bin/sleep',
    '#!/bin/sh\n[ "$1" = 0.5 ] && [ ! -f "$HOME/tmux-hangs" ] || exit 0\n' +
      '[ -f "$HOME/cli-hangs" ] || exec /bin/sleep "$1"\n' +
      'for _ in $(seq 1 100); do [ -s "$HOME/cli-hang.pid" ] && exit 0; /bin/sleep 0.05; done\n',
    true,
  );
  // The node's global npm prefix, as these machines have one. `npm uninstall`
  // removes the package directory and the bins npm owns, which is exactly the
  // ordering constraint the deploy works around, so the stub does both.
  write(
    'bin/npm',
    `#!/bin/sh
root="$HOME/.npm-global/lib/node_modules"
case "$1" in
  root) echo "$root" ;;
  uninstall)
    shift; shift
    echo "$1" >> "$HOME/npm-uninstalls.log"
    [ ! -f "$HOME/npm-uninstall-fails" ] || exit 1
    rm -rf "$root/$1"
    rm -f "$HOME/.npm-global/bin/farmslot" "$HOME/.npm-global/bin/farmslot-agent" ;;
esac
`,
    true,
  );
  fs.symlinkSync('/usr/bin/true', path.join(root, 'bin/rsync'));
  write('bin/systemctl', '#!/bin/sh\necho "$*" >> "$HOME/systemctl.log"\n', true);
  // No bash login profile, as on macpro and mini: the worker prefix alone must
  // put the deployed CLI on PATH.
  if (tmuxServer) write('home/tmux-server', '');
  // The node's own node dir, as the service runs it: node plus corepack, which
  // hands `yarn` to the stub as the repo's pinned Yarn. PATH below holds nothing
  // else from the machine, so a real yarn or corepack can never be picked up.
  const nodeBin = path.join(root, 'node-bin');
  fs.mkdirSync(nodeBin);
  fs.symlinkSync(process.execPath, path.join(nodeBin, 'node'));
  write(
    'node-bin/corepack',
    `#!/bin/sh\n[ "$1" = yarn ] || exit 1\nshift\nYARN_VIA=corepack exec ${path.join(root, 'bin/yarn')} "$@"\n`,
    true,
  );
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const cliRoot = path.join(home, '.local/share/farmslot-cli');
  const snapshot = path.join(cliRoot, sha);
  const read = (name) => {
    const file = path.join(home, name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  };
  return {
    root,
    home,
    write,
    sha,
    cliRoot,
    snapshot,
    entry: path.join(snapshot, 'packages/cli/bin/farmslot.mjs'),
    agentEntry: path.join(snapshot, 'packages/agent-runtime/bin/farmslot-agent.mjs'),
    deploy: ({
      instance = 'prod',
      machine = 'fixture-machine',
      args = [],
      shell = '/bin/bash',
      nodeTokenFile = true,
      gatewayIp = '127.0.0.1',
      env: extraEnv = {},
      stderr = 'pipe',
    } = {}) => {
      // rsync is stubbed, so stand in for the synced node: the compiled token
      // check the deploy runs there with plain node.
      const install = path.join(home, `farmslot-node${instance === 'dev' ? '-dev' : ''}`);
      write(path.relative(root, path.join(install, 'dist/check-node-token.js')), nodeTokenCheck);
      const env = {
        ...process.env,
        // Only the fixture's stubs, node and the system tools: nothing from the
        // developer's own PATH, such as an installed farmslot.
        PATH: `${root}/bin:${nodeBin}:/usr/bin:/bin:/usr/sbin:/sbin`,
        HOME: home,
        SHELL: shell,
        ASDF_DATA_DIR: '',
        GATEWAY_PORT: '',
        FARMSLOT_NODE_PATH: path.join(nodeBin, 'node'),
        FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: '',
        FARMSLOT_GATEWAY_TOKEN: 'fixture-operator-secret',
        FARMSLOT_NODE_TOKEN: '',
        FARMSLOT_GATEWAY_PASSWORD: '',
        // No node starts behind the fake systemctl: don't wait 30 s for one to register.
        FARMSLOT_DEPLOY_REGISTRATION_CHECKS: '0',
        ...extraEnv,
      };
      for (const name of ['FARMSLOT_HOME', 'BASH_ENV', 'ZDOTDIR', 'TMUX', 'TMUX_PANE'])
        delete env[name];
      return execFileSync(
        'bash',
        [
          path.join(root, 'scripts/deploy-node.sh'),
          machine,
          ...(gatewayIp ? [gatewayIp] : []),
          '--instance',
          instance,
          ...(nodeTokenFile ? ['--node-token-file', path.join(root, 'node-token')] : []),
          ...args,
        ],
        { env, cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', stderr], timeout: 60000 },
      );
    },
    read,
    calls: () =>
      read('cli-calls.jsonl')
        .map((line) => JSON.parse(line))
        .filter((call) => !isDriftProbe(call)),
    driftProbes: () =>
      read('cli-calls.jsonl')
        .map((line) => JSON.parse(line))
        .filter(isDriftProbe),
    tscBuilds: () => read('tsc.log'),
    systemctl: () => read('systemctl.log'),
    tmuxLaunches: () => read('tmux.log'),
    tmuxKills: () => read('tmux-kills.log'),
    snapshotInstalls: () => read('yarn.log').filter((line) => line.includes(' workspaces focus ')),
    snapshotBuilds: () =>
      read('yarn.log').filter((line) => line.includes(' workspace @farmslot/recipe-cli build')),
  };
};

const seedGlobalPackage = (fixture, name, version) => {
  const dir = path.join(fixture.home, '.npm-global/lib/node_modules/@farmslot', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: `@farmslot/${name}`, version }),
  );
  return dir;
};

const seedSnapshot = (fixture, sha) => {
  const dir = path.join(fixture.cliRoot, sha);
  fs.mkdirSync(path.join(dir, 'packages/cli/bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'packages/cli/bin/farmslot.mjs'), FAKE_CLI, { mode: 0o755 });
  fs.mkdirSync(path.join(dir, 'packages/agent-runtime/bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'packages/agent-runtime/bin/farmslot-agent.mjs'), FAKE_CLI, {
    mode: 0o755,
  });
  fs.writeFileSync(path.join(dir, 'DEPLOYED-REVISION.json'), JSON.stringify({ sha }));
  return path.join(dir, 'packages/cli/bin/farmslot.mjs');
};

const link = (fixture, relative, target) => {
  fs.mkdirSync(path.dirname(path.join(fixture.home, relative)), { recursive: true });
  fs.symlinkSync(target, path.join(fixture.home, relative));
};

for (const instance of ['prod', 'dev']) {
  test(`deploy-node installs the deployed revision as the node CLI and verifies it in a worker session (${instance})`, (t) => {
    const fixture = cliFixture(t);
    // mini-style: ~/.local/bin points at an older snapshot, and one older still
    // is unreferenced. macpro-style: ~/.npm-global/bin points into a checkout.
    const previous = 'a'.repeat(40);
    const stale = 'b'.repeat(40);
    link(fixture, '.local/bin/farmslot', seedSnapshot(fixture, previous));
    seedSnapshot(fixture, stale);
    const checkoutCli = path.join(fixture.home, 'dev/farmslot/packages/cli/bin/farmslot.mjs');
    fixture.write('home/dev/farmslot/packages/cli/bin/farmslot.mjs', '// operator checkout\n');
    link(fixture, '.npm-global/bin/farmslot', checkoutCli);

    const output = fixture.deploy({ instance });

    // Every dist-shipping package was built atomically: protocol's dist/ holds the new build, still
    // a real directory, with nothing left beside it.
    assert.ok(fixture.tscBuilds().includes('protocol'));
    const protocol = path.join(fixture.root, 'packages/protocol');
    assert.ok(fs.lstatSync(path.join(protocol, 'dist')).isDirectory());
    assert.ok(fs.existsSync(path.join(protocol, 'dist/BUILT')));
    assert.ok(fs.existsSync(path.join(protocol, 'dist/node/slot-by-repo.js')));
    assert.deepEqual(
      fs.readdirSync(protocol).filter((entry) => entry.startsWith('.dist-')),
      [],
    );

    const archive = execFileSync('git', ['archive', '--format=tar', fixture.sha], {
      cwd: fixture.root,
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(fixture.snapshot, 'DEPLOYED-REVISION.json'), 'utf8')),
      { sha: fixture.sha, sha256: crypto.createHash('sha256').update(archive).digest('hex') },
    );
    // Only the CLI's workspaces are installed, in a partial directory renamed into place.
    const installs = fixture.snapshotInstalls();
    assert.equal(installs.length, 1);
    assert.match(
      installs[0],
      new RegExp(
        `^${fixture.snapshot}\\.partial\\.\\w+ workspaces focus @farmslot/cli immutable=1 via=corepack$`,
      ),
    );
    // Plain-node task tooling imports dist/, so the packages are built in place, after the install.
    assert.deepEqual(fixture.snapshotBuilds(), [
      installs[0].replace(
        / workspaces focus @farmslot\/cli immutable=1 /,
        ' workspace @farmslot/recipe-cli build immutable= ',
      ),
    ]);
    assert.deepEqual(fs.readdirSync(fixture.cliRoot).sort(), [previous, fixture.sha].sort());
    assert.match(output, new RegExp(`pruned .*/${stale}`));
    for (const relative of ['.local/bin/farmslot', '.npm-global/bin/farmslot'])
      assert.equal(fs.readlinkSync(path.join(fixture.home, relative)), fixture.entry, relative);
    for (const relative of ['.local/bin/farmslot-agent', '.npm-global/bin/farmslot-agent'])
      assert.equal(
        fs.readlinkSync(path.join(fixture.home, relative)),
        fixture.agentEntry,
        relative,
      );
    assert.match(
      output,
      new RegExp(`\\.local/bin/farmslot \\(was .*/${previous}/packages/cli/bin/farmslot\\.mjs\\)`),
    );
    assert.match(
      output,
      /\.npm-global\/bin\/farmslot \(was .*dev\/farmslot\/packages\/cli\/bin\/farmslot\.mjs\)/,
    );
    assert.equal(fs.readFileSync(checkoutCli, 'utf8'), '// operator checkout\n');

    const gwUrl = `ws://127.0.0.1:${instance === 'dev' ? 7801 : 7777}`;
    const launches = fixture.tmuxLaunches();
    assert.equal(launches.length, 1);
    assert.ok(launches[0].startsWith('exec bash -lc '), launches[0]);
    assert.ok(launches[0].includes('DISABLE_OMC=1'), launches[0]);
    assert.ok(launches[0].includes(`GW_URL=${gwUrl}`), launches[0]);
    const expected = {
      script: fs.realpathSync(fixture.entry),
      gwUrl,
      // The stubbed ssh runs locally, so the check inherits the source home the deploy exports:
      // the dev profile store for a dev instance.
      farmslotHome: path.join(fixture.home, instance === 'dev' ? '.farmslot-dev' : '.farmslot'),
      credentials: [],
    };
    assert.deepEqual(fixture.calls(), [
      { argv: ['--version'], ...expected, reconnectMs: null },
      // A stopped gateway is classified by the check itself, so it does not wait out a reload.
      { argv: ['rpc', 'gateway.status'], ...expected, reconnectMs: '0' },
    ]);
  });
}

test('deploy-node reuses an installed snapshot and moves nothing when the revision is redeployed', (t) => {
  const fixture = cliFixture(t);
  const older = 'c'.repeat(40);
  seedSnapshot(fixture, older);
  link(fixture, '.local/bin/farmslot', seedSnapshot(fixture, fixture.sha));
  link(fixture, '.local/bin/farmslot-agent', fixture.agentEntry);

  const output = fixture.deploy();

  assert.match(output, /node CLI snapshot [0-9a-f]+ already installed/);
  assert.equal(fixture.snapshotInstalls().length, 0);
  assert.equal(fixture.snapshotBuilds().length, 0);
  assert.doesNotMatch(output, / → .*\/bin\/farmslot|pruned/);
  assert.ok(fs.existsSync(path.join(fixture.cliRoot, older)), 'a redeploy prunes nothing');
  assert.equal(fixture.calls().length, 2);
});

// mini ran an agent-runtime 0.4.0 installed globally, which shadowed the
// deployed snapshot through the bin npm owns and served a worker engine code
// predating every fix in the revision it was supposedly running.
test('deploy-node uninstalls a global @farmslot package and links both bins at the snapshot', (t) => {
  const fixture = cliFixture(t);
  seedGlobalPackage(fixture, 'agent-runtime', '0.4.0');
  link(
    fixture,
    '.npm-global/bin/farmslot-agent',
    path.join(
      fixture.home,
      '.npm-global/lib/node_modules/@farmslot/agent-runtime/bin/farmslot-agent.mjs',
    ),
  );

  const output = fixture.deploy();

  assert.match(output, /removing global @farmslot\/agent-runtime/);
  assert.deepEqual(
    fixture.read('npm-uninstalls.log'),
    ['@farmslot/agent-runtime'],
    'the deploy uninstalls by package name',
  );
  assert.equal(
    fs.existsSync(path.join(fixture.home, '.npm-global/lib/node_modules/@farmslot/agent-runtime')),
    false,
  );
  assert.equal(
    fs.readlinkSync(path.join(fixture.home, '.local/bin/farmslot-agent')),
    fixture.agentEntry,
  );
});

// npm can remove the last scoped package and leave the empty scope directory,
// which must not fail the deploy of the node that was just cleaned.
test('deploy-node accepts an empty @farmslot scope directory', (t) => {
  const fixture = cliFixture(t);
  fs.mkdirSync(path.join(fixture.home, '.npm-global/lib/node_modules/@farmslot'), {
    recursive: true,
  });

  const output = fixture.deploy();

  assert.doesNotMatch(output, /still installed/);
  assert.match(output, /farmslot 0\.0\.0-fixture/);
});

// Each uninstall is permanent before the next is attempted, so a failure must
// not exit before the links exist: that left a node with no agent bin at all.
test('deploy-node links both bins before failing on an uninstall it could not do', (t) => {
  const fixture = cliFixture(t);
  seedGlobalPackage(fixture, 'agent-runtime', '0.4.0');
  fixture.write('home/npm-uninstall-fails', '');

  assert.throws(
    () => fixture.deploy(),
    (error) => /could not uninstall global @farmslot\/agent-runtime/.test(error.stderr),
  );

  assert.equal(
    fs.readlinkSync(path.join(fixture.home, '.local/bin/farmslot-agent')),
    fixture.agentEntry,
    'the agent bin exists even though the deploy failed',
  );
  assert.equal(fs.readlinkSync(path.join(fixture.home, '.local/bin/farmslot')), fixture.entry);
});

// A directory holding only farmslot-agent is one this deploy owns: the choice
// used to read the farmslot link alone and skip the directory, leaving a stale
// or dangling agent bin behind in it.
test('deploy-node relinks a bin directory that holds only a dangling farmslot-agent', (t) => {
  const fixture = cliFixture(t);
  link(
    fixture,
    '.npm-global/bin/farmslot-agent',
    path.join(fixture.home, 'gone/farmslot-agent.mjs'),
  );

  fixture.deploy();

  assert.equal(
    fs.readlinkSync(path.join(fixture.home, '.npm-global/bin/farmslot-agent')),
    fixture.agentEntry,
  );
  assert.equal(
    fs.readlinkSync(path.join(fixture.home, '.npm-global/bin/farmslot')),
    fixture.entry,
    'the farmslot bin comes with it',
  );
});

test('deploy-node refreshes a leftover layout-1 instance code/bin snapshot link', (t) => {
  const fixture = cliFixture(t);
  link(
    fixture,
    '.farmslot/code/bin/farmslot',
    path.join(fixture.home, '.farmslot/code/cli/stale/packages/cli/bin/farmslot.mjs'),
  );
  link(
    fixture,
    '.farmslot/code/bin/farmslot-agent',
    path.join(
      fixture.home,
      '.farmslot/code/cli/stale/packages/agent-runtime/bin/farmslot-agent.mjs',
    ),
  );

  fixture.deploy();

  assert.equal(
    fs.readlinkSync(path.join(fixture.home, '.farmslot/code/bin/farmslot')),
    fixture.entry,
  );
  assert.equal(
    fs.readlinkSync(path.join(fixture.home, '.farmslot/code/bin/farmslot-agent')),
    fixture.agentEntry,
  );
});

// On a local deploy the CLI on PATH is the operator's own. MACHINE matching
// `hostname -s` selects local mode.
const localMachine = () => execFileSync('hostname', ['-s'], { encoding: 'utf8' }).trim();

test('CAPTURE_HELPER_PATH in the shell reaches a local deploy only, and the flag wins on both', () => {
  const dryRun = (machine, ...args) => {
    const result = spawnSync(
      'bash',
      [path.join(repo, 'scripts/deploy-node.sh'), machine, '127.0.0.1', '--dry-run', ...args],
      {
        encoding: 'utf8',
        env: { ...process.env, CAPTURE_HELPER_PATH: '/stale/local/capture-helper' },
      },
    );
    return { status: result.status, stderr: result.stderr };
  };
  const using = /using CAPTURE_HELPER_PATH from this shell: \/stale\/local\/capture-helper/;
  const ignoring = /ignoring CAPTURE_HELPER_PATH from this shell for remote fixture-remote/;
  const local = dryRun(localMachine());
  assert.equal(local.status, 0, local.stderr);
  assert.match(local.stderr, using);
  const remote = dryRun('fixture-remote');
  assert.equal(remote.status, 0, remote.stderr);
  assert.match(remote.stderr, ignoring);
  assert.doesNotMatch(remote.stderr, using);
  for (const machine of [localMachine(), 'fixture-remote']) {
    const flagged = dryRun(machine, '--capture-helper-path=/opt/helper');
    assert.equal(flagged.status, 0, flagged.stderr);
    assert.doesNotMatch(flagged.stderr, /CAPTURE_HELPER_PATH from this shell/);
  }
  for (const [args, message] of [
    [['--capture-helper-path', 'relative/helper'], /must be an absolute path/],
    [['--capture-helper-path='], /requires a path/],
    [['--capture-helper-path', '/opt/helper', '--cli-only'], /applies to the node service/],
  ]) {
    const refused = dryRun('fixture-remote', ...args);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, message);
  }
});

test('deploy-node leaves the CLI as is on a local deploy by default', (t) => {
  const fixture = cliFixture(t);
  const operatorCli = path.join(fixture.home, 'farmslot/packages/cli/bin/farmslot.mjs');
  fixture.write('home/farmslot/packages/cli/bin/farmslot.mjs', '// operator checkout\n');
  link(fixture, '.local/bin/farmslot', operatorCli);
  // The gateway lists another node on an older build: the deploy names it once, non-fatally.
  fixture.write(
    'home/nodes-list.json',
    JSON.stringify({
      nodes: [
        { machine: localMachine(), freshness: 'current' },
        { machine: 'stale-node', freshness: 'behind' },
        { machine: 'ahead-node', freshness: 'ahead' },
      ],
    }),
  );

  const output = fixture.deploy({ machine: localMachine() });

  assert.match(
    output,
    /^\[deploy\] WARN: also behind the gateway build: stale-node \(bash scripts\/deploy-node\.sh <machine>\)$/m,
  );
  assert.deepEqual(
    fixture.driftProbes().map(({ argv, reconnectMs }) => ({ argv, reconnectMs })),
    [
      {
        argv: ['--url', 'ws://127.0.0.1:7777', '--timeout', '5000', '--json', 'node', 'status'],
        reconnectMs: '0',
      },
    ],
  );
  assert.match(
    output,
    /local deploy: node CLI left as is; to install the deployed revision as the CLI, run deploy-node\.sh <machine> --cli-only/,
  );
  assert.equal(fs.readlinkSync(path.join(fixture.home, '.local/bin/farmslot')), operatorCli);
  assert.equal(fs.existsSync(fixture.cliRoot), false);
  assert.deepEqual(fixture.calls(), []);
});

// A local redeploy without --node-token-file used to write a service definition
// with no token. launchd kept the loaded job until its next bootstrap, then the
// node failed gateway authentication with token_missing (macwork, Nov 22 -> 24).
const unitPath = (fixture) => path.join(fixture.home, '.config/systemd/user/farmslot-node.service');
const tokenFilePath = (fixture) => path.join(fixture.home, '.farmslot/node-token.env');
/** The token a deployed unit gives the node: only ever through its private EnvironmentFile. */
const unitToken = (fixture) => {
  const unit = fs.readFileSync(unitPath(fixture), 'utf8');
  assert.doesNotMatch(unit, /FARMSLOT_NODE_TOKEN/, 'the unit never holds the token');
  const file = /^EnvironmentFile=(.*)$/m.exec(unit)?.[1];
  if (file === undefined) return undefined;
  assert.equal(file, tokenFilePath(fixture));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  return /^FARMSLOT_NODE_TOKEN="(.*)"\n$/.exec(fs.readFileSync(file, 'utf8'))?.[1];
};

test('a local deploy keeps the node token the existing service definition carries', (t) => {
  const fixture = cliFixture(t);
  fixture.write(
    'home/.config/systemd/user/farmslot-node.service',
    '[Unit]\nDescription=old\n[Service]\nEnvironment="FARMSLOT_NODE_TOKEN=fixture-kept-token"\n',
  );
  const output = fixture.deploy({ machine: localMachine(), nodeTokenFile: false });
  assert.equal(unitToken(fixture), 'fixture-kept-token');
  assert.match(output, /keeping the node token the existing service definition carries/);
  assert.doesNotMatch(output, /fixture-kept-token/, 'the token is never printed');
});

test("a member's node installs and leaves beside the nodes already on the machine", (t) => {
  const fixture = cliFixture(t);
  const units = path.join(fixture.home, '.config/systemd/user');
  const kept = ['farmslot-agent/keep.txt', '.config/systemd/user/farmslot-node.service'];
  for (const file of kept) fixture.write(`home/${file}`, 'not the member node\n');
  const memberHome = path.join(fixture.home, 'member');
  const file = (name, content) => fixture.write(`home/member/${name}`, content);
  file('config/instance.json', JSON.stringify({ layout: 2, name: 'member' }));
  file('member-node/credential', 'fixture-member-secret\n');
  file(
    'member-node/enrollment.json',
    JSON.stringify({
      machine: 'sam-mbp',
      gatewayUrl: 'wss://farm.example',
      ownerPrincipalId: 'gh-1',
    }),
  );
  const deploy = (home, ...args) =>
    fixture.deploy({
      machine: localMachine(),
      nodeTokenFile: false,
      gatewayIp: '',
      args: ['--home', home, ...args],
    });
  const before = fs.readdirSync(units);
  file('code/node/dist/check-node-token.js', nodeTokenCheck);
  const output = deploy(memberHome);
  assert.doesNotMatch(output, /fixture-member-secret/);
  const [unit] = fs.readdirSync(units).filter((name) => !before.includes(name));
  const definition = fs.readFileSync(path.join(units, unit), 'utf8');
  for (const value of ['sam-mbp', 'wss://farm.example', 'gh-1'])
    assert.ok(definition.includes(value), value);
  assert.ok(!definition.includes('fixture-member-secret'));
  const tokenFile = path.join(memberHome, 'node-token.env');
  assert.ok(definition.includes(`\nEnvironmentFile=${tokenFile}\n`));
  assert.equal(fs.readFileSync(tokenFile, 'utf8'), 'FARMSLOT_NODE_TOKEN="fixture-member-secret"\n');
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);

  const operatorHome = path.join(fixture.home, 'operator');
  fixture.write('home/operator/config/instance.json', '{"layout":2,"name":"ops"}');
  assert.throws(() => deploy(operatorHome, '--remove-service'), /not set up by farmslot node join/);
  deploy(memberHome, '--remove-service', '--dry-run');
  assert.ok(fs.existsSync(path.join(units, unit)), 'a dry run removes nothing');
  deploy(memberHome, '--remove-service');
  assert.deepEqual(fs.readdirSync(units), before);
  assert.equal(fs.existsSync(tokenFile), false, 'the credential leaves with the service');
  for (const name of kept)
    assert.equal(
      fs.readFileSync(path.join(fixture.home, name), 'utf8'),
      'not the member node\n',
      name,
    );
});

for (const [farm, pool] of [
  ['a checkout', 'pool'],
  ['the default layout-2 home', 'home/.farmslot/pool'],
])
  test(`deploy-node never connects to a member's machine of ${farm}`, (t) => {
    const fixture = cliFixture(t);
    if (pool !== 'pool')
      fixture.write('home/.farmslot/config/instance.json', '{"layout":2,"name":"prod"}');
    fixture.write(
      `${pool}/sam-mbp.json`,
      '{"machine":"sam-mbp","registration": {"state":"active"}}',
    );
    fixture.write('bin/ssh', '#!/bin/sh\necho ssh >> "$HOME/ssh.log"\nexit 1\n', true);
    assert.throws(() => fixture.deploy({ machine: 'sam-mbp' }), /is a member's own machine/);
    assert.equal(fs.existsSync(path.join(fixture.home, 'ssh.log')), false);
  });

test('a local deploy refuses to write a service definition without a node token', (t) => {
  const fixture = cliFixture(t);
  assert.throws(
    () => fixture.deploy({ machine: localMachine(), nodeTokenFile: false }),
    (error) => {
      assert.match(String(error.stderr), /no node token for /);
      assert.match(String(error.stderr), /--cli-only/);
      return true;
    },
  );
  assert.equal(fs.existsSync(unitPath(fixture)), false, 'no service definition is written');
});

test('a local deploy writes a service definition without a token only when asked', (t) => {
  const fixture = cliFixture(t);
  fixture.deploy({ machine: localMachine(), nodeTokenFile: false, args: ['--no-node-token'] });
  assert.equal(unitToken(fixture), undefined);
});

test('--no-node-token refuses a FARMSLOT_NODE_TOKEN in the environment', (t) => {
  const fixture = cliFixture(t);
  assert.throws(
    () =>
      fixture.deploy({
        machine: localMachine(),
        nodeTokenFile: false,
        args: ['--no-node-token'],
        env: { FARMSLOT_NODE_TOKEN: 'fixture-ambient-token' },
      }),
    (error) => {
      assert.match(String(error.stderr), /--no-node-token contradicts/);
      return true;
    },
  );
  assert.equal(fs.existsSync(unitPath(fixture)), false);
});

// #536: a remote update without --node-token-file keeps the target's own token and
// never takes the one in the deploying shell; a target with none is refused.
const AMBIENT_TOKEN = 'fixture-ambient-token';
test('a remote update keeps the target service token and ignores FARMSLOT_NODE_TOKEN in the shell', (t) => {
  const fixture = cliFixture(t);
  fixture.write(
    'home/.config/systemd/user/farmslot-node.service',
    '[Unit]\nDescription=old\n[Service]\nEnvironment="FARMSLOT_NODE_TOKEN=fixture-kept-token"\n',
  );
  const stdout = fixture.deploy({
    nodeTokenFile: false,
    env: { FARMSLOT_NODE_TOKEN: AMBIENT_TOKEN },
  });
  assert.equal(unitToken(fixture), 'fixture-kept-token');
  assert.match(stdout, /keeping the node token the existing service definition carries/);
  assert.doesNotMatch(stdout, /fixture-kept-token|fixture-ambient-token/);
  // Workers never inherit either token.
  assert.deepEqual(
    fixture.calls().flatMap((call) => call.credentials),
    [],
  );
});

test('a remote update keeps a token the target reads from its .env', (t) => {
  const fixture = cliFixture(t);
  fixture.write('home/farmslot-node/.env', 'FARMSLOT_NODE_TOKEN=fixture-env-token\n');
  const output = fixture.deploy({
    nodeTokenFile: false,
    env: { FARMSLOT_NODE_TOKEN: AMBIENT_TOKEN },
  });
  assert.match(output, /the node reads its token from .*farmslot-node\/\.env/);
  assert.equal(unitToken(fixture), undefined, 'the ambient token is not written either');
  assert.doesNotMatch(output, /fixture-env-token|fixture-ambient-token/);
});

for (const ambient of [false, true]) {
  test(`a fresh remote install without --node-token-file is refused${ambient ? ', whatever FARMSLOT_NODE_TOKEN the shell holds' : ''}`, (t) => {
    const fixture = cliFixture(t);
    assert.throws(
      () =>
        fixture.deploy({
          nodeTokenFile: false,
          env: ambient ? { FARMSLOT_NODE_TOKEN: AMBIENT_TOKEN } : {},
        }),
      (error) => {
        const stderr = String(error.stderr);
        assert.match(
          stderr,
          /^\[deploy\] ERROR: remote deployment requires --node-token-file with a credential bound to fixture-machine$/m,
        );
        assert.equal(/ignoring FARMSLOT_NODE_TOKEN from this shell/.test(stderr), ambient);
        assert.doesNotMatch(`${error.stdout}${stderr}`, /fixture-ambient-token/);
        return true;
      },
    );
    assert.equal(fs.existsSync(unitPath(fixture)), false, 'no service definition is written');
  });
}

test('a fresh remote install takes --no-node-token for a solo-mode gateway', (t) => {
  const fixture = cliFixture(t);
  fixture.deploy({ nodeTokenFile: false, args: ['--no-node-token'] });
  assert.equal(unitToken(fixture), undefined);
});

test('a remote update keeps the effective systemd token: the last assignment wins', (t) => {
  const fixture = cliFixture(t);
  fixture.write(
    'home/.config/systemd/user/farmslot-node.service',
    '[Service]\nEnvironment="FARMSLOT_NODE_TOKEN=fixture-rotated-out"\nEnvironment="FARMSLOT_NODE_TOKEN=fixture-current-token"\n',
  );
  const output = fixture.deploy({ nodeTokenFile: false });
  assert.equal(unitToken(fixture), 'fixture-current-token');
  assert.doesNotMatch(output, /fixture-rotated-out|fixture-current-token/);
});

test('a remote update reads the token systemd uses, whatever valid assignment form sets it', (t) => {
  const fixture = cliFixture(t);
  fixture.write(
    'home/.config/systemd/user/farmslot-node.service',
    [
      '[Service]',
      'Environment="FARMSLOT_NODE_TOKEN=fixture-rotated-out"',
      'Environment = FARMSLOT_NODE_TOKEN=fixture-also-out',
      "Environment='FARMSLOT_NODE_TOKEN=fixture%%current' OTHER=1",
      '',
    ].join('\n'),
  );
  const output = fixture.deploy({ nodeTokenFile: false });
  // An environment file has no specifiers: the % is written as it is.
  assert.equal(unitToken(fixture), 'fixture%current');
  assert.doesNotMatch(output, /fixture-rotated-out|fixture-also-out|fixture%%?current/);
  const reread = sourceNodeToken('service_definition_node_token', {
    REMOTE_OS: 'Linux',
    REMOTE_HOME: fixture.home,
    UNIT_NAME: 'farmslot-node',
  });
  assert.equal(reread.trimEnd(), 'fixture%current');
});

// systemctl cat and show print a unit's Environment= lines to whoever asks.
test('an update moves an inline systemd token into a private EnvironmentFile and keeps it there', (t) => {
  const fixture = cliFixture(t);
  const token = 'fix\\tu"re$to%ken`';
  fixture.write(
    'home/.config/systemd/user/farmslot-node.service',
    '[Service]\nEnvironment="FARMSLOT_NODE_TOKEN=fix\\\\tu\\"re$to%%ken`"\n',
  );
  const carried = () =>
    sourceNodeToken('service_definition_node_token', {
      REMOTE_OS: 'Linux',
      REMOTE_HOME: fixture.home,
      UNIT_NAME: 'farmslot-node',
    });
  assert.equal(carried(), token);
  const migrated = fixture.deploy({ nodeTokenFile: false });
  assert.equal(unitToken(fixture), 'fix\\\\tu\\"re\\$to%ken\\`');
  assert.equal(carried(), token);

  // The next update finds it in that file, and closes a mode someone opened.
  fs.chmodSync(tokenFilePath(fixture), 0o644);
  const kept = fixture.deploy({ nodeTokenFile: false });
  assert.equal(unitToken(fixture), 'fix\\\\tu\\"re\\$to%ken\\`');
  assert.equal(carried(), token);
  for (const output of [migrated, kept]) {
    assert.match(output, /keeping the node token the existing service definition carries/);
    assert.ok(!output.includes('re$to'), 'the token is never printed');
  }
  assert.deepEqual(
    fs.readdirSync(path.dirname(tokenFilePath(fixture))).filter((name) => /token/.test(name)),
    ['node-token.env'],
    'no temporary copy stays behind',
  );
});

test('a token file write that fails leaves the existing credential and no copy', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'node-token-write-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, 'node-token.env');
  const write = (setup) =>
    spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `run() { eval "$@"; }; source ${JSON.stringify(nodeTokenLib)}; ${setup} write_systemd_node_token_file fixture-new-token`,
      ],
      { env: { ...process.env, TARGET_HOME: home }, encoding: 'utf8' },
    );
  fs.writeFileSync(file, 'FARMSLOT_NODE_TOKEN="kept"\n');
  assert.notEqual(write('sed() { return 1; };').status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), 'FARMSLOT_NODE_TOKEN="kept"\n');
  assert.deepEqual(fs.readdirSync(home), ['node-token.env']);

  fs.rmSync(file);
  fs.mkdirSync(file);
  const refused = write('');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /node-token\.env is a directory/);
  assert.deepEqual(fs.readdirSync(home), ['node-token.env']);
  assert.deepEqual(fs.readdirSync(file), []);
});

test('--no-node-token removes the credential an earlier deploy wrote', (t) => {
  const fixture = cliFixture(t);
  fixture.write('home/.farmslot/node-token.env', 'FARMSLOT_NODE_TOKEN="fixture-old-token"\n');
  fixture.write(
    'home/.config/systemd/user/farmslot-node.service',
    `[Service]\nEnvironmentFile=${tokenFilePath(fixture)}\n`,
  );
  fixture.deploy({ nodeTokenFile: false, args: ['--no-node-token'] });
  assert.equal(unitToken(fixture), undefined);
  assert.equal(fs.existsSync(tokenFilePath(fixture)), false);
});

test('an EnvironmentFile token is read as systemd reads it', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'node-token-envfile-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const units = path.join(home, '.config/systemd/user');
  fs.mkdirSync(units, { recursive: true });
  const inline = 'Environment="FARMSLOT_NODE_TOKEN=inline"';
  const read = (unit, files) => {
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(home, name), text);
    fs.writeFileSync(path.join(units, 'farmslot-node.service'), `[Service]\n${unit}\n`);
    return sourceNodeToken('service_definition_node_token', {
      HOME: home,
      REMOTE_OS: 'Linux',
      REMOTE_HOME: home,
      UNIT_NAME: 'farmslot-node',
    });
  };
  const from = (text) => read(`EnvironmentFile=${home}/a.env`, { 'a.env': text });
  for (const [text, token] of [
    ['FARMSLOT_NODE_TOKEN=plain\n', 'plain'],
    ['# note \n; note\nOTHER=1\nFARMSLOT_NODE_TOKEN = spaced%h \nLAST=2', 'spaced%h'],
    ["FARMSLOT_NODE_TOKEN='sin\\gle\"'", 'sin\\gle"'],
    ['FARMSLOT_NODE_TOKEN="dou\\ble\\""', 'dou\\ble"'],
    ['FARMSLOT_NODE_TOKEN=old\nFARMSLOT_NODE_TOKEN=new\n', 'new'],
    ['export FARMSLOT_NODE_TOKEN=not-a-name-systemd-takes\n', ''],
  ])
    assert.equal(from(text), token, JSON.stringify(text));
  const files = { 'a.env': 'FARMSLOT_NODE_TOKEN=a\n', 'b.env': 'FARMSLOT_NODE_TOKEN=b\n' };
  // A file wins over an inline value wherever it stands; the last file wins.
  assert.equal(read(`EnvironmentFile=%h/a.env\n${inline}`, files), 'a');
  assert.equal(read(`EnvironmentFile=%h/a.env\nEnvironmentFile=-%h/b.env`, files), 'b');
  assert.equal(read(`EnvironmentFile=%h/a.env\nEnvironmentFile=\n${inline}`, files), 'inline');
  assert.equal(read(`EnvironmentFile=-%h/missing.env\n${inline}`, files), 'inline');
  // A wildcard names every match, the last by name winning, ahead of an older inline token.
  assert.equal(read(`EnvironmentFile=%h/*.env\n${inline}`, files), 'b');
  // A path this cannot resolve stops the lookup: the inline token may be a rotated-out one.
  for (const [file, reason] of [
    ['/run/%U/node.env', /cannot resolve EnvironmentFile=/],
    ['%h/[[:alpha:]].env', /cannot resolve EnvironmentFile=/],
    ['%h/none-*.env', /is missing; pass --node-token-file/],
  ])
    assert.throws(
      () => read(`EnvironmentFile=${file}\n${inline}`, files),
      (error) => reason.test(String(error.stderr)) && !error.stdout,
      file,
    );
  // A directive that a later empty one cancels is never resolved.
  const reset = 'EnvironmentFile=/run/%U/node.env\nEnvironmentFile=\nEnvironmentFile=%h/a.env';
  assert.equal(read(`${reset}\n${inline}`, files), 'a');
});

test('a remote update refuses a blank token in the existing service definition', (t) => {
  const fixture = cliFixture(t);
  fixture.write(
    'home/.config/systemd/user/farmslot-node.service',
    '[Service]\nEnvironment="FARMSLOT_NODE_TOKEN=  "\n',
  );
  assert.throws(
    () => fixture.deploy({ nodeTokenFile: false }),
    (error) => {
      assert.match(
        String(error.stderr),
        /node token the existing service definition on fixture-machine carries is blank or holds whitespace; pass --node-token-file/,
      );
      return true;
    },
  );
  assert.equal(
    fs.readFileSync(unitPath(fixture), 'utf8'),
    '[Service]\nEnvironment="FARMSLOT_NODE_TOKEN=  "\n',
    'the service definition is untouched',
  );
  assert.equal(fs.existsSync(tokenFilePath(fixture)), false);
});

test('a .env the node cannot read stops the token lookup instead of reading as no token', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-token-unreadable-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = path.join(root, 'farmslot-node');
  // A directory named .env: the node's readFileSync fails on it, and so must this.
  fs.mkdirSync(path.join(install, '.env'), { recursive: true });
  const lookup = () =>
    spawnSync(
      'bash',
      ['-c', `run() { eval "$@"; }; source ${JSON.stringify(nodeTokenLib)}; node_env_token_file`],
      { env: { ...process.env, REMOTE_DIR: install }, encoding: 'utf8' },
    );
  let result = lookup();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /cannot read .*\.env/);
  if (process.getuid?.() !== 0) {
    fs.rmdirSync(path.join(install, '.env'));
    fs.writeFileSync(path.join(install, '.env'), 'FARMSLOT_NODE_TOKEN=x\n', { mode: 0o000 });
    result = lookup();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /cannot read .*\.env/);
  }
});

for (const args of [[], ['--no-node-token']]) {
  test(`a local deploy${args.length ? ' with --no-node-token' : ''} stops on a .env the node cannot read`, (t) => {
    const fixture = cliFixture(t);
    // A directory named .env: the node's readFileSync fails on it at startup.
    fs.mkdirSync(path.join(fixture.home, 'farmslot-node/.env'), { recursive: true });
    assert.throws(
      () => fixture.deploy({ machine: localMachine(), nodeTokenFile: false, args }),
      (error) => {
        assert.match(String(error.stderr), /a \.env the node reads on .* cannot be read/);
        return true;
      },
    );
    assert.equal(fs.existsSync(unitPath(fixture)), false, 'no service definition is written');
  });
}

test('--no-node-token refuses a .env token the node would still use', (t) => {
  const fixture = cliFixture(t);
  fixture.write('home/farmslot-node/.env', 'FARMSLOT_NODE_TOKEN=stale-file-token\n');
  assert.throws(
    () =>
      fixture.deploy({ machine: localMachine(), nodeTokenFile: false, args: ['--no-node-token'] }),
    (error) => {
      assert.match(String(error.stderr), /--no-node-token, but the node reads a token from/);
      assert.doesNotMatch(String(error.stderr), /stale-file-token/);
      return true;
    },
  );
  assert.equal(fs.existsSync(unitPath(fixture)), false);
});

test('a local deploy does not take a blank .env token for a token', (t) => {
  const fixture = cliFixture(t);
  // The node strips the quotes, finds nothing and ignores this file.
  fixture.write('home/farmslot-node/.env', 'FARMSLOT_NODE_TOKEN=""\n');
  assert.throws(
    () => fixture.deploy({ machine: localMachine(), nodeTokenFile: false }),
    (error) => {
      assert.match(String(error.stderr), /no node token for /);
      return true;
    },
  );
  assert.equal(fs.existsSync(unitPath(fixture)), false);
});

// scripts/lib/node-token.sh, sourced with a local `run` as a local deploy has it.
const nodeTokenLib = path.join(repo, 'scripts/lib/node-token.sh');
const sourceNodeToken = (call, env) =>
  execFileSync(
    'bash',
    ['-c', `run() { eval "$@"; }; source ${JSON.stringify(nodeTokenLib)}; ${call}`],
    { env: { ...process.env, ...env }, encoding: 'utf8' },
  );

test(
  'the existing launchd plist token is read back exactly, XML escaping included',
  { skip: !fs.existsSync('/usr/bin/plutil') && 'needs /usr/bin/plutil (macOS)' },
  (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'node-token-plist-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    fs.mkdirSync(path.join(home, 'Library/LaunchAgents'), { recursive: true });
    const token = 'fixture&token<"with>escapes';
    const plist = path.join(home, 'Library/LaunchAgents/com.example.node.plist');
    execFileSync('python3', [
      '-c',
      'import plistlib,sys; plistlib.dump({"EnvironmentVariables":{"FARMSLOT_NODE_TOKEN":sys.argv[2]}}, open(sys.argv[1],"wb"))',
      plist,
      token,
    ]);
    const read = sourceNodeToken('service_definition_node_token', {
      REMOTE_OS: 'Darwin',
      REMOTE_HOME: home,
      PLIST_NAME: 'com.example.node',
    });
    assert.equal(read.trimEnd(), token);
  },
);

test('the existing systemd unit token is read back exactly, escaping included', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'node-token-unit-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.config/systemd/user'), { recursive: true });
  // As deploy-node writes it: backslash and quote escaped.
  fs.writeFileSync(
    path.join(home, '.config/systemd/user/farmslot-node.service'),
    '[Service]\nEnvironment="FARMSLOT_NODE_TOKEN=a\\\\b\\"c$d%e"\n',
  );
  const read = sourceNodeToken('service_definition_node_token', {
    REMOTE_OS: 'Linux',
    REMOTE_HOME: home,
    UNIT_NAME: 'farmslot-node',
  });
  assert.equal(read.trimEnd(), 'a\\b"c$d%e');
});

test('only a .env the node would take a token from counts, as the node reads it', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-token-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = path.join(root, 'farmslot-node');
  fs.mkdirSync(install);
  const probe = () => sourceNodeToken('node_env_token_file', { REMOTE_DIR: install }).trimEnd();
  const ignored = [
    'FARMSLOT_NODE_TOKEN=',
    'FARMSLOT_NODE_TOKEN=""',
    "FARMSLOT_NODE_TOKEN='  '",
    'FARMSLOT_NODE_TOKEN="',
    '# FARMSLOT_NODE_TOKEN=x',
    // The node drops only a literal "export " prefix, so this key is not the token.
    'export\tFARMSLOT_NODE_TOKEN=x',
    // A later line wins.
    'FARMSLOT_NODE_TOKEN=x\nFARMSLOT_NODE_TOKEN=',
  ];
  for (const text of ignored) {
    fs.writeFileSync(path.join(install, '.env'), `${text}\n`);
    assert.equal(probe(), '', `ignored: ${JSON.stringify(text)}`);
  }
  const taken = [
    'FARMSLOT_NODE_TOKEN=x',
    'export FARMSLOT_NODE_TOKEN="x"',
    '  FARMSLOT_NODE_TOKEN = x',
    // The node strips the quotes, then trims.
    'FARMSLOT_NODE_TOKEN=" abc"',
    'FARMSLOT_NODE_TOKEN=\nFARMSLOT_NODE_TOKEN=x',
    // The node's trim() also strips a byte-order mark.
    '\ufeffFARMSLOT_NODE_TOKEN=x',
  ];
  for (const text of taken) {
    fs.writeFileSync(path.join(install, '.env'), `${text}\n`);
    assert.equal(probe(), path.join(install, '.env'), `taken: ${JSON.stringify(text)}`);
  }
});

test('deploy-node installs the CLI on a local deploy with --refresh-cli', (t) => {
  const fixture = cliFixture(t);
  link(
    fixture,
    '.local/bin/farmslot',
    path.join(fixture.home, 'farmslot/packages/cli/bin/farmslot.mjs'),
  );

  const output = fixture.deploy({ machine: localMachine(), args: ['--refresh-cli'] });

  assert.match(output, /installing node CLI snapshot/);
  assert.equal(fs.readlinkSync(path.join(fixture.home, '.local/bin/farmslot')), fixture.entry);
  assert.deepEqual(
    fixture.calls().map((call) => call.argv),
    [['--version'], ['rpc', 'gateway.status']],
  );
});

// The gateway machine's dev stack runs its own node, so a full local deploy there
// would start a second one: --cli-only refreshes the CLI without the node service.
// A remote CLI refresh needs no node token either: the service is never touched.
for (const [where, machine] of [
  ['local', localMachine],
  ['remote', () => 'fixture-machine'],
]) {
  test(`deploy-node --cli-only installs the ${where} CLI and leaves the node service alone`, (t) => {
    const fixture = cliFixture(t);
    link(
      fixture,
      '.local/bin/farmslot',
      path.join(fixture.home, 'farmslot/packages/cli/bin/farmslot.mjs'),
    );

    const output = fixture.deploy({
      machine: machine(),
      args: ['--cli-only'],
      nodeTokenFile: false,
    });

    assert.match(output, /installing node CLI snapshot/);
    assert.doesNotMatch(output, /Update: bash scripts\/deploy-node\.sh/);
    assert.equal(fs.readlinkSync(path.join(fixture.home, '.local/bin/farmslot')), fixture.entry);
    assert.deepEqual(
      fixture.calls().map((call) => call.argv),
      [['--version'], ['rpc', 'gateway.status']],
    );
    assert.deepEqual(fixture.systemctl(), []);
    // No node bundle ships, and the protocol dist the CLI stage reads is present: nothing builds.
    assert.deepEqual(fixture.tscBuilds(), []);
  });
}

// Execution nodes run pack hooks from their own copies, which a full deploy
// (bundle, deps, restart) refreshes only when the node is idle. --packs-only
// syncs the pack files alone, over the real ssh stub and rsync, with no token.
test('deploy-node --packs-only syncs pack files and leaves the node install and service alone', (t) => {
  const fixture = cliFixture(t);
  fs.rmSync(path.join(fixture.root, 'bin/rsync'));
  fixture.write('pool/fixture-machine.json', '{"slots":[]}\n');
  fixture.write('projects/example/project.json', '{"name":"example"}\n');
  fixture.write('projects/example/setup/ensure-skills.sh', '#!/bin/sh\n', true);
  fixture.write('projects/example/scripts/preflight.sh', '#!/bin/sh\n', true);
  const node = path.join(fixture.home, 'farmslot-node');
  fixture.write('home/farmslot-node/projects/example/project.json', '{"name":"stale"}\n');

  const output = fixture.deploy({
    args: ['--packs-only'],
    nodeTokenFile: false,
    env: { FARMSLOT_ROOT: '', FARMSLOT_POOL_DIR: '', FARMSLOT_PROJECTS_DIR: '' },
  });

  for (const file of [
    'pool/fixture-machine.json',
    'projects/example/project.json',
    'projects/example/setup/ensure-skills.sh',
    'projects/example/scripts/preflight.sh',
  ])
    assert.equal(
      fs.readFileSync(path.join(node, file), 'utf8'),
      fs.readFileSync(path.join(fixture.root, file), 'utf8'),
      file,
    );
  assert.doesNotMatch(output, /syncing node build|installing dependencies|workspace packages/);
  for (const absent of ['dist/index.js', 'package.json', 'scripts', 'node_modules/@farmslot'])
    assert.equal(fs.existsSync(path.join(node, absent)), false, absent);
  assert.deepEqual(fixture.tscBuilds(), []);
  assert.deepEqual(fixture.systemctl(), []);
  assert.deepEqual(fixture.snapshotInstalls(), []);
  assert.deepEqual(fixture.calls(), []);
});

const fixtureGit = (cwd, ...args) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=fixture',
      '-c',
      'user.email=fixture@example.com',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );

test('concurrent dependency resolutions use their own files and leave none behind', async (t) => {
  const script = fs.readFileSync(path.join(repo, 'scripts/deploy-node.sh'), 'utf8');
  const body = /^resolve_farmslot_deps\(\) \(\n[\s\S]*?^RESOLVER$[\s\S]*?^\)$/m.exec(script)?.[0];
  assert.ok(body, 'deploy-node.sh defines resolve_farmslot_deps');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-node-resolve-test-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  // The real function and resolver; the wrapper only reports which file node was given, and
  // holds until every invocation has one, so all of them overlap.
  const count = 4;
  const run = () => {
    const child = spawn(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `${body}
node() {
  echo "$1" > "$(mktemp "$TMPDIR/started-XXXXXX")"
  for ((i = 0; i < 500; i++)); do
    local started=("$TMPDIR"/started-*)
    [[ \${#started[@]} -ge ${count} ]] && break
    sleep 0.02
  done
  command node "$@"
}
SCRIPT_DIR="$REPO_ROOT/scripts"
deps="$(resolve_farmslot_deps)"
echo "$deps"`,
      ],
      { env: { ...process.env, REPO_ROOT: repo, TMPDIR: temp }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    return once(child, 'close').then(([status]) => ({ status, stdout, stderr }));
  };
  const results = await Promise.all(Array.from({ length: count }, run));
  for (const { status, stdout, stderr } of results) {
    assert.equal(status, 0, stderr);
    assert.match(stdout, /^@farmslot\/protocol\tprotocol\t1$/m);
  }
  const started = fs.readdirSync(temp).filter((name) => name.startsWith('started-'));
  const used = started.map((name) => fs.readFileSync(path.join(temp, name), 'utf8').trim());
  assert.equal(new Set(used).size, count, used.join('\n'));
  assert.deepEqual(
    fs.readdirSync(temp).filter((name) => !name.startsWith('started-')),
    [],
    'every resolver directory is removed',
  );
});

// The real function out of the script, so each version costs a shell call and not a deploy.
test('yarn_has_age_gate accepts Yarn 4.10.0 and later, and no version it cannot read', () => {
  const script = fs.readFileSync(path.join(repo, 'scripts/deploy-node.sh'), 'utf8');
  const body = /^yarn_has_age_gate\(\) \{\n[\s\S]*?^\}$/m.exec(script)?.[0];
  assert.ok(body, 'deploy-node.sh defines yarn_has_age_gate');
  const versions = {
    '4.10.0': true,
    '4.10.0+build.1': true,
    '4.10.1-rc.1': true,
    '4.18.0': true,
    '5.0.0': true,
    '1.22.22': false,
    '3.10.0': false,
    '4.5.3': false,
    '4.7.0': false,
    '4.09.0': false,
    '4.9.4': false,
    '4.10.0-rc.1': false,
    '': false,
    '4.10': false,
    v4: false,
    'command not found: yarn': false,
    '4.10.0; touch pwned': false,
  };
  const results = execFileSync(
    'bash',
    [
      '-euo',
      'pipefail',
      '-c',
      `${body}\nfor v; do if yarn_has_age_gate "$v"; then echo true; else echo false; fi; done`,
      'bash',
      ...Object.keys(versions),
    ],
    { encoding: 'utf8' },
  );
  assert.deepEqual(
    Object.fromEntries(
      results
        .trim()
        .split('\n')
        .map((line, i) => [Object.keys(versions)[i], line]),
    ),
    Object.fromEntries(Object.entries(versions).map(([version, gate]) => [version, String(gate)])),
  );
});

for (const [version, gate, failure] of [
  ['4.7.0', false],
  ['4.10.0', true],
  ['4.18.0', true],
  ['not a version', false],
  ['', false],
  // A version from a command that then failed vouches for nothing.
  ['4.18.0', false, 'yarn-version-fails'],
]) {
  test(`deploy-node ${gate ? 'turns off' : 'leaves out'} the npm age gate for Yarn "${version}"${failure ? ' from a failed probe' : ''}`, (t) => {
    const fixture = cliFixture(t);
    fixture.write('home/yarn-version', version);
    if (failure) fixture.write(`home/${failure}`, '');
    if (!gate) fixture.write('home/yarn-rejects-age-gate', '');
    // An earlier deploy's file, which must neither survive nor pick the Yarn that is asked.
    fixture.write(
      'home/farmslot-node/.yarnrc.yml',
      'nodeLinker: pnp\nnpmMinimalAgeGate: 0\nyarnPath: old.cjs\n',
    );
    const log = path.join(fixture.root, 'deploy-stderr.log');
    const stderrFd = fs.openSync(log, 'w');
    t.after(() => fs.closeSync(stderrFd));
    // A local deploy installs the same way and leaves the CLI, which has its own Yarn, alone.
    fixture.deploy({ machine: localMachine(), stderr: stderrFd });
    const stderr = fs.readFileSync(log, 'utf8');
    assert.equal(
      fs.readFileSync(path.join(fixture.home, 'farmslot-node/.yarnrc.yml'), 'utf8'),
      `nodeLinker: node-modules\n${gate ? 'npmMinimalAgeGate: 0\n' : ''}`,
    );
    const warning = `WARNING: Yarn ${(!failure && version) || '(unknown version)'} on ${localMachine()} has no known npmMinimalAgeGate support`;
    assert.equal(stderr.includes(warning), !gate, stderr);
  });
}

test('deploy-node stops before the service when the install fails', (t) => {
  const fixture = cliFixture(t);
  fixture.deploy();
  const restarts = fixture.systemctl().length;
  assert.ok(restarts > 0);

  fixture.write('home/yarn-install-fails', '');
  assert.throws(
    () => fixture.deploy(),
    (error) =>
      /fixture install failure/.test(error.stdout) &&
      /ERROR: dependency install failed on fixture-machine .*node service left unchanged/.test(
        error.stderr,
      ),
  );
  assert.equal(fixture.systemctl().length, restarts);
});

test('an ordinary deploy leaves projects/ alone unless the node dials this host or --sync-packs', (t) => {
  const fixture = cliFixture(t);
  fixture.write('projects/example/project.json', '{"name":"example"}\n');
  const skipped = /skipping projects\/\* sync: ws:\/\/[^ ]+ is not this host's gateway/;
  const synced = /syncing project configs and hook scripts/;

  // Another host's gateway, and loopback on a remote target (that node's own gateway).
  for (const gatewayIp of ['192.0.2.10', '127.0.0.1']) {
    const output = fixture.deploy({ gatewayIp });
    assert.match(output, skipped, gatewayIp);
    assert.doesNotMatch(output, synced, gatewayIp);
  }
  // A dry run previews the same decision for a remote target, though it runs commands locally.
  assert.match(fixture.deploy({ args: ['--dry-run'] }), /^skip projects /m);
  assert.match(fixture.deploy({ gatewayIp: '192.0.2.10', args: ['--sync-packs'] }), synced);
  // The node dials this host by name: the gateway's own pack set syncs as before.
  assert.match(fixture.deploy({ gatewayIp: os.hostname() }), synced);
});

test('a deploy from the gateway host knows itself by its own Tailscale name only', (t) => {
  const fixture = cliFixture(t);
  fixture.write('projects/example/project.json', '{"name":"example"}\n');
  const tailscale = (state) =>
    fixture.write(
      'bin/tailscale',
      `#!/bin/sh\necho '${JSON.stringify({ BackendState: state, Self: { DNSName: 'Gateway.tailnet.test.' } })}'\n`,
      true,
    );
  const decision = (gatewayIp) =>
    /^(skip|sync) projects /m.exec(fixture.deploy({ gatewayIp, args: ['--dry-run'] }))?.[1];
  tailscale('Running');
  assert.equal(decision('gateway.tailnet.test'), 'sync');
  assert.equal(decision('gateway.tailnet.test.'), 'sync', 'a fully qualified name');
  assert.equal(decision('laptop.tailnet.test'), 'skip');
  // A name this host resolves to itself is still not proven to be this host for the node.
  assert.equal(decision('gateway.localhost'), 'skip');
  tailscale('Stopped');
  assert.equal(decision('gateway.tailnet.test'), 'skip');
});

test('a pack sync refuses a dirty or behind-upstream pack repo unless --allow-stale-packs', (t) => {
  const fixture = cliFixture(t);
  fs.rmSync(path.join(fixture.root, 'bin/rsync'));
  fixture.write('pool/fixture-machine.json', '{"slots":[]}\n');
  fixture.write('projects/example/project.json', '{"name":"v1"}\n');
  const pack = path.join(fixture.root, 'projects/example');
  const upstream = path.join(fixture.root, 'example-upstream.git');
  fixtureGit(fixture.root, 'init', '-q', '--bare', '-b', 'main', upstream);
  fixtureGit(pack, 'init', '-q', '-b', 'main');
  fixtureGit(pack, 'add', '-A');
  fixtureGit(pack, 'commit', '-qm', 'v1');
  fixtureGit(pack, 'remote', 'add', 'origin', upstream);
  fixtureGit(pack, 'push', '-q', '-u', 'origin', 'main');
  const synced = path.join(fixture.home, 'farmslot-node/projects/example/project.json');
  const packsOnly = (...args) =>
    fixture.deploy({
      args: ['--packs-only', ...args],
      nodeTokenFile: false,
      env: { FARMSLOT_ROOT: '', FARMSLOT_POOL_DIR: '', FARMSLOT_PROJECTS_DIR: '' },
    });

  packsOnly();
  assert.equal(fs.readFileSync(synced, 'utf8'), '{"name":"v1"}\n');

  fixture.write('projects/example/project.json', '{"name":"local edit"}\n');
  assert.throws(
    () => packsOnly(),
    (error) =>
      /stale pack repo example: uncommitted changes/.test(error.stderr) &&
      /refusing to sync stale pack repos/.test(error.stderr),
  );
  assert.equal(fs.readFileSync(synced, 'utf8'), '{"name":"v1"}\n');
  assert.match(packsOnly('--allow-stale-packs'), /syncing project configs/);
  assert.equal(fs.readFileSync(synced, 'utf8'), '{"name":"local edit"}\n');

  // Another clone moves the upstream ahead; the deploy fetches before it compares.
  fixtureGit(pack, 'checkout', '--', 'project.json');
  const other = path.join(fixture.root, 'example-other');
  fixtureGit(fixture.root, 'clone', '-q', upstream, other);
  fs.writeFileSync(path.join(other, 'project.json'), '{"name":"v2"}\n');
  fixtureGit(other, 'commit', '-qam', 'v2');
  fixtureGit(other, 'push', '-q', 'origin', 'main');
  assert.throws(
    () => packsOnly(),
    (error) => /stale pack repo example: 1 commit\(s\) behind origin\/main/.test(error.stderr),
  );
  assert.equal(fs.readFileSync(synced, 'utf8'), '{"name":"local edit"}\n');
  fixtureGit(pack, 'pull', '-q', '--ff-only');
  packsOnly();
  assert.equal(fs.readFileSync(synced, 'utf8'), '{"name":"v2"}\n');

  // An untracked hook still counts when the repo hides untracked files from status.
  fixtureGit(pack, 'config', 'status.showUntrackedFiles', 'no');
  fixture.write('projects/example/scripts/new-hook.sh', '#!/bin/sh\n', true);
  assert.throws(
    () => packsOnly(),
    (error) => /stale pack repo example: uncommitted changes/.test(error.stderr),
  );
  fs.rmSync(path.join(pack, 'scripts'), { recursive: true });

  // A configured upstream whose branch the remote no longer has cannot prove the pack is current.
  fixtureGit(pack, 'config', 'branch.main.merge', 'refs/heads/gone');
  assert.throws(
    () => packsOnly(),
    (error) =>
      /stale pack repo example: upstream of main does not resolve after fetching origin/.test(
        error.stderr,
      ),
  );
  fixtureGit(pack, 'config', 'branch.main.merge', 'refs/heads/main');

  // An upstream that cannot be fetched cannot prove the pack is current.
  fixtureGit(pack, 'remote', 'set-url', 'origin', path.join(fixture.root, 'missing-upstream.git'));
  assert.throws(
    () => packsOnly(),
    (error) =>
      /stale pack repo example: could not fetch origin to check main is current/.test(error.stderr),
  );
});

for (const mode of ['--packs-only', '--cli-only']) {
  test(`deploy-node ${mode} dry-run resolves the same marker paths outside its checkout`, (t) => {
    const { root, write } = deployFixture(t, 'node-deploy-cwd-');
    const home = path.join(root, 'target home');
    write(
      'target home/config/instance.json',
      JSON.stringify({ layout: 2, name: 'cwd-test', ports: { gateway: 8817 } }),
    );
    const script = path.join(root, 'scripts/deploy-node.sh');
    const deploy = (cwd) =>
      spawnSync('bash', [script, 'fixture', '--home', home, mode, '--dry-run'], {
        cwd,
        // The running node first: a fixture HOME breaks a version-manager (asdf) node shim.
        env: {
          HOME: path.join(root, 'home'),
          PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
        },
        encoding: 'utf8',
        timeout: 5000,
      });
    const inside = deploy(root);
    assert.ifError(inside.error);
    assert.equal(inside.status, 0, inside.stderr);
    assert.match(inside.stdout, /FARM_LAYOUT='2'/);
    assert.match(inside.stdout, /GATEWAY_PORT='8817'/);

    const outside = deploy(path.dirname(root));
    assert.ifError(outside.error);
    assert.equal(outside.status, 0, outside.stderr);
    assert.equal(outside.stdout, inside.stdout);
  });
}

test('deploy-node refuses --packs-only with a CLI refresh', (t) => {
  const fixture = cliFixture(t);
  for (const flag of ['--cli-only', '--refresh-cli'])
    assert.throws(
      () => fixture.deploy({ args: ['--packs-only', flag], nodeTokenFile: false }),
      (error) =>
        /--packs-only cannot be combined with --cli-only or --refresh-cli/.test(error.stderr),
    );
});

test('deploy-node refuses --packs-only with a node token file', (t) => {
  const fixture = cliFixture(t);
  assert.throws(
    () => fixture.deploy({ args: ['--packs-only'] }),
    (error) => /--packs-only needs no node token/.test(error.stderr),
  );
});

test('deploy-node --cli-only builds only the protocol dist, and only when it is missing', (t) => {
  const fixture = cliFixture(t);
  fs.rmSync(path.join(fixture.root, 'packages/protocol/dist/node/slot-by-repo.js'));

  fixture.deploy({ machine: 'fixture-machine', args: ['--cli-only'], nodeTokenFile: false });

  assert.deepEqual(fixture.tscBuilds(), ['protocol']);
});

test('deploy-node verifies in bash -lc without a tmux server, whatever the zsh dotfiles say', (t) => {
  const fixture = cliFixture(t, { tmuxServer: false });
  // A stale CLI first on zsh's PATH must not matter: workers never start in zsh.
  fixture.write('home/stale/farmslot', '#!/bin/sh\necho stale\n', true);
  for (const file of ['.zshrc', '.zprofile'])
    fixture.write(`home/${file}`, 'export PATH="$HOME/stale:$PATH"\n');

  const output = fixture.deploy({ shell: '/bin/zsh' });

  assert.match(output, /no tmux server running; probing in bash -lc/);
  assert.deepEqual(fixture.tmuxLaunches(), []);
  assert.deepEqual(
    fixture.calls().map((call) => call.argv),
    [['--version'], ['rpc', 'gateway.status']],
  );
});

test('deploy-node verifies when the bash login profile never adds ~/.local/bin', (t) => {
  const fixture = cliFixture(t);
  fixture.write('home/.bash_profile', 'export PATH="/usr/local/bin:$PATH"\n');

  fixture.deploy();

  assert.deepEqual(
    fixture.calls().map((call) => [call.argv, call.script]),
    [
      [['--version'], fs.realpathSync(fixture.entry)],
      [['rpc', 'gateway.status'], fs.realpathSync(fixture.entry)],
    ],
  );
});

// The node reads FARMSLOT_NODE_TOKEN from an env file in or above its install
// dir ahead of the service's own: a stale one there (mini and macwork kept an
// old ~/farmslot-node/.env) left nodes failing auth after a deploy
// that reported success.
test('deploy-node fails before the service is reloaded when an env file shadows the node token', (t) => {
  const fixture = cliFixture(t);
  const file = path.join(fixture.home, 'farmslot-node/.env');
  fixture.write('home/farmslot-node/.env', 'FARMSLOT_NODE_TOKEN=stale-file-credential\n');
  assert.throws(fixture.deploy, (error) => {
    assert.equal(error.status, 1);
    const stderr = String(error.stderr);
    assert.ok(
      stderr.includes(
        `[deploy] ERROR: ${fs.realpathSync(file)} sets FARMSLOT_NODE_TOKEN, which the node reads instead of the deployed token\n` +
          '  fix: remove that line (or move the file aside), then redeploy\n',
      ),
      stderr,
    );
    assert.match(
      stderr,
      /node token check failed on fixture-machine; the service was not reloaded/,
    );
    assert.doesNotMatch(
      `${error.stdout}${stderr}`,
      /stale-file-credential|fixture-node-credential|fixture-operator-secret/,
    );
    return true;
  });
  assert.deepEqual(fixture.systemctl(), []);
  assert.equal(
    fs.existsSync(path.join(fixture.home, '.config/systemd/user/farmslot-node.service')),
    false,
  );
  assert.deepEqual(fixture.calls(), []);
});

// A local deploy (no ssh, no CLI refresh) runs the same check in the operator's shell.
test('deploy-node deploys when the env file holds the deployed node token', (t) => {
  const fixture = cliFixture(t);
  fixture.write('home/farmslot-node/.env', 'FARMSLOT_NODE_TOKEN=fixture-node-credential\n');

  const output = fixture.deploy({ machine: localMachine() });

  assert.match(output, /checking for an env file that shadows the node token/);
  assert.ok(
    fixture.systemctl().some((line) => line.includes('restart farmslot-node')),
    fixture.systemctl().join('\n'),
  );
});

// A native node runs as `$SHELL -lc 'exec …'`, and so does its check. The login
// profile may print and may export FARMSLOT_ROOT: here at a decoy whose env file
// holds the deployed token and, searched first, would hide the stale one. It may also
// export NODE_OPTIONS, here a preload that would fail the check before it reads anything.
test('deploy-node runs the native check through the login shell and still refuses a shadowing file', (t) => {
  const fixture = cliFixture(t);
  fixture.write('home/decoy/.env', 'FARMSLOT_NODE_TOKEN=fixture-node-credential\n');
  fixture.write(
    'home/.bash_profile',
    'echo "login banner from the profile"\nexport FARMSLOT_ROOT="$HOME/decoy"\n' +
      'export NODE_OPTIONS="--require $HOME/interactive-preload.cjs"\n',
  );
  fixture.write(
    'home/interactive-preload.cjs',
    "throw new Error('NODE_OPTIONS reached the node');\n",
  );
  fixture.write('home/farmslot-node/.env', 'FARMSLOT_NODE_TOKEN=stale-file-credential\n');
  assert.throws(
    () => fixture.deploy({ env: { FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'fixture-owner' } }),
    (error) => {
      assert.equal(error.status, 1);
      assert.match(String(error.stdout), /login banner from the profile/);
      const stderr = String(error.stderr);
      assert.ok(
        stderr.includes(
          `[deploy] ERROR: ${fs.realpathSync(path.join(fixture.home, 'farmslot-node/.env'))} sets FARMSLOT_NODE_TOKEN`,
        ),
        stderr,
      );
      assert.match(
        stderr,
        /node token check failed on fixture-machine; the service was not reloaded/,
      );
      assert.doesNotMatch(
        `${error.stdout}${stderr}`,
        /stale-file-credential|fixture-node-credential/,
      );
      return true;
    },
  );
  assert.deepEqual(fixture.systemctl(), []);
});

// Without --node-token-file the service uses only an explicit node credential.
for (const [held, deploys] of [
  ['fixture-node-credential', true],
  ['different-node-credential', false],
]) {
  test(`deploy-node checks a node-token-only deploy against that token (${deploys ? 'matching' : 'differing'} file)`, (t) => {
    const fixture = cliFixture(t);
    fixture.write('home/farmslot-node/.env', `FARMSLOT_NODE_TOKEN=${held}\n`);
    const deploy = () =>
      fixture.deploy({
        machine: localMachine(),
        nodeTokenFile: false,
        env: { FARMSLOT_NODE_TOKEN: 'fixture-node-credential' },
      });
    if (deploys) {
      assert.match(deploy(), /checking for an env file that shadows the node token/);
      assert.ok(fixture.systemctl().some((line) => line.includes('restart farmslot-node')));
      return;
    }
    assert.throws(deploy, (error) => {
      assert.match(String(error.stderr), /sets FARMSLOT_NODE_TOKEN, which the node reads instead/);
      assert.doesNotMatch(
        `${error.stdout}${error.stderr}`,
        /fixture-operator-secret|fixture-node-credential/,
      );
      return true;
    });
    assert.deepEqual(fixture.systemctl(), []);
  });
}

// With no token the service carries none for an env file to shadow.
test('deploy-node skips the token check when it deploys no token', (t) => {
  const fixture = cliFixture(t);
  fixture.write('home/farmslot-node/.env', 'FARMSLOT_NODE_TOKEN=file-credential\n');

  const output = fixture.deploy({
    machine: localMachine(),
    nodeTokenFile: false,
    env: { FARMSLOT_GATEWAY_TOKEN: '' },
  });

  assert.doesNotMatch(output, /shadows the node token/);
  assert.ok(fixture.systemctl().some((line) => line.includes('restart farmslot-node')));
});

// A port on loopback: listening (until the test ends) or, once closed, free.
const loopbackPort = async (t, { listening }) => {
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  if (listening) t.after(() => server.close());
  else await new Promise((resolve) => server.close(resolve));
  return String(port);
};

test('deploy-node fails loudly with the fix when the gateway answers but the RPC fails', async (t) => {
  const fixture = cliFixture(t);
  fixture.write('home/gateway-down', '');
  const port = await loopbackPort(t, { listening: true });
  assert.throws(
    () => fixture.deploy({ env: { GATEWAY_PORT: port } }),
    (error) => {
      assert.notEqual(error.status, 0);
      const stderr = String(error.stderr);
      assert.match(
        stderr,
        new RegExp(`rpc gateway\\.status failed against ws://127\\.0\\.0\\.1:${port}`),
      );
      assert.match(
        stderr,
        new RegExp(
          `FARMSLOT_HOME=.+ farmslot gateway add <name> ws://127\\.0\\.0\\.1:${port} && FARMSLOT_HOME=.+ farmslot login <name>`,
        ),
      );
      assert.doesNotMatch(`${error.stdout}${stderr}`, /WARNING/);
      assert.match(stderr, /workers on fixture-machine cannot use the deployed farmslot CLI/);
      assert.doesNotMatch(
        `${error.stdout}${stderr}`,
        /fixture-operator-secret|fixture-node-credential/,
      );
      return true;
    },
  );
});

test('deploy-node warns and succeeds when nothing listens on the gateway port', async (t) => {
  const fixture = cliFixture(t);
  fixture.write('home/gateway-down', '');
  const port = await loopbackPort(t, { listening: false });

  const output = fixture.deploy({ env: { GATEWAY_PORT: port } });

  assert.match(output, /farmslot 0\.0\.0-fixture/);
  assert.match(
    output,
    new RegExp(
      `\\[deploy\\] WARNING: prod gateway unreachable at ws://127\\.0\\.0\\.1:${port}; CLI installed and verified; rerun the deploy to verify when it is up$`,
      'm',
    ),
  );
  assert.doesNotMatch(output, /cannot use the deployed farmslot CLI/);
  // The stored profiles are listed (names and URLs) for an answering alias before the
  // gateway counts as down; with none, nothing else is called.
  assert.deepEqual(
    fixture.calls().map((call) => call.argv),
    [['--version'], ['rpc', 'gateway.status'], ['--json', 'gateway', 'list']],
  );
});

const unitGatewayUrl = (fixture) =>
  /^Environment=GATEWAY_URL=(.*)$/m.exec(fs.readFileSync(unitPath(fixture), 'utf8'))?.[1];
const seedUnit = (fixture, gatewayUrl) =>
  fixture.write(
    'home/.config/systemd/user/farmslot-node.service',
    `[Service]\nEnvironment=GATEWAY_URL=${gatewayUrl}\nEnvironment="FARMSLOT_NODE_TOKEN=fixture-kept-token"\n`,
  );

for (const [installed, port] of [
  ['ws://macpro.tail73dab7.ts.net:7777', '7777'],
  ['wss://macpro.tail73dab7.ts.net:7777/', '7777'],
  ['ws://macpro.tail73dab7.ts.net', '80'],
])
  test(`an update without [gateway-ip] keeps the installed gateway URL ${installed}`, (t) => {
    const fixture = cliFixture(t);
    seedUnit(fixture, installed);
    const output = fixture.deploy({
      nodeTokenFile: false,
      gatewayIp: '',
      env: { GATEWAY_PORT: port },
    });
    assert.equal(unitGatewayUrl(fixture), installed);
    assert.match(output, /keeping the gateway URL the installed node service dials/);
    assert.equal(unitToken(fixture), 'fixture-kept-token');
    // Workers verify against the URL the node dials.
    const verify = fixture.calls().find((call) => call.argv.join(' ') === 'rpc gateway.status');
    assert.equal(verify.gwUrl, installed);
  });

test('the installed gateway URL is read as systemd reads it: the last assignment wins', (t) => {
  const fixture = cliFixture(t);
  fixture.write(
    'home/.config/systemd/user/farmslot-node.service',
    '[Service]\nEnvironment=GATEWAY_URL=ws://old.example:7777\nEnvironment="GATEWAY_URL=ws://macpro.tail73dab7.ts.net:7777"\nEnvironment="FARMSLOT_NODE_TOKEN=fixture-kept-token"\n',
  );
  fixture.deploy({ nodeTokenFile: false, gatewayIp: '', env: { GATEWAY_PORT: '7777' } });
  assert.equal(unitGatewayUrl(fixture), 'ws://macpro.tail73dab7.ts.net:7777');
});

test('the installed gateway URL is read through spaced and single-quoted assignments', (t) => {
  const fixture = cliFixture(t);
  fixture.write(
    'home/.config/systemd/user/farmslot-node.service',
    [
      '[Service]',
      'Environment=GATEWAY_URL=ws://old.example:7777',
      "Environment='GATEWAY_URL=ws://mid.example:7777'",
      'Environment = GATEWAY_URL=ws://macpro.tail73dab7.ts.net:7777',
      'Environment="FARMSLOT_NODE_TOKEN=fixture-kept-token"',
      '',
    ].join('\n'),
  );
  fixture.deploy({ nodeTokenFile: false, gatewayIp: '', env: { GATEWAY_PORT: '7777' } });
  assert.equal(unitGatewayUrl(fixture), 'ws://macpro.tail73dab7.ts.net:7777');
});

test('an explicit [gateway-ip] replaces the installed gateway URL', (t) => {
  const fixture = cliFixture(t);
  seedUnit(fixture, 'ws://macpro.tail73dab7.ts.net:7777');
  const output = fixture.deploy({
    nodeTokenFile: false,
    gatewayIp: '127.0.0.1',
    env: { GATEWAY_PORT: '7777' },
  });
  assert.equal(unitGatewayUrl(fixture), 'ws://127.0.0.1:7777');
  assert.doesNotMatch(output, /keeping the gateway URL/);
});

for (const [installed, why] of [
  [
    'ws://macpro.tail73dab7.ts.net:9999',
    /ws:\/\/macpro\.tail73dab7\.ts\.net:9999 is not on this instance gateway port 7777/,
  ],
  [
    'wss://macpro.tail73dab7.ts.net',
    /wss:\/\/macpro\.tail73dab7\.ts\.net:443 is not on this instance gateway port 7777/,
  ],
  ['ws://macpro.tail73dab7.ts.net:7777/gw', /carries credentials, a path, a query or a fragment/],
  ['http://macpro.tail73dab7.ts.net:7777', /scheme http: is not ws: or wss:/],
  // Option-shaped input reaches the URL check as data, never as a node option.
  ['--version', /it is not a URL/],
])
  test(`an update refuses an installed gateway URL it cannot keep: ${installed}`, (t) => {
    const fixture = cliFixture(t);
    seedUnit(fixture, installed);
    assert.throws(
      () => fixture.deploy({ nodeTokenFile: false, gatewayIp: '', env: { GATEWAY_PORT: '7777' } }),
      (error) => {
        const stderr = String(error.stderr);
        assert.match(stderr, /installed node service dials a gateway URL this deploy cannot keep/);
        assert.match(stderr, why);
        assert.match(stderr, /Pass \[gateway-ip\] to replace it/);
        assert.doesNotMatch(`${error.stdout}${stderr}`, /^v\d+\.\d+\.\d+$/m);
        return true;
      },
    );
    assert.equal(unitGatewayUrl(fixture), installed, 'the service definition is untouched');
  });

const seedProfiles = (fixture, port, { answers, exact = false, scheme = 'ws' }) => {
  fixture.write('home/gw-url-unmatched', '');
  if (answers) fixture.write('home/gateway-alias-answers', '');
  fixture.write(
    'home/gateways-list.json',
    JSON.stringify({
      active: 'fixture-gw',
      gateways: [
        ...(exact
          ? [
              // Not GW_URL's exact path, as the CLI compares it.
              { name: 'other-path', url: `ws://127.0.0.1:${port}//`, loggedIn: true },
              { name: 'inactive-dup', url: `ws://127.0.0.1:${port}`, loggedIn: true },
              { name: 'exact-gw', url: `ws://127.0.0.1:${port}/`, loggedIn: true, active: true },
            ]
          : []),
        { name: 'fixture-gw', url: `${scheme}://localhost:${port}`, loggedIn: true },
        { name: 'other-port', url: `ws://localhost:${Number(port) + 1}`, loggedIn: true },
        { name: 'logged-out', url: `ws://127.0.0.2:${port}`, loggedIn: false },
      ],
    }),
  );
};

for (const listening of [true, false])
  test(`the worker verify names the exact fix when GW_URL is another host name of a logged-in profile (gateway ${listening ? 'reachable' : 'unreachable'} at GW_URL)`, async (t) => {
    const fixture = cliFixture(t);
    const port = await loopbackPort(t, { listening });
    seedProfiles(fixture, port, { answers: true });
    assert.throws(
      () =>
        fixture.deploy({
          env: { GATEWAY_PORT: port, FARMSLOT_URL: `ws://localhost:${port}` },
        }),
      (error) => {
        const stderr = String(error.stderr);
        const gwUrl = `ws://127\\.0\\.0\\.1:${port}`;
        assert.match(
          stderr,
          new RegExp(`rpc gateway\\.status failed against ${gwUrl}, which no stored profile names`),
        );
        assert.match(
          stderr,
          /profile 'fixture-gw' answers gateway\.status on the same port at host localhost$/m,
        );
        assert.match(
          stderr,
          new RegExp(
            `^ {4}GATEWAY_PORT=${port} bash scripts/deploy-node\\.sh fixture-machine localhost$`,
            'm',
          ),
        );
        assert.match(stderr, new RegExp(`farmslot gateway add <name> ${gwUrl} &&`));
        assert.doesNotMatch(stderr, /other-port|logged-out/);
        assert.doesNotMatch(`${error.stdout}${stderr}`, /WARNING/);
        assert.match(stderr, /workers on fixture-machine cannot use the deployed farmslot CLI/);
        assert.doesNotMatch(
          `${error.stdout}${stderr}`,
          /fixture-operator-secret|fixture-node-credential/,
        );
        return true;
      },
    );
    // The alias is checked with its own profile; no call carries a credential from the shell,
    // and FARMSLOT_URL never overrides the worker's GW_URL.
    const calls = fixture.calls();
    assert.ok(
      calls.some((call) => call.argv.join(' ') === '--gateway fixture-gw rpc gateway.status'),
    );
    assert.ok(
      !calls.some((call) => call.argv.includes('other-port') || call.argv.includes('logged-out')),
    );
    assert.deepEqual(
      calls.flatMap((call) => call.credentials),
      [],
    );
    assert.ok(!calls.some((call) => 'farmslotUrl' in call));
  });

// A gateway answering /health from its own process (fixture.deploy blocks this one); the instance
// id is `one` unless byHost names another for the host the client dialed (null: no id).
const healthGateway = async (t, byHost = {}) => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const server = require('node:http').createServer((req, res) => {
        const host = new URL('http://' + req.headers.host).hostname;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const byHost = ${JSON.stringify(byHost)};
        res.end(JSON.stringify({ status: 'ok', instance: host in byHost ? byHost[host] : 'one' }));
      });
      server.listen(0, () => console.log(server.address().port));`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  t.after(() => child.kill('SIGKILL'));
  const [chunk] = await once(child.stdout, 'data');
  return String(chunk).trim();
};

test('the worker verify states the redeploy fix outright when /health proves the alias is the same gateway', async (t) => {
  const fixture = cliFixture(t);
  const port = await healthGateway(t);
  seedProfiles(fixture, port, { answers: true });
  assert.throws(
    () => fixture.deploy({ env: { GATEWAY_PORT: port } }),
    (error) => {
      const stderr = String(error.stderr);
      assert.match(stderr, /^ {2}both hosts answer \/health as the same gateway process$/m);
      assert.match(stderr, /^ {2}fix: redeploy the node to dial that host:$/m);
      assert.match(
        stderr,
        new RegExp(
          `^ {4}GATEWAY_PORT=${port} bash scripts/deploy-node\\.sh fixture-machine localhost$`,
          'm',
        ),
      );
      assert.doesNotMatch(stderr, /if it is the same gateway/);
      return true;
    },
  );
});

test('the worker verify names a proven same-gateway alias before an active one of unknown identity', async (t) => {
  const fixture = cliFixture(t);
  const port = await healthGateway(t, { localhost: null });
  seedProfiles(fixture, port, { answers: true });
  const listed = JSON.parse(fs.readFileSync(path.join(fixture.home, 'gateways-list.json'), 'utf8'));
  listed.gateways.push({ name: 'ipv6-gw', url: `ws://[::1]:${port}`, loggedIn: true });
  fixture.write('home/gateways-list.json', JSON.stringify(listed));
  assert.throws(
    () => fixture.deploy({ env: { GATEWAY_PORT: port } }),
    (error) => {
      const stderr = String(error.stderr);
      assert.match(
        stderr,
        /profile 'ipv6-gw' answers gateway\.status on the same port at host \[::1\]$/m,
      );
      assert.match(stderr, /^ {2}both hosts answer \/health as the same gateway process$/m);
      assert.doesNotMatch(stderr, /profile 'fixture-gw'/);
      return true;
    },
  );
});

test('the worker verify never names a profile whose host answers /health as another gateway', async (t) => {
  const fixture = cliFixture(t);
  const port = await healthGateway(t, { localhost: 'two' });
  seedProfiles(fixture, port, { answers: true });
  assert.throws(
    () => fixture.deploy({ env: { GATEWAY_PORT: port } }),
    (error) => {
      const stderr = String(error.stderr);
      assert.doesNotMatch(
        stderr,
        /answers gateway\.status|deploy-node\.sh fixture-machine localhost/,
      );
      assert.match(stderr, /fix: store a service gateway profile for that URL in /);
      return true;
    },
  );
  assert.ok(!fixture.calls().some((call) => call.argv.includes('--gateway')));
});

test('the worker verify keeps the generic fix when no alias profile answers', async (t) => {
  const fixture = cliFixture(t);
  const port = await loopbackPort(t, { listening: true });
  seedProfiles(fixture, port, { answers: false });
  assert.throws(
    () => fixture.deploy({ env: { GATEWAY_PORT: port } }),
    (error) => {
      const stderr = String(error.stderr);
      assert.doesNotMatch(
        stderr,
        /answers gateway\.status|deploy-node\.sh fixture-machine localhost/,
      );
      assert.match(stderr, /fix: store a service gateway profile for that URL in /);
      return true;
    },
  );
});

test('the worker verify never suggests a ws:// redeploy for a wss:// gateway', async (t) => {
  const fixture = cliFixture(t);
  const port = await loopbackPort(t, { listening: true });
  seedUnit(fixture, `wss://127.0.0.1:${port}`);
  seedProfiles(fixture, port, { answers: true, scheme: 'wss' });
  assert.throws(
    () => fixture.deploy({ nodeTokenFile: false, gatewayIp: '', env: { GATEWAY_PORT: port } }),
    (error) => {
      const stderr = String(error.stderr);
      assert.match(
        stderr,
        /profile 'fixture-gw' answers gateway\.status on the same port at host localhost$/m,
      );
      assert.doesNotMatch(stderr, /bash scripts\/deploy-node\.sh/);
      assert.match(
        stderr,
        new RegExp(
          `fix: if it is the same gateway, store a profile for wss://127\\.0\\.0\\.1:${port}:`,
        ),
      );
      assert.match(
        stderr,
        new RegExp(`farmslot gateway add <name> wss://127\\.0\\.0\\.1:${port} &&`),
      );
      return true;
    },
  );
});

// A layout 2 home carries its own instance name (never "dev"), and its CLI reads config/gateways.json.
const layout2Fixture = (t) => {
  const fixture = cliFixture(t);
  const home = path.join(fixture.home, 'fleet-child');
  fixture.write(
    'home/fleet-child/config/instance.json',
    JSON.stringify({ layout: 2, name: 'fleet-dev' }),
  );
  const receipt = path.join(home, 'node-worker-cli-health.json');
  return {
    fixture,
    home,
    readReceipt: () => JSON.parse(fs.readFileSync(receipt, 'utf8')),
    deploy: (port) =>
      fixture.deploy({ args: ['--cli-only', '--home', home], env: { GATEWAY_PORT: port } }),
  };
};

test('a layout 2 deploy records a missing worker login with its reason, and a later pass clears it', async (t) => {
  const { fixture, home, readReceipt, deploy } = layout2Fixture(t);
  const port = await loopbackPort(t, { listening: true });
  fixture.write('home/gw-url-unmatched', '');
  assert.throws(
    () => deploy(port),
    (error) => {
      const stderr = String(error.stderr);
      assert.match(
        stderr,
        new RegExp(
          `store a service gateway profile for that URL in ${home}/config/gateways\\.json:$`,
          'm',
        ),
      );
      assert.match(
        stderr,
        /farmslot credential issue --principal farm-automation --name fixture-machine-workers --secret-file <private-file>/,
      );
      return true;
    },
  );
  const failed = readReceipt();
  assert.equal(failed.ok, false);
  assert.equal(
    failed.reason,
    `farmslot rpc gateway.status failed against ws://127.0.0.1:${port}, which has no profile in ${home}/config/gateways.json`,
  );
  fs.rmSync(path.join(fixture.home, 'gw-url-unmatched'));
  deploy(port);
  assert.equal(readReceipt().ok, true);
});

test('a deploy that cannot reach the gateway leaves the recorded worker login result alone', async (t) => {
  const fixture = cliFixture(t);
  const receipt = 'home/.farmslot-dev/node-worker-cli-health.json';
  const earlier = { ok: false, checkedAt: '2026-12-24T00:00:00.000Z', reason: 'no profile' };
  fixture.write(receipt, JSON.stringify(earlier));
  fixture.write('home/gateway-down', '');
  const port = await loopbackPort(t, { listening: false });
  const output = fixture.deploy({
    instance: 'dev',
    args: ['--cli-only'],
    env: { GATEWAY_PORT: port },
  });
  assert.match(output, /WARNING: dev gateway unreachable/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixture.root, receipt), 'utf8')), earlier);
});

test('the worker verify sends a failing exact profile to login, never to an alias', async (t) => {
  const fixture = cliFixture(t);
  const port = await loopbackPort(t, { listening: true });
  seedProfiles(fixture, port, { answers: true, exact: true });
  assert.throws(
    () => fixture.deploy({ env: { GATEWAY_PORT: port } }),
    (error) => {
      const stderr = String(error.stderr);
      assert.match(
        stderr,
        /fix: profile 'exact-gw' stores that URL but its credential failed; log in again:/,
      );
      assert.match(
        stderr,
        /^ {4}FARMSLOT_HOME=.+ farmslot login exact-gw --token - < <private-file>$/m,
      );
      assert.doesNotMatch(stderr, /answers gateway\.status|deploy-node\.sh fixture-machine/);
      return true;
    },
  );
  assert.ok(!fixture.calls().some((call) => call.argv.includes('--gateway')));
});

test('deploy-node verifies the deployed CLI ahead of an asdf-installed farmslot', (t) => {
  const fixture = cliFixture(t);
  fixture.write('home/.asdf/shims/farmslot', '#!/bin/sh\necho stale; exit 1\n', true);

  const output = fixture.deploy();

  assert.match(output, /farmslot 0\.0\.0-fixture/);
  assert.equal(fixture.calls()[0].script, fs.realpathSync(fixture.entry));
});

test('deploy-node keeps the yarn log and installs nothing when the CLI install fails', (t) => {
  const fixture = cliFixture(t);
  fixture.write('home/yarn-fails', '');
  assert.throws(fixture.deploy, (error) => {
    assert.match(
      String(error.stderr),
      /yarn workspaces focus @farmslot\/cli failed for the node CLI; full log: .*\.yarn-install\.log/,
    );
    return true;
  });
  assert.deepEqual(fs.readdirSync(fixture.cliRoot), [`${fixture.sha}.yarn-install.log`]);
  assert.match(
    fs.readFileSync(path.join(fixture.cliRoot, `${fixture.sha}.yarn-install.log`), 'utf8'),
    /fixture yarn failure/,
  );
  assert.equal(fs.existsSync(path.join(fixture.home, '.local/bin/farmslot')), false);
});

test('deploy-node keeps the log and installs nothing when building the CLI packages fails', (t) => {
  const fixture = cliFixture(t);
  fixture.write('home/build-fails', '');
  assert.throws(fixture.deploy, (error) => {
    assert.match(
      String(error.stderr),
      /building the node CLI's packages failed; full log: .*\.yarn-install\.log/,
    );
    return true;
  });
  assert.deepEqual(fs.readdirSync(fixture.cliRoot), [`${fixture.sha}.yarn-install.log`]);
  assert.match(
    fs.readFileSync(path.join(fixture.cliRoot, `${fixture.sha}.yarn-install.log`), 'utf8'),
    /fixture build failure/,
  );
  assert.equal(fs.existsSync(path.join(fixture.home, '.local/bin/farmslot')), false);
});

// Overlapping deploys on one machine serialize on the node: a deploy waits for a
// live holder, takes over a lock whose holder is gone, and releases it after.
test('deploy-node takes over a stale CLI lock, clears its partial install and releases the lock', (t) => {
  const fixture = cliFixture(t);
  const lock = path.join(fixture.cliRoot, '.lock');
  fixture.write(`home/.local/share/farmslot-cli/${'d'.repeat(40)}.partial.killed/yarn.lock`, '');
  // A holder killed before it wrote its pid: stale once a minute old.
  fs.mkdirSync(lock);
  const twoMinutesAgo = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, twoMinutesAgo, twoMinutesAgo);

  const output = fixture.deploy();

  assert.match(output, new RegExp(`removing stale lock ${lock}\\n`));
  assert.match(output, /removed stale .*\.partial\.killed/);
  assert.deepEqual(fs.readdirSync(fixture.cliRoot), [fixture.sha]);
  assert.equal(fixture.calls().length, 2);
});

test('deploy-node fails with the fix while another live deploy holds the CLI lock', (t) => {
  const fixture = cliFixture(t);
  fixture.write('home/.local/share/farmslot-cli/.lock/pid', `${process.pid}\n`);
  assert.throws(
    () => fixture.deploy({ env: { CLI_LOCK_WAIT_SECONDS: '3' } }),
    (error) => {
      assert.match(
        String(error.stderr),
        new RegExp(`another deploy has held .*/\\.lock for 3 s \\(pid ${process.pid}\\)`),
      );
      return true;
    },
  );
  assert.equal(fs.existsSync(fixture.snapshot), false);
  assert.equal(
    fs.readFileSync(path.join(fixture.cliRoot, '.lock/pid'), 'utf8'),
    `${process.pid}\n`,
    "the holder's lock is left alone",
  );
});

test('deploy-node refuses a CLI install that rewrites the committed yarn.lock', (t) => {
  const fixture = cliFixture(t);
  fixture.write('home/yarn-edits-lock', '');
  assert.throws(fixture.deploy, (error) => {
    assert.match(String(error.stderr), /installing the node CLI changed yarn\.lock/);
    return true;
  });
  assert.deepEqual(fs.readdirSync(fixture.cliRoot), [`${fixture.sha}.yarn-install.log`]);
  assert.equal(fs.existsSync(path.join(fixture.home, '.local/bin/farmslot')), false);
});

test('deploy-node gives up on a verify session that never finishes and kills only that session', (t) => {
  const fixture = cliFixture(t);
  fixture.write('home/tmux-hangs', '');
  assert.throws(
    () => fixture.deploy({ env: { CLI_VERIFY_TIMEOUT_SECONDS: '2' } }),
    (error) => {
      assert.match(String(error.stderr), /the worker-shell verify did not finish within 2 s/);
      return true;
    },
  );
  assert.equal(fixture.tmuxLaunches().length, 1);
  const kills = fixture.tmuxKills();
  assert.equal(kills.length, 1);
  assert.match(kills[0], /^kill-session -t =farmslot-cli-verify-\d+$/);
});

// The node-side refresh script, run straight from the CLI stage deploy-node.sh sources: contenders
// started together over a lock left by a dead holder must take it one at a
// time. Each installs its own revision; the fake yarn brackets the install.
test('node CLI refreshes started together over a stale lock never overlap', async (t) => {
  const refresh = /CLI_REFRESH=\$\(cat << 'REFRESH'\n([\s\S]*?)\nREFRESH\n/.exec(
    fs.readFileSync(path.join(repo, 'scripts/lib/node-cli-refresh.sh'), 'utf8'),
  )[1];
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'node-deploy-lock-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'yarn'),
    '#!/bin/sh\n[ "$1" != --version ] || { echo 4.5.3; exit 0; }\n' +
      'sha=$(basename "$PWD"); sha=${sha%%.partial.*}\n' +
      'echo "start $sha" >> "$HOME/yarn.log"; /bin/sleep 0.05; echo "end $sha" >> "$HOME/yarn.log"\n',
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexec /bin/sleep 0.01\n', { mode: 0o755 });
  // The node this refresh runs with, as a deploy always passes one: the link
  // verification resolves paths through it rather than a system python.
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const source = path.join(base, 'source');
  fs.mkdirSync(path.join(source, 'packages/cli/bin'), { recursive: true });
  fs.writeFileSync(path.join(source, 'yarn.lock'), '# fixture lockfile\n');
  fs.writeFileSync(path.join(source, 'packages/cli/bin/farmslot.mjs'), FAKE_CLI);
  // The archive stands in for the repo, which ships both bins; without the
  // agent one every installed snapshot here leaves a dangling agent link.
  fs.mkdirSync(path.join(source, 'packages/agent-runtime/bin'), { recursive: true });
  fs.writeFileSync(path.join(source, 'packages/agent-runtime/bin/farmslot-agent.mjs'), FAKE_CLI);
  const archive = path.join(base, 'cli.tar');
  execFileSync('tar', ['-cf', archive, '-C', source, '.']);

  // Each contender runs in its own process group; whatever happens, kill any
  // group still running and wait for it before the test ends.
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const closed = new Promise((resolve) => child.once('close', resolve));
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
      await closed;
    }
  });

  for (let iteration = 0; iteration < 3; iteration += 1) {
    const home = path.join(base, `home-${iteration}`);
    const root = path.join(home, '.local/share/farmslot-cli');
    fs.mkdirSync(path.join(root, '.lock'), { recursive: true });
    fs.writeFileSync(path.join(root, '.lock/pid'), `${spawnSync('true').pid}\n`);
    const runs = ['1', '2', '3'].map((digit) => {
      const sha = `${digit}${iteration}`.padEnd(40, '0');
      const input = fs.openSync(archive, 'r');
      const child = spawn(
        'bash',
        [
          '-c',
          refresh,
          '_',
          root,
          sha,
          'f'.repeat(64),
          bin,
          // The loop sleeps `sleep` once per attempt and the fixture stubs that
          // to 0.01s, so this is a budget in iterations, not seconds: 30 left
          // the waiters about a second of real time, and any test sharing the
          // job starved them. Production waits 600.
          '600',
          path.join(home, '.farmslot'),
          path.join(home, '.local/bin'),
          'legacy',
          ...legacyCliBinDirs(home),
        ],
        {
          env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home },
          stdio: [input, 'pipe', 'pipe'],
          detached: true,
        },
      );
      fs.closeSync(input);
      children.push(child);
      let output = '';
      child.stdout.on('data', (chunk) => (output += chunk));
      child.stderr.on('data', (chunk) => (output += chunk));
      return new Promise((resolve) => child.on('close', (code) => resolve({ code, output })));
    });
    const results = await Promise.all(runs);
    for (const { code, output } of results) assert.equal(code, 0, output);
    const reaps = results.filter(({ output }) => output.includes('removing stale lock'));
    assert.equal(reaps.length, 1, 'exactly one contender takes over the stale lock');
    // Each contender's focused install and package build run whole under the lock.
    const installs = fs.readFileSync(path.join(home, 'yarn.log'), 'utf8').trim().split('\n');
    assert.equal(installs.length, 12);
    for (let index = 0; index < installs.length; index += 2) {
      const [start, end] = installs.slice(index, index + 2);
      assert.match(start, /^start /, installs.join('\n'));
      assert.equal(end, start.replace('start', 'end'), installs.join('\n'));
    }
    const live = fs.readlinkSync(path.join(home, '.local/bin/farmslot'));
    assert.ok(fs.existsSync(live), `the farmslot link dangles: ${live}`);
    assert.deepEqual(
      fs.readdirSync(root).filter((name) => name.startsWith('.lock')),
      [],
      'the lock and the reap mutex are released',
    );
  }
});

test('deploy-node stops the hung CLI when the bash -lc verify times out', async (t) => {
  const fixture = cliFixture(t, { tmuxServer: false });
  fixture.write('home/cli-hangs', '');
  const pidFile = path.join(fixture.home, 'cli-hang.pid');
  let pid = 0;
  const alive = () => {
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitForExit = async (ms) => {
    for (let waited = 0; alive() && waited < ms; waited += 50)
      await new Promise((resolve) => setTimeout(resolve, 50));
  };
  // The test owns the fake CLI it starts: should the deploy's cleanup regress,
  // stop it here (TERM, then KILL) rather than leave it running past the runner.
  t.after(async () => {
    if (!alive()) return;
    process.kill(pid, 'SIGTERM');
    await waitForExit(500);
    if (alive()) process.kill(pid, 'SIGKILL');
  });
  try {
    assert.throws(
      () => fixture.deploy({ env: { CLI_VERIFY_TIMEOUT_SECONDS: '1' } }),
      (error) => {
        assert.match(String(error.stderr), /the worker-shell verify did not finish within 1 s/);
        return true;
      },
    );
  } finally {
    // Read before any after hook removes the fixture.
    if (fs.existsSync(pidFile)) pid = Number(fs.readFileSync(pidFile, 'utf8'));
  }
  assert.ok(pid > 0, 'the fake CLI started and recorded its pid');
  await waitForExit(2000);
  assert.equal(alive(), false, `the probe's CLI (pid ${pid}) outlived the deploy`);
});

// A global Yarn 1 first on the node's PATH (asdf or `npm -g yarn`, setup-node on
// CI) has no `workspaces focus`. The install must reach the repo's pinned Yarn
// through corepack, or stop with the fix.
const YARN_CLASSIC =
  '#!/bin/sh\n[ "$1" != --version ] || { echo 1.22.22; exit 0; }\n' +
  '[ "$1" = workspaces ] || exit 0\n' +
  'echo "yarn workspaces v1.22.22"; echo \'error Invalid subcommand. Try "info, run"\'; exit 1\n';

test('deploy-node installs with the pinned Yarn through corepack when a Yarn 1 comes first', (t) => {
  const fixture = cliFixture(t);
  fixture.write('node-bin/yarn', YARN_CLASSIC, true);

  fixture.deploy();

  assert.match(fixture.snapshotInstalls().join('\n'), / via=corepack$/);
  assert.ok(fs.existsSync(path.join(fixture.snapshot, 'DEPLOYED-REVISION.json')));
});

test('deploy-node fails with the fix when the node has only a Yarn 1 and no corepack', (t) => {
  const fixture = cliFixture(t);
  fixture.write('node-bin/yarn', YARN_CLASSIC, true);
  fs.rmSync(path.join(fixture.root, 'node-bin/corepack'));
  assert.throws(fixture.deploy, (error) => {
    const stderr = String(error.stderr);
    assert.match(stderr, /needs the repo's pinned Yarn, but 'yarn --version' .* gives '1\.22\.22'/);
    assert.match(
      stderr,
      /fix: run 'corepack enable' with the node the service uses \(.*node-bin\/node\)/,
    );
    assert.doesNotMatch(`${error.stdout}${stderr}`, /Invalid subcommand/);
    return true;
  });
  assert.equal(fs.existsSync(fixture.snapshot), false);
  assert.deepEqual(fixture.snapshotInstalls(), []);
});

for (const [name, explicit, expected, instance, authDefault, captureMode = 'retained'] of [
  ['retained prod', undefined, 'retained-owner', 'prod'],
  [
    'never source checkout auth',
    undefined,
    undefined,
    'dev',
    '$(touch "$RENDER_ROOT/legacy-auth-sourced")',
    'bundled',
  ],
  ['retained dev', undefined, 'retained-owner', 'dev'],
  ['explicit replacement', 'new-owner', 'new-owner', 'dev'],
  ['explicit disable', '', undefined, 'dev'],
  ['retained prod over auth default', undefined, 'retained-owner', 'prod', 'stale-owner'],
  ['retained dev over auth default', undefined, 'retained-owner', 'dev', 'stale-owner'],
  ['explicit replacement over auth default', 'new-owner', 'new-owner', 'dev', 'stale-owner'],
  ['explicit disable over auth default', '', undefined, 'dev', 'stale-owner'],
  ['ignore auth default on first install', undefined, undefined, 'dev', 'default-owner', 'bundled'],
  [
    'ignore auth default without prior owner',
    undefined,
    undefined,
    'dev',
    'default-owner',
    'missing-key',
  ],
]) {
  test(`deploy-node preserves existing native enrollment: ${name}`, (t) => {
    const root = sharedRenderCheckout(authDefault);
    const output = fs.mkdtempSync(path.join(os.tmpdir(), 'node-deploy-native-owner-'));
    t.after(() => fs.rmSync(output, { recursive: true, force: true }));
    const env = {
      ...process.env,
      PATH: `${root}/bin:${process.env.PATH}`,
      RENDER_ROOT: output,
      RENDER_OS: 'Darwin',
      RENDER_CAPTURE_MODE: captureMode,
      RENDER_NATIVE_OWNER: captureMode === 'retained' ? 'retained-owner' : '',
      FARMSLOT_NODE_PATH: '/opt/node/bin/node',
      FARMSLOT_NODE_INSTANCE: instance,
      CAPTURE_HELPER_PATH: '',
    };
    if (explicit === undefined) delete env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = explicit;
    execFileSync(
      'bash',
      [
        path.join(root, 'scripts/deploy-node.sh'),
        'fixture-machine',
        '127.0.0.1',
        '--node-token-file',
        path.join(root, 'node-token'),
      ],
      { cwd: root, env, stdio: 'pipe' },
    );
    const document = readRenderedPlist(path.join(output, 'service.plist'));
    assert.equal(document.EnvironmentVariables.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID, expected);
    assert.equal(fs.existsSync(path.join(output, 'legacy-auth-sourced')), false);
    assert.equal(document.ProgramArguments[1] === '-lc', Boolean(expected));
    const probes = path.join(output, 'native-owner-probes');
    if (explicit === undefined && captureMode !== 'bundled') {
      const query = fs.readFileSync(probes, 'utf8');
      assert.ok(query.includes(`com.farmslot.node${instance === 'dev' ? '.dev' : ''}.plist`));
    } else assert.equal(fs.existsSync(probes), false);
  });
}

for (const [
  name,
  explicit,
  expected,
  instance,
  captureMode = 'retained',
  existingRaw,
  existingUnit,
] of [
  ['retained prod', undefined, 'retained-owner', 'prod'],
  ['retained dev', undefined, 'retained-owner', 'dev'],
  ['retained escaped value', undefined, 'owner%1"a\\b', 'dev', 'retained', 'owner%%1\\"a\\\\b'],
  [
    'retained unquoted assignment before neighbor',
    undefined,
    'retained-owner',
    'dev',
    'retained',
    undefined,
    '[Service]\nEnvironment=FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID=retained-owner OTHER=1',
  ],
  [
    'retained assignment after neighbor and last-wins override',
    undefined,
    'latest-owner',
    'dev',
    'retained',
    undefined,
    '[Service]\nEnvironment=OTHER=1 FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID=old-owner\nEnvironment="FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID=latest-owner" "EXTRA=2"',
  ],
  ['explicit replacement', 'new-owner', 'new-owner', 'dev'],
  ['explicit disable', '', undefined, 'dev'],
  ['first install without unit', undefined, undefined, 'dev', 'bundled'],
  ['existing unit without prior owner', undefined, undefined, 'dev', 'missing-key'],
  ['abort on unreadable unit', undefined, undefined, 'dev', 'unreadable'],
]) {
  test(`deploy-node preserves existing Linux systemd native enrollment: ${name}`, (t) => {
    const root = sharedRenderCheckout();
    const output = fs.mkdtempSync(path.join(os.tmpdir(), 'node-deploy-linux-native-owner-'));
    t.after(() => fs.rmSync(output, { recursive: true, force: true }));
    const env = {
      ...process.env,
      PATH: `${root}/bin:${process.env.PATH}`,
      RENDER_ROOT: output,
      RENDER_OS: 'Linux',
      RENDER_CAPTURE_MODE: captureMode,
      RENDER_NATIVE_OWNER: captureMode === 'retained' ? (existingRaw ?? 'retained-owner') : '',
      RENDER_NATIVE_OWNER_UNIT: existingUnit ?? '',
      FARMSLOT_NODE_PATH: '/usr/bin/node',
      FARMSLOT_NODE_INSTANCE: instance,
      CAPTURE_HELPER_PATH: '',
    };
    if (explicit === undefined) delete env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = explicit;
    const runDeploy = () =>
      execFileSync(
        'bash',
        [
          path.join(root, 'scripts/deploy-node.sh'),
          'fixture-machine',
          '127.0.0.1',
          '--node-token-file',
          path.join(root, 'node-token'),
        ],
        { cwd: root, env, stdio: 'pipe' },
      );
    if (captureMode === 'unreadable') {
      assert.throws(runDeploy);
      assert.equal(fs.existsSync(path.join(output, 'service.unit')), false);
      return;
    }
    runDeploy();
    const unit = fs.readFileSync(path.join(output, 'service.unit'), 'utf8');
    const escapedExpected =
      expected === undefined
        ? null
        : expected.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
    if (escapedExpected !== null) {
      assert.ok(
        unit.includes(`Environment="FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID=${escapedExpected}"`),
        `expected unit to retain native owner, got:\n${unit}`,
      );
      assert.ok(unit.includes('"/bin/bash" "-lc"'));
    } else {
      assert.equal(unit.includes('FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID='), false);
      assert.equal(unit.includes('"-lc"'), false);
    }
    const probes = path.join(output, 'native-owner-probes');
    if (explicit === undefined) {
      const query = fs.readFileSync(probes, 'utf8');
      assert.ok(query.includes(`farmslot-node${instance === 'dev' ? '-dev' : ''}.service`));
    } else assert.equal(fs.existsSync(probes), false);
  });
}

for (const tmuxServer of [true, false]) {
  test(`deploy-node honors the pool worker profile home (${tmuxServer ? 'tmux' : 'login shell'})`, (t) => {
    const fixture = cliFixture(t, { tmuxServer });
    fixture.write('bin/sleep', '#!/bin/sh\nexec /bin/sleep "$@"\n', true);
    const serviceHome = path.join(fixture.home, "service profiles' literal-$value");
    fixture.write(
      'pool/z-configured-worker.json',
      JSON.stringify({
        machine: 'fixture-machine',
        env: { FARMSLOT_HOME: serviceHome },
      }),
    );
    fixture.write(
      'pool/example.json',
      JSON.stringify({
        machine: 'fixture-machine',
        env: { FARMSLOT_HOME: 'ignored-example' },
      }),
    );
    link(fixture, '.local/bin/farmslot', seedSnapshot(fixture, fixture.sha));
    link(fixture, '.local/bin/farmslot-agent', fixture.agentEntry);
    const script = fs.readFileSync(
      path.join(fixture.root, 'scripts/lib/node-cli-refresh.sh'),
      'utf8',
    );
    const start = script.indexOf('  # Verify the way a tmux slot worker runs:');
    const endMarker = script.indexOf('\nVERIFY\n', start);
    const end = script.indexOf('\n  fi\n', endMarker) + '\n  fi\n'.length;
    assert(start >= 0 && endMarker > start && end > endMarker);
    const env = {
      HOME: fixture.home,
      PATH: `${fixture.root}/bin:${fixture.root}/node-bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      REPO_ROOT: fixture.root,
      SCRIPT_DIR: path.join(fixture.root, 'scripts'),
      MACHINE: 'fixture-machine',
      CLI_ENTRY: fixture.entry,
      // The deploy derives this beside CLI_ENTRY and hands it to the probe; a
      // slice of the script that starts after that assignment has to supply it.
      CLI_AGENT_ENTRY: fixture.agentEntry,
      NODE_PATH: path.join(fixture.root, 'node-bin/node'),
      NODE_GATEWAY_URL: 'ws://127.0.0.1:7777',
      INSTANCE: 'prod',
      FARM_LAYOUT: 'legacy',
      TARGET_HOME: path.join(fixture.home, '.farmslot'),
      FARMSLOT_POOL_DIR: path.join(fixture.root, 'pool'),
      CLI_VERIFY_TIMEOUT_SECONDS: '5',
      FARMSLOT_NODE_TOKEN: 'fixture-node-credential',
      FARMSLOT_GATEWAY_TOKEN: 'fixture-control-credential',
    };
    execFileSync(
      'bash',
      ['-c', 'set -euo pipefail\nrun() { eval "$@"; }\n' + script.slice(start, end)],
      {
        env,
        cwd: fixture.root,
        stdio: 'pipe',
        timeout: 10_000,
      },
    );
    const calls = fixture.calls();
    assert.deepEqual(
      calls.map(({ argv }) => argv),
      [['--version'], ['rpc', 'gateway.status']],
    );
    for (const call of calls) {
      assert.equal(
        call.farmslotHome,
        serviceHome,
        'verification must use the configured worker profile store',
      );
      assert.deepEqual(
        call.credentials,
        [],
        'node and inherited gateway credentials must remain absent',
      );
    }
  });
}

for (const phase of ['list-sessions', 'new-session', 'kill-session', 'success']) {
  test(
    phase === 'success'
      ? 'worker verify clears earlier dev health failure after successful verification'
      : `worker verify bounds an unresponsive tmux ${phase} client and reports dev health`,
    async (t) => {
      const fixture = cliFixture(t);
      fixture.write('home/tmux-unresponsive', phase);
      const entry = seedSnapshot(fixture, fixture.sha);
      link(fixture, '.local/bin/farmslot', entry);
      link(fixture, '.local/bin/farmslot-agent', fixture.agentEntry);
      const script = fs.readFileSync(path.join(repo, 'scripts/lib/node-cli-refresh.sh'), 'utf8');
      const verify = /<< 'VERIFY'\n([\s\S]*?)\nVERIFY\n/.exec(script)[1];
      const healthFile = path.join(fixture.home, '.farmslot-dev/node-worker-cli-health.json');
      fixture.write(
        'home/.farmslot-dev/node-worker-cli-health.json',
        JSON.stringify({
          ok: false,
          checkedAt: new Date().toISOString(),
          reason: 'earlier failure',
        }),
      );
      const env = {
        ...process.env,
        HOME: fixture.home,
        ASDF_DATA_DIR: '',
        PATH: `${fixture.root}/bin:${fixture.root}/node-bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      };
      for (const key of ['FARMSLOT_HOME', 'BASH_ENV', 'ZDOTDIR', 'TMUX', 'TMUX_PANE'])
        delete env[key];
      const child = spawn(
        'bash',
        [
          '-s',
          entry,
          'ws://127.0.0.1:7801',
          fs.readFileSync(path.join(repo, 'scripts/lib/worker-env-prefix.sh'), 'utf8').trimEnd(),
          fs.readFileSync(path.join(repo, 'scripts/lib/tmux-bin.sh'), 'utf8'),
          phase === 'success' ? '10' : '1',
          'dev',
          '',
          path.join(fixture.root, 'node-bin/node'),
          'fixture-machine',
          healthFile,
          fixture.agentEntry,
          '',
          '',
          fs.readFileSync(path.join(repo, 'scripts/lib/gateway-alias.cjs'), 'utf8'),
        ],
        {
          detached: true,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      const stop = () => {
        if (!child.pid) return;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        } // Only this owned fixture group.
      };
      t.after(stop);
      // A failure ceiling, not a wait: removing the production bound cannot hang the test.
      const ceiling = setTimeout(stop, 15_000);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      try {
        const finished = new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', (code) => resolve(code));
        });
        child.stdin.end(verify);
        assert.equal(await finished, phase === 'success' ? 0 : 1, stderr);
      } finally {
        clearTimeout(ceiling);
      }
      if (phase !== 'success') assert.match(stderr, /tmux server unresponsive on fixture-machine/);
      assert.doesNotMatch(stdout, /no tmux server running/);
      const health = JSON.parse(fs.readFileSync(healthFile, 'utf8'));
      assert.equal(health.ok, phase === 'success');
      assert.equal(
        health.reason,
        phase === 'success' ? undefined : 'tmux server unresponsive on fixture-machine',
      );
      assert(Number.isFinite(Date.parse(health.checkedAt)));
      if (phase !== 'success') {
        const client = Number(
          fs.readFileSync(path.join(fixture.home, 'tmux-unresponsive.pid'), 'utf8'),
        );
        assert.throws(
          () => process.kill(client, 0),
          { code: 'ESRCH' },
          'timed-out client was reaped',
        );
      }
    },
  );
}

// build-dist-atomic exchanges a package's dist/ with its new build in one rename, so a process
// importing it from a live checkout never finds dist/ missing mid-build.
const atomicFixture = (t) => {
  const { buildDistAtomic } = atomicModule;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-dist-atomic-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (relative, content) => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), content);
  };
  const plain = 'rm -rf dist && tsc --project tsconfig.json';
  write(
    'packages/a/package.json',
    JSON.stringify({ name: '@fixture/a', main: 'dist/index.js', scripts: { build: plain } }),
  );
  write(
    'packages/b/package.json',
    JSON.stringify({
      name: '@fixture/b',
      main: 'dist/index.js',
      dependencies: { '@fixture/a': 'workspace:*' },
      scripts: { build: `yarn workspace @fixture/a build && ${plain}` },
    }),
  );
  write('packages/a/dist/BUILT', 'legacy');
  write('bin/tsc-stub.cjs', FAKE_TSC);
  write('bin/tsc', '#!/bin/sh\nexec node "$(dirname "$0")/tsc-stub.cjs" "$@"\n');
  fs.chmodSync(path.join(root, 'bin/tsc'), 0o755);
  const saved = { PATH: process.env.PATH, FAKE_TSC_HOME: process.env.FAKE_TSC_HOME };
  process.env.PATH = `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`;
  process.env.FAKE_TSC_HOME = root;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const dir = path.join(root, 'packages/a');
  const build = (...names) => buildDistAtomic(root, names, () => {});
  const rebuild = (...names) => buildDistAtomic(root, names, () => {}, { force: true });
  const builds = () => fs.readFileSync(path.join(root, 'tsc.log'), 'utf8').trim().split('\n');
  const built = () => fs.readFileSync(path.join(dir, 'dist/BUILT'), 'utf8');
  const leftovers = () => fs.readdirSync(dir).filter((entry) => entry.startsWith('.dist-'));
  return { root, dir, write, build, rebuild, builds, built, leftovers };
};
const atomicModule = await import(path.join(repo, 'scripts/build-dist-atomic.mjs'));

test('build-dist-atomic builds dependencies first and replaces dist/ in place', async (t) => {
  const f = atomicFixture(t);
  await f.build('@fixture/b', '@fixture/a');
  assert.deepEqual(f.builds(), ['a', 'b']);
  // Like `yarn workspace @fixture/b build`, building b alone also builds the a it chains.
  await f.rebuild('@fixture/b');
  assert.deepEqual(f.builds(), ['a', 'b', 'a', 'b']);
  // dist/ stays a real directory (packing and the gateway refuse a linked one) with the new build.
  const before = f.built();
  await f.rebuild('@fixture/a');
  assert.ok(fs.lstatSync(path.join(f.dir, 'dist')).isDirectory());
  assert.notEqual(f.built(), before);
  assert.deepEqual(f.leftovers(), []);
});

test('build-dist-atomic leaves dist/ as it was when a build fails', async (t) => {
  const f = atomicFixture(t);
  await f.build('@fixture/a');
  const before = f.built();
  fs.writeFileSync(path.join(f.root, 'tsc-fails'), '');
  await assert.rejects(f.rebuild('@fixture/a'), /build failed; its dist\/ is unchanged/);
  assert.equal(f.built(), before);
  // The failed build's partial output is gone.
  assert.deepEqual(f.leftovers(), []);
});

test('build-dist-atomic exchanges the new build with dist/ in one step', (t) => {
  const f = atomicFixture(t);
  fs.mkdirSync(path.join(f.dir, '.dist-build-next'));
  fs.writeFileSync(path.join(f.dir, '.dist-build-next/BUILT'), 'next');
  assert.equal(atomicModule.switchDist(f.dir, '.dist-build-next'), 'exchanged');
  assert.equal(f.built(), 'next');
  assert.deepEqual(f.leftovers(), []);
});

test('build-dist-atomic moves the build into place where dist/ cannot be exchanged', (t) => {
  const f = atomicFixture(t);
  fs.mkdirSync(path.join(f.dir, '.dist-build-next'));
  fs.writeFileSync(path.join(f.dir, '.dist-build-next/BUILT'), 'next');
  assert.match(
    atomicModule.switchDist(f.dir, '.dist-build-next', () => 'unsupported'),
    /no exchange: unsupported/,
  );
  assert.equal(f.built(), 'next');
  assert.deepEqual(f.leftovers(), []);
});

test('build-dist-atomic puts dist/ back when the new build cannot be moved into place', async (t) => {
  const f = atomicFixture(t);
  await f.build('@fixture/a');
  const before = f.built();
  // No such build: moving it in fails after dist/ was moved aside.
  assert.throws(() => atomicModule.switchDist(f.dir, '.dist-build-gone', () => 'unsupported'));
  assert.equal(f.built(), before);
  assert.deepEqual(f.leftovers(), []);
});

test('build-dist-atomic spares a build another run is still compiling', async (t) => {
  const f = atomicFixture(t);
  // Another run's compile in progress, and one a crash left behind two hours ago.
  fs.mkdirSync(path.join(f.dir, '.dist-build-running'));
  fs.mkdirSync(path.join(f.dir, '.dist-build-crashed'));
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(path.join(f.dir, '.dist-build-crashed'), twoHoursAgo, twoHoursAgo);
  await f.build('@fixture/a');
  assert.deepEqual(f.leftovers(), ['.dist-build-running']);
});

test('build-dist-atomic skips a package whose dist/ was built from its current inputs', async (t) => {
  const f = atomicFixture(t);
  f.write('packages/a/src/index.ts', 'export const a = 1;\n');
  assert.deepEqual(await f.build('@fixture/b'), {
    built: ['@fixture/a', '@fixture/b'],
    skipped: [],
  });
  // The hash is in dist/ itself, put there with the build.
  const { inputHash, workspacePackages } = atomicModule;
  const hash = inputHash(f.root, '@fixture/a', workspacePackages(f.root));
  assert.equal(fs.readFileSync(path.join(f.dir, 'dist/.build-hash'), 'utf8').trim(), hash);
  const before = f.built();
  assert.deepEqual(await f.build('@fixture/b'), {
    built: [],
    skipped: ['@fixture/a', '@fixture/b'],
  });
  assert.deepEqual(f.builds(), ['a', 'b'], 'a cache hit starts no compiler');
  assert.equal(f.built(), before);
  // The compiler is an input: another TypeScript version rebuilds both.
  f.write('node_modules/typescript/package.json', JSON.stringify({ version: '0.0.0-next' }));
  assert.deepEqual(await f.build('@fixture/b'), {
    built: ['@fixture/a', '@fixture/b'],
    skipped: [],
  });
});

test('build-dist-atomic rebuilds and exchanges dist/ when a source or an upstream input changes', async (t) => {
  const f = atomicFixture(t);
  f.write('packages/a/src/index.ts', 'export const a = 1;\n');
  f.write('packages/b/src/index.ts', 'export const b = 1;\n');
  await f.build('@fixture/b');
  const distB = path.join(f.root, 'packages/b/dist');
  const before = { a: f.built(), b: fs.readFileSync(path.join(distB, 'BUILT'), 'utf8') };
  // b's own inputs are unchanged, but it builds against a, whose source changed.
  f.write('packages/a/src/index.ts', 'export const a = 2;\n');
  assert.deepEqual(await f.build('@fixture/b'), {
    built: ['@fixture/a', '@fixture/b'],
    skipped: [],
  });
  assert.notEqual(f.built(), before.a);
  assert.notEqual(fs.readFileSync(path.join(distB, 'BUILT'), 'utf8'), before.b);
  assert.deepEqual(f.leftovers(), [], 'the new build was exchanged into dist/');
  // A change to b alone leaves a cached.
  f.write('packages/b/src/index.ts', 'export const b = 2;\n');
  assert.deepEqual(await f.build('@fixture/b'), { built: ['@fixture/b'], skipped: ['@fixture/a'] });
  assert.deepEqual(atomicModule.staleDists(f.root, ['@fixture/a', '@fixture/b']), []);
  f.write('packages/b/tsconfig.json', '{}');
  assert.deepEqual(atomicModule.staleDists(f.root, ['@fixture/a', '@fixture/b']), ['@fixture/b']);
});

test('build-dist-atomic stamps dist/.build-meta.json with the checkout commit, and none outside git', async (t) => {
  const f = atomicFixture(t);
  const metaFile = path.join(f.dir, 'dist', '.build-meta.json');
  const meta = () => JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  f.write('packages/a/src/index.ts', 'export const a = 1;\n');
  await f.build('@fixture/a');
  assert.equal(fs.existsSync(metaFile), false, 'an npm-style build outside git records none');
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-C',
        f.root,
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'user.name=fixture',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim();
  // As in the checkout, built dist/ and build leftovers stay out of git.
  f.write('.gitignore', 'dist/\n.dist-*\ntsc.log\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'one');
  await f.rebuild('@fixture/a');
  assert.equal(meta().gitSha, git('rev-parse', 'HEAD'));
  assert.ok(Number.isFinite(Date.parse(meta().builtAt)));
  assert.equal(meta().dirty, false);
  // A commit that leaves a's inputs alone restamps its current dist/ without compiling it again.
  f.write('README.md', 'unrelated\n');
  git('add', '-A');
  git('commit', '-qm', 'two');
  const compiled = f.builds().length;
  assert.deepEqual(await f.build('@fixture/a'), { built: [], skipped: ['@fixture/a'] });
  assert.equal(f.builds().length, compiled);
  assert.equal(meta().gitSha, git('rev-parse', 'HEAD'));
  // An uncommitted change to a tracked file marks the next build dirty.
  f.write('packages/a/src/index.ts', 'export const a = 2;\n');
  await f.build('@fixture/a');
  assert.equal(meta().dirty, true);
  // The meta switches in with dist/: a dependency published before a later package fails keeps it.
  git('add', '-A');
  git('commit', '-qm', 'three');
  f.write('tsc-fails-b', '');
  await assert.rejects(f.rebuild('@fixture/b'), /@fixture\/b build failed/);
  assert.deepEqual(meta(), { ...meta(), gitSha: git('rev-parse', 'HEAD'), dirty: false });
  // A skipped run restamps under the publish lock with HEAD as it is then, and only a dist/ that
  // still holds the checkout's inputs: an older stamp is left to a run that can vouch for it.
  const { restampDist, writeBuildMeta } = await import(path.join(repo, 'scripts/build-meta.mjs'));
  const current = fs.readFileSync(path.join(f.dir, 'dist/.build-hash'), 'utf8').trim();
  writeBuildMeta(path.join(f.dir, 'dist'), { ...meta(), gitSha: 'f'.repeat(40) });
  restampDist(f.root, f.dir, 'hash-of-other-inputs', () => true);
  assert.equal(meta().gitSha, 'f'.repeat(40), 'a dist/ another build replaced keeps its stamp');
  restampDist(f.root, f.dir, current, () => false);
  assert.equal(meta().gitSha, 'f'.repeat(40), 'inputs that moved since the run hashed them');
  restampDist(f.root, f.dir, current, () => true);
  assert.equal(meta().gitSha, git('rev-parse', 'HEAD'));
  // HEAD is read before the input check, so a commit landing just after the check is not stamped
  // on a dist/ hashed before it.
  writeBuildMeta(path.join(f.dir, 'dist'), { ...meta(), gitSha: 'f'.repeat(40) });
  const checked = git('rev-parse', 'HEAD');
  const { inputHash, workspacePackages } = atomicModule;
  restampDist(f.root, f.dir, current, () => {
    const unchanged = inputHash(f.root, '@fixture/a', workspacePackages(f.root)) === current;
    f.write('README.md', 'moved on\n');
    git('commit', '-qam', 'four');
    return unchanged;
  });
  assert.equal(meta().gitSha, checked);
  // A build whose inputs move between the HEAD read and the check is published without a meta.
  const { stampDist } = await import(path.join(repo, 'scripts/build-meta.mjs'));
  const staged = path.join(f.dir, '.dist-build-staged');
  fs.mkdirSync(staged);
  stampDist(f.root, staged, current, () => false);
  assert.equal(fs.existsSync(path.join(staged, '.build-meta.json')), false);
  stampDist(f.root, staged, current, () => true);
  assert.equal(fs.existsSync(path.join(staged, '.build-meta.json')), true);
  fs.rmSync(staged, { recursive: true });
  // Through a run: it skips a, waits on the lock while a's source changes, then leaves the stamp.
  writeBuildMeta(path.join(f.dir, 'dist'), { ...meta(), gitSha: 'f'.repeat(40) });
  fs.mkdirSync(path.join(f.dir, atomicModule.PUBLISH_LOCK));
  let skippedA = false;
  const run = atomicModule.buildDistAtomic(f.root, ['@fixture/a'], (line) => {
    if (line.includes('not rebuilt')) skippedA = true;
  });
  for (let waited = 0; !skippedA && waited < 2_000; waited += 10)
    await new Promise((resolve) => setTimeout(resolve, 10));
  f.write('packages/a/src/index.ts', 'export const a = 3;\n');
  fs.rmdirSync(path.join(f.dir, atomicModule.PUBLISH_LOCK));
  assert.deepEqual(await run, { built: [], skipped: ['@fixture/a'] });
  assert.equal(meta().gitSha, 'f'.repeat(40));
});

test('build-dist-atomic refuses a build whose inputs changed while it compiled', async (t) => {
  const f = atomicFixture(t);
  f.write('packages/a/src/index.ts', 'export const a = 1;\n');
  fs.writeFileSync(path.join(f.root, 'tsc-mutates'), '');
  await assert.rejects(
    f.build('@fixture/a'),
    /inputs changed while it built; its dist\/ is unchanged/,
  );
  assert.equal(f.built(), 'legacy', 'the build from the older inputs was not published');
  assert.equal(fs.existsSync(path.join(f.dir, 'dist/.build-hash')), false);
  assert.deepEqual(f.leftovers(), []);
  fs.rmSync(path.join(f.root, 'tsc-mutates'));
  assert.deepEqual(await f.build('@fixture/a'), { built: ['@fixture/a'], skipped: [] });
});

test('build-dist-atomic publishes one build at a time and refuses an older build resumed after a newer one', async (t) => {
  const f = atomicFixture(t);
  const { inputHash, publishBuild, workspacePackages, PUBLISH_LOCK } = atomicModule;
  f.write('packages/a/src/index.ts', 'export const a = 1;\n');
  await f.build('@fixture/a');
  // Build A compiled the old inputs and is about to publish them…
  const oldHash = inputHash(f.root, '@fixture/a', workspacePackages(f.root));
  f.write('packages/a/.dist-build-older/BUILT', 'older');
  // …when the source changes and build B publishes the new inputs first.
  f.write('packages/a/src/index.ts', 'export const a = 2;\n');
  await f.build('@fixture/a');
  const newer = f.built();
  await assert.rejects(
    publishBuild(f.root, '@fixture/a', f.dir, '.dist-build-older', oldHash, () => {}),
    /inputs changed while it built; its dist\/ is unchanged/,
  );
  assert.equal(f.built(), newer, "B's dist/ stays");
  assert.deepEqual(f.leftovers(), []);
  // A builder holding the lock is waited for, not raced.
  const newHash = inputHash(f.root, '@fixture/a', workspacePackages(f.root));
  f.write('packages/a/.dist-build-next/BUILT', 'next');
  fs.mkdirSync(path.join(f.dir, PUBLISH_LOCK));
  let published = false;
  const waiting = publishBuild(
    f.root,
    '@fixture/a',
    f.dir,
    '.dist-build-next',
    newHash,
    () => {},
  ).then(() => (published = true));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(published, false, 'publication waits for the lock');
  assert.equal(f.built(), newer);
  fs.rmdirSync(path.join(f.dir, PUBLISH_LOCK));
  await waiting;
  assert.equal(f.built(), 'next');
  assert.deepEqual(f.leftovers(), []);
});

test('build-dist-atomic immediately reclaims a dead-owner publish lock and never evicts a live paused owner', async (t) => {
  const f = atomicFixture(t);
  const { inputHash, publishBuild, workspacePackages, PUBLISH_LOCK, PUBLISH_LOCK_OWNER } =
    atomicModule;
  f.write('packages/a/src/index.ts', 'export const a = 1;\n');
  await f.build('@fixture/a');
  const hash = inputHash(f.root, '@fixture/a', workspacePackages(f.root));

  // 1. Dead-PID lock (from a killed builder) is reclaimed immediately without waiting 120s.
  const lockDir = path.join(f.dir, PUBLISH_LOCK);
  fs.mkdirSync(lockDir);
  fs.writeFileSync(
    path.join(lockDir, PUBLISH_LOCK_OWNER),
    JSON.stringify({ pid: 999_999_999, token: 'dead-owner' }) + '\n',
  );
  f.write('packages/a/.dist-build-recovered/BUILT', 'recovered');
  await publishBuild(f.root, '@fixture/a', f.dir, '.dist-build-recovered', hash, () => {});
  assert.equal(f.built(), 'recovered');
  assert.deepEqual(f.leftovers(), []);

  // 2. Live-PID lock older than 2 hours is NEVER pruned by buildOne/pruneStale or evicted;
  // contenders compile (triggering pruneStale) and wait until the live holder releases.
  fs.writeFileSync(
    lockDir,
    JSON.stringify({ pid: process.pid, token: 'live-paused-owner' }) + '\n',
  );
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(lockDir, twoHoursAgo, twoHoursAgo);
  f.write('packages/a/src/index.ts', 'export const a = 2;\n');
  let done = false;
  const pending = f.build('@fixture/a').then((res) => {
    done = true;
    return res;
  });
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(
    done,
    false,
    'live paused owner lock must not be pruned or evicted regardless of age',
  );
  assert.equal(fs.existsSync(lockDir), true);
  fs.rmSync(lockDir, { force: true });
  const res = await pending;
  assert.deepEqual(res, { built: ['@fixture/a'], skipped: [] });
  assert.deepEqual(f.leftovers(), []);
});

test('build-dist-atomic builds the dependencies a package compiles against, chained or not', async (t) => {
  const f = atomicFixture(t);
  // d depends on a without chaining its build, as handoff does with protocol.
  f.write(
    'packages/d/package.json',
    JSON.stringify({
      name: '@fixture/d',
      dependencies: { '@fixture/a': 'workspace:*' },
      scripts: { build: 'rm -rf dist && tsc --project tsconfig.json' },
    }),
  );
  fs.rmSync(path.join(f.dir, 'dist'), { recursive: true });
  assert.deepEqual(await f.build('@fixture/d'), {
    built: ['@fixture/a', '@fixture/d'],
    skipped: [],
  });
  assert.deepEqual(f.builds(), ['a', 'd']);
  // A current d is not trusted while the a it compiles against has no dist/.
  fs.rmSync(path.join(f.dir, 'dist'), { recursive: true });
  assert.deepEqual(atomicModule.staleDists(f.root, ['@fixture/d']), ['@fixture/d']);
  assert.deepEqual(await f.build('@fixture/d'), { built: ['@fixture/a'], skipped: ['@fixture/d'] });
  assert.deepEqual(atomicModule.staleDists(f.root, ['@fixture/d']), []);
});

test('build-dist-atomic --force rebuilds a current dist/', (t) => {
  const f = atomicFixture(t);
  const cli = (...args) =>
    spawnSync(process.execPath, [path.join(repo, 'scripts/build-dist-atomic.mjs'), ...args], {
      encoding: 'utf8',
      env: process.env,
    });
  assert.equal(cli(f.root, '@fixture/a').status, 0);
  const cached = cli(f.root, '@fixture/a');
  assert.match(cached.stdout, /@fixture\/a: dist\/ is current, not rebuilt/);
  assert.deepEqual(f.builds(), ['a']);
  const forced = cli('--force', f.root, '@fixture/a');
  assert.equal(forced.status, 0, forced.stderr);
  assert.deepEqual(f.builds(), ['a', 'a']);
});

test('build-dist-atomic builds independent packages together, each after what it depends on', async (t) => {
  const f = atomicFixture(t);
  const plain = 'rm -rf dist && tsc --project tsconfig.json';
  f.write(
    'packages/c/package.json',
    JSON.stringify({ name: '@fixture/c', main: 'dist/index.js', scripts: { build: plain } }),
  );
  // Each compile marks its start and waits up to 15 s for its sibling's: a and c both finish only
  // when they run at the same time. b must start after a has finished.
  f.write(
    'bin/tsc-stub.cjs',
    `const fs = require('node:fs');
const path = require('node:path');
const home = process.env.FAKE_TSC_HOME;
const name = path.basename(process.cwd());
const log = (line) => fs.appendFileSync(path.join(home, 'order.log'), line + '\\n');
log('start ' + name);
const sibling = { a: 'c', c: 'a' }[name];
const until = Date.now() + 15_000;
while (sibling && !fs.readFileSync(path.join(home, 'order.log'), 'utf8').includes('start ' + sibling)) {
  if (Date.now() > until) process.exit(3);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
const out = process.argv[process.argv.indexOf('--outDir') + 1];
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'BUILT'), name);
log('end ' + name);
`,
  );
  const { buildLevels, buildOrder, workspacePackages } = atomicModule;
  const byName = workspacePackages(f.root);
  assert.deepEqual(buildLevels(buildOrder(['@fixture/b', '@fixture/c'], byName), byName), [
    ['@fixture/a', '@fixture/c'],
    ['@fixture/b'],
  ]);
  await f.build('@fixture/b', '@fixture/c');
  const order = fs.readFileSync(path.join(f.root, 'order.log'), 'utf8').trim().split('\n');
  assert.ok(order.indexOf('start b') > order.indexOf('end a'), order.join(', '));
  assert.ok(order.indexOf('start c') < order.indexOf('end a'), order.join(', '));
});

test('build-dist-atomic reads only plain tsc build scripts', () => {
  const { parseBuild } = atomicModule;
  assert.deepEqual(parseBuild('rm -rf dist && tsc --project tsconfig.build.json'), {
    chain: [],
    tsconfig: 'tsconfig.build.json',
    finish: false,
    assets: false,
  });
  assert.deepEqual(
    parseBuild('yarn workspace x build && yarn workspace y build && tsc --project tsconfig.json'),
    { chain: ['x', 'y'], tsconfig: 'tsconfig.json', finish: false, assets: false },
  );
  assert.deepEqual(
    parseBuild(
      'rm -rf dist && tsc --project tsconfig.build.json && node ../../scripts/finish-dist-build.mjs',
    ),
    { chain: [], tsconfig: 'tsconfig.build.json', finish: true, assets: false },
  );
  assert.deepEqual(
    parseBuild(
      'rm -rf dist && tsc --project tsconfig.build.json && node ../../scripts/finish-dist-build.mjs --assets',
    ),
    { chain: [], tsconfig: 'tsconfig.build.json', finish: true, assets: true },
  );
  assert.equal(parseBuild('tsc --project tsconfig.json && node copy-assets.mjs'), null);
  assert.equal(parseBuild('node codegen.mjs && tsc --project tsconfig.json'), null);
  assert.equal(parseBuild(undefined), null);
});

// Gateway and node live under services/ and read non-TypeScript files beside their modules
// (task-pins.cjs, the eval .py scripts), which tsc does not emit.
test('build-dist-atomic builds services/ packages and copies their runtime assets', async (t) => {
  const f = atomicFixture(t);
  f.write(
    'services/svc/package.json',
    JSON.stringify({
      name: '@fixture/svc',
      main: 'dist/index.js',
      dependencies: { '@fixture/a': 'workspace:*' },
      scripts: {
        build:
          'rm -rf dist && tsc --project tsconfig.build.json && node ../../scripts/finish-dist-build.mjs --assets',
      },
    }),
  );
  f.write('services/svc/src/index.ts', 'export {};\n');
  f.write('services/svc/src/runs/pins.cjs', 'module.exports = 1;\n');
  f.write('services/svc/src/runs/pins.d.cts', 'export {};\n');
  f.write('services/svc/src/evals/audit.py', 'print(1)\n');
  f.write('services/svc/src/evals/audit.test.ts', 'export {};\n');
  f.write('services/svc/src/tasks/__fixtures__/golden.txt', 'fixture\n');
  assert.deepEqual((await f.build('@fixture/svc')).built, ['@fixture/a', '@fixture/svc']);
  const dist = path.join(f.root, 'services/svc/dist');
  for (const asset of ['runs/pins.cjs', 'runs/pins.d.cts', 'evals/audit.py'])
    assert.ok(fs.existsSync(path.join(dist, asset)), asset);
  assert.ok(!fs.existsSync(path.join(dist, 'evals/audit.test.ts')));
  assert.ok(!fs.existsSync(path.join(dist, 'tasks/__fixtures__')));
  assert.ok(!fs.existsSync(path.join(dist, 'index.ts')));
});

// A package's own build script (tsc, then the finish step) records the receipt the atomic
// builder writes, so its readers (staleDists, the CLI's compiled-runtime checks) see it current.
// The finish step and the copier are build inputs: changing them invalidates the receipt.
test('a direct build records the receipt staleDists reads, and the finish tools are inputs', async (t) => {
  const f = atomicFixture(t);
  for (const tool of ['build-dist-atomic.mjs', 'finish-dist-build.mjs', 'build-meta.mjs'])
    f.write(`scripts/${tool}`, fs.readFileSync(path.join(repo, 'scripts', tool)));
  f.write(
    'services/svc/package.json',
    JSON.stringify({
      name: '@fixture/svc',
      main: 'dist/index.js',
      scripts: {
        build:
          'rm -rf dist && tsc --project tsconfig.build.json && node ../../scripts/finish-dist-build.mjs --assets',
      },
    }),
  );
  f.write('services/svc/src/index.ts', 'export {};\n');
  f.write('services/svc/src/runs/pins.cjs', 'module.exports = 1;\n');
  // What `rm -rf dist && tsc` leaves before the finish step runs.
  f.write('services/svc/dist/index.js', 'export {};\n');
  const svc = path.join(f.root, 'services/svc');
  // The fixture's own copy, so its finish tools are the ones hashed.
  const fixtureAtomic = await import(
    `${pathToFileURL(path.join(f.root, 'scripts/build-dist-atomic.mjs')).href}?receipt`
  );
  const stale = () => fixtureAtomic.staleDists(f.root, ['@fixture/svc']);
  assert.deepEqual(stale(), ['@fixture/svc']);
  execFileSync(process.execPath, [path.join(f.root, 'scripts/finish-dist-build.mjs'), '--assets'], {
    cwd: svc,
  });
  assert.ok(fs.existsSync(path.join(svc, 'dist/runs/pins.cjs')));
  assert.deepEqual(stale(), []);
  fs.appendFileSync(path.join(f.root, 'scripts/finish-dist-build.mjs'), '// copier changed\n');
  assert.deepEqual(stale(), ['@fixture/svc']);
});

// A direct build compiles against whatever its workspace dependencies' dist/ holds. One that
// records no receipt (or an old one) cannot vouch for that, so the service stays stale.
test('a direct build is current only while the packages it builds against are', async (t) => {
  const f = atomicFixture(t);
  for (const tool of ['build-dist-atomic.mjs', 'finish-dist-build.mjs', 'build-meta.mjs'])
    f.write(`scripts/${tool}`, fs.readFileSync(path.join(repo, 'scripts', tool)));
  f.write(
    'services/svc/package.json',
    JSON.stringify({
      name: '@fixture/svc',
      main: 'dist/index.js',
      dependencies: { '@fixture/a': 'workspace:*' },
      scripts: {
        build:
          'rm -rf dist && tsc --project tsconfig.build.json && node ../../scripts/finish-dist-build.mjs',
      },
    }),
  );
  f.write('services/svc/src/index.ts', 'export {};\n');
  f.write('services/svc/dist/index.js', 'export {};\n');
  f.write('packages/a/src/index.ts', 'export const a = 1;\n');
  const fixtureAtomic = await import(
    `${pathToFileURL(path.join(f.root, 'scripts/build-dist-atomic.mjs')).href}?deps`
  );
  const finish = () =>
    spawnSync(process.execPath, [path.join(f.root, 'scripts/finish-dist-build.mjs')], {
      cwd: path.join(f.root, 'services/svc'),
      encoding: 'utf8',
    });
  const svcReceipt = path.join(f.root, 'services/svc/dist/.build-hash');
  // @fixture/a's dist/ was built directly by a script that records nothing: no receipt.
  let finished = finish();
  assert.equal(finished.status, 0);
  assert.match(
    finished.stderr,
    /@fixture\/svc was compiled against @fixture\/a, whose dist\/ is not built from current sources; no build receipt recorded/,
  );
  assert.equal(fs.existsSync(svcReceipt), false);
  assert.deepEqual(fixtureAtomic.staleDists(f.root, ['@fixture/svc']), ['@fixture/svc']);
  // A current dependency: the direct build is recorded, and the finish is quiet.
  await fixtureAtomic.buildDistAtomic(f.root, ['@fixture/a'], () => {});
  finished = finish();
  assert.equal(finished.stderr, '');
  assert.deepEqual(fixtureAtomic.staleDists(f.root, ['@fixture/svc']), []);
  // The dependency's source moves on; a direct rebuild of svc compiles against a's old dist/.
  f.write('packages/a/src/index.ts', 'export const a = 2;\n');
  finish();
  assert.equal(fs.existsSync(svcReceipt), false, 'an old receipt is withdrawn');
  // The recommended recovery, with that stale svc output in place, recompiles both.
  const recovered = await fixtureAtomic.buildDistAtomic(f.root, ['@fixture/svc'], () => {});
  assert.deepEqual(recovered.built, ['@fixture/a', '@fixture/svc']);
  assert.deepEqual(fixtureAtomic.staleDists(f.root, ['@fixture/svc']), []);
});

const READER = `const fs = require('node:fs');
const [file, stop, ready] = process.argv.slice(2);
let reads = 0;
let misses = 0;
fs.writeFileSync(ready, '');
const tick = () => {
  if (fs.existsSync(stop)) {
    process.stdout.write(JSON.stringify({ reads, misses }));
    return;
  }
  try {
    fs.readFileSync(file);
    reads++;
  } catch {
    misses++;
  }
  setImmediate(tick);
};
tick();
`;

// Reads `file` in a child process, as fast as it can, while `rebuild` runs.
async function readWhile(t, root, file, rebuild) {
  const stop = path.join(root, 'reader-stop');
  const ready = path.join(root, 'reader-ready');
  fs.rmSync(stop, { force: true });
  fs.rmSync(ready, { force: true });
  fs.writeFileSync(path.join(root, 'reader.cjs'), READER);
  const reader = spawn(process.execPath, [path.join(root, 'reader.cjs'), file, stop, ready]);
  t.after(() => reader.kill());
  let out = '';
  reader.stdout.on('data', (chunk) => (out += chunk));
  // Wait for 'close' (not 'exit') so stdout finishes flushing before JSON.parse.
  const closed = new Promise((resolve) => reader.on('close', resolve));
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(ready)) {
    if (Date.now() > deadline) throw new Error('the reader did not start within 5 s');
    await new Promise((r) => setTimeout(r, 5));
  }
  try {
    await rebuild();
  } finally {
    fs.writeFileSync(stop, '');
  }
  await closed;
  return JSON.parse(out);
}

test('a reader never finds dist/ missing while it is rebuilt atomically', async (t) => {
  const f = atomicFixture(t);
  const file = path.join(f.dir, 'dist/BUILT');
  const atomic = await readWhile(t, f.root, file, async () => {
    for (let i = 0; i < 10; i++) await f.rebuild('@fixture/a');
  });
  assert.ok(atomic.reads > 0);
  assert.equal(atomic.misses, 0);
  // The reader does see the gap a remove-then-write rebuild leaves.
  const dist = path.join(f.dir, 'dist');
  const plain = await readWhile(t, f.root, file, () => {
    for (let i = 0; i < 10; i++) {
      fs.rmSync(dist, { recursive: true, force: true });
      execFileSync('sleep', ['0.01']);
      fs.mkdirSync(dist);
      fs.writeFileSync(path.join(dist, 'BUILT'), String(i));
    }
  });
  assert.ok(plain.misses > 0);
});

test('node pool sync copies gateway contents over stale node-local links', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pool-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'release');
  const gateway = path.join(root, 'gateway/pool');
  const target = path.join(root, 'node');
  const stale = path.join(root, 'node-checkout/pool');
  for (const dir of [path.join(source, 'pool'), gateway, path.join(target, 'pool'), stale]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const current = JSON.stringify({
    host: 'worker.local',
    env: { PROVIDER_ROOT: '/gateway-selected/provider' },
    slots: [{ id: 'worker-mmt-1' }, { id: 'worker-mmt-3' }, { id: 'worker-mmt-6' }],
  });
  const old = JSON.stringify({ host: 'worker.local', slots: [{ id: 'worker-mmt-1' }] });
  const file = 'worker.json';
  fs.writeFileSync(path.join(gateway, file), current);
  fs.writeFileSync(path.join(stale, file), old);
  fs.symlinkSync(path.join(gateway, file), path.join(source, 'pool', file));
  fs.symlinkSync(path.join(stale, file), path.join(target, 'pool', file));

  // Run the production pool phase with real rsync and private local paths.
  const deploy = fs.readFileSync(path.join(repo, 'scripts/deploy-node.sh'), 'utf8');
  const start = deploy.indexOf('echo "[deploy] syncing pool configs..."');
  const end = deploy.indexOf('\n}\n', start);
  assert.ok(start >= 0 && end > start);
  execFileSync(
    'bash',
    ['-c', `set -euo pipefail\nrun() { bash -c "$1"; }\n${deploy.slice(start, end)}`],
    {
      env: {
        ...process.env,
        FARMSLOT_POOL_DIR: path.join(source, 'pool'),
        TARGET_POOL_DIR: path.join(target, 'pool'),
        RSYNC_PREFIX: '',
      },
      stdio: 'pipe',
      timeout: 5000,
    },
  );
  const installed = path.join(target, 'pool', file);
  assert.equal(fs.lstatSync(installed).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(installed, 'utf8'), current);
  assert.equal(fs.readFileSync(path.join(stale, file), 'utf8'), old);
  assert.equal(fs.readFileSync(path.join(gateway, file), 'utf8'), current);
});

// The drain itself is exercised fast in scripts/deploy-node-drain.test.mjs; these cover the
// flags and the gateway the deploy binds the drain to, without a full fixture deploy.
test('deploy-node --drain binds to the deployed instance gateway, not FARMSLOT_URL', (t) => {
  const fixture = cliFixture(t);
  // No gateway address: the drain must still follow the URL the node is given to dial.
  const output = fixture.deploy({
    instance: 'dev',
    gatewayIp: null,
    args: ['--drain', '--drain-timeout=12', '--dry-run'],
    env: { FARMSLOT_URL: 'ws://127.0.0.1:7777' },
  });
  const [, url] =
    /drain node fixture-machine via (\S+) timeout=12s before the service restart/.exec(output) ??
    [];
  const [, port] = /gateway=ws:\/\/127\.0\.0\.1:(\d+)/.exec(output) ?? [];
  assert.ok(port, output);
  // Loopback in a remote node's URL is that machine's own, so this host reaches it by name.
  assert.equal(
    url,
    `ws://fixture-machine.local:${port}`,
    'the drain goes where the dev node registers',
  );
  assert.notEqual(port, '7777');
  assert.deepEqual(fixture.calls(), [], 'a dry run drains nothing');
});

// --drain and the deploy checks run this machine's CLI with FARMSLOT_HOME=SOURCE_HOME: a dev
// target needs the dev profile store, or the drain finds no login for the dev gateway.
test('a dev deploy uses the dev CLI home unless FARMSLOT_HOME names one', async (t) => {
  const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-source-home-'));
  t.after(() => fs.rmSync(userHome, { recursive: true, force: true }));
  const script = path.join(repo, 'scripts/lib/deploy-paths.mts');
  // The resolver as the deploy runs it, for a migrated layout-2 instance at the old dev path.
  const real = new Promise((done, fail) => {
    const env = { ...process.env, HOME: userHome };
    delete env.FARMSLOT_HOME;
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', script, '/remote/.farmslot-dev', '/remote', '501', ''],
      { cwd: repo, env, encoding: 'utf8', timeout: 10_000 },
      (error, stdout) => (error ? fail(error) : done(stdout)),
    );
    child.stdin.end(JSON.stringify({ layout: 2, name: 'dev' }));
  });
  const bundle = path.join(protocolTemp, 'deploy-paths.mjs');
  buildSync({
    entryPoints: [script],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'esm',
  });
  const { deploySourceHome } = await import(pathToFileURL(bundle).href);
  const source = path.join(userHome, '.farmslot');
  const resolve = (home, config = null, env = {}) =>
    deploySourceHome({ home, userHome: '/remote', config }, source, env, userHome);
  assert.equal(resolve('/remote/.farmslot'), source);
  assert.equal(resolve('/remote/.farmslot-dev'), path.join(userHome, '.farmslot-dev'));
  const chosen = path.join(userHome, 'chosen');
  assert.equal(resolve('/remote/.farmslot-dev', null, { FARMSLOT_HOME: chosen }), source);
  assert.equal(resolve('/remote/custom', { layout: 2, name: 'custom' }), source);
  assert.equal(resolve('/remote/.farmslot-dev', { layout: 2, name: 'dev' }), source);
  const values = {};
  for (const [, key, value] of (await real).matchAll(/^(\w+)='(.*)'$/gm)) values[key] = value;
  assert.equal(values.FARM_LAYOUT, '2');
  assert.equal(values.SOURCE_HOME, source);
});

test('deploy-node refuses --drain without a service restart or with a bad timeout', (t) => {
  const fixture = cliFixture(t);
  assert.throws(
    () => fixture.deploy({ args: ['--drain', '--packs-only'], nodeTokenFile: false }),
    /--drain applies to a node service restart/,
  );
  assert.throws(
    () => fixture.deploy({ args: ['--drain', '--drain-timeout', '0'] }),
    /--drain-timeout must be a positive whole number/,
  );
});

for (const [name, tokenArgs, nativeOwner] of [
  ['with node token and native owner', ['--node-token-file', 'TOKEN_FILE'], 'owner-1'],
  ['with node token only', ['--node-token-file', 'TOKEN_FILE'], ''],
  ['without node token', ['--no-node-token'], ''],
]) {
  test(`deploy-node renders every LaunchAgent plist EnvironmentVariables tag on its own line (${name})`, (t) => {
    const root = sharedRenderCheckout();
    const output = fs.mkdtempSync(path.join(os.tmpdir(), 'node-deploy-plist-lines-'));
    t.after(() => fs.rmSync(output, { recursive: true, force: true }));
    const env = {
      ...process.env,
      PATH: `${root}/bin:${process.env.PATH}`,
      RENDER_ROOT: output,
      RENDER_OS: 'Darwin',
      RENDER_CAPTURE_MODE: 'bundled',
      RENDER_NATIVE_OWNER: '',
      FARMSLOT_NODE_PATH: '/opt/node/bin/node',
      FARMSLOT_NODE_INSTANCE: 'dev',
      CAPTURE_HELPER_PATH: '',
      FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: nativeOwner,
    };
    const resolvedArgs = tokenArgs.map((arg) =>
      arg === 'TOKEN_FILE' ? path.join(root, 'node-token') : arg,
    );
    execFileSync(
      'bash',
      [path.join(root, 'scripts/deploy-node.sh'), 'fixture-machine', '127.0.0.1', ...resolvedArgs],
      { cwd: root, env, stdio: 'pipe' },
    );
    const raw = fs.readFileSync(path.join(output, 'service.plist'), 'utf8');
    const envSection = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(raw);
    assert.ok(envSection, 'EnvironmentVariables dict must exist');
    assert.doesNotMatch(
      envSection[1],
      /<\/string>[^\n]*<key>/,
      `</string> and <key> must never share a line:\n${envSection[1]}`,
    );
    for (const line of envSection[1].replace(/^\n|\n\s*$/g, '').split('\n')) {
      assert.match(
        line,
        /^ {8}(?:<key>[^<]+<\/key>|<string>[^<]*<\/string>)$/,
        `unexpected EnvironmentVariables plist line: ${JSON.stringify(line)}`,
      );
    }
    const document = readRenderedPlist(path.join(output, 'service.plist'));
    assert.equal(
      Boolean(document.EnvironmentVariables.FARMSLOT_NODE_TOKEN),
      tokenArgs[0] !== '--no-node-token',
    );
    assert.ok(document.EnvironmentVariables.FARMSLOT_HOME);
    assert.ok(document.EnvironmentVariables.SCREEN_CONTROL_SOCKET);
    assert.ok(document.EnvironmentVariables.PATH);
  });
}
