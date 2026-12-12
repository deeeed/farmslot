import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const keys = ['FARMSLOT_NODE_TOKEN', 'FARMSLOT_GATEWAY_TOKEN', 'FARMSLOT_GATEWAY_PASSWORD'];

function fixture(t, auth = '') {
  const root = mkdtempSync(path.join(tmpdir(), 'stack-credentials-'));
  t.after(() => {
    const pidFile = path.join(root, 'runtime/sandbox-dev.pid');
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  for (const relative of [
    'scripts/dev.sh',
    'scripts/lib/stack-credentials.sh',
    'scripts/lib/sandbox-home.cjs',
    'projects/farmslot-farm/setup/sandbox-dev.sh',
    'projects/farmslot-farm/setup/sandbox-companion.sh',
    'projects/farmslot-farm/setup/sandbox-common.sh',
  ]) {
    mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    copyFileSync(path.join(repo, relative), path.join(root, relative));
    mkdirSync(path.dirname(path.join(root, 'framework', relative)), { recursive: true });
    copyFileSync(path.join(repo, relative), path.join(root, 'framework', relative));
  }
  mkdirSync(path.join(root, 'home'), { recursive: true });
  mkdirSync(path.join(root, 'user'), { recursive: true });
  mkdirSync(path.join(root, 'apps/command-center'), { recursive: true });
  mkdirSync(path.join(root, 'apps/companion/scripts/agentic'), { recursive: true });
  symlinkSync(path.join(repo, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  symlinkSync(path.join(repo, 'node_modules'), path.join(root, 'framework/node_modules'), 'dir');
  writeFileSync(path.join(root, '.env.ports'), 'GATEWAY_PORT=0\nVITE_PORT=0\n');
  if (auth) writeFileSync(path.join(root, '.env.local-auth'), auth);
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  const capture = path.join(root, 'capture.json');
  writeFileSync(
    path.join(bin, 'yarn'),
    '#!/usr/bin/env node\nconst fs=require("node:fs");fs.writeFileSync(process.env.STACK_CREDENTIAL_CAPTURE,JSON.stringify(Object.fromEntries(["FARMSLOT_NODE_TOKEN","FARMSLOT_GATEWAY_TOKEN","FARMSLOT_GATEWAY_PASSWORD","GATEWAY_URL","GATEWAY_HOST","FARMSLOT_GATEWAY_AUTH_MODE","FARMSLOT_UI_HOST","FARMSLOT_UI_ALLOWED_HOSTS","FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS","FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS","FARMSLOT_DEV_UI_ORIGINS","NODE_ENV","FARMSLOT_HOME","NODE_OPTIONS","TYPESAFE_API_KEY","FARMSLOT_ASSESSMENT_MODEL","FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID","FARMSLOT_RUNS_DIR"].map(k=>[k,process.env[k]??null]))));if(process.env.STACK_KEEP_CAPTURE_RUNNING==="1")setInterval(()=>{},20);\n',
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    HOME: path.join(root, 'user'),
    // The running node first: a fixture HOME breaks a version-manager (asdf) node shim.
    PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
    GATEWAY_PORT: '0',
    VITE_PORT: '0',
    GATEWAY_URL: 'ws://parent.example:7801',
    GATEWAY_HOST: '0.0.0.0',
    FARMSLOT_UI_HOST: '0.0.0.0',
    FARMSLOT_UI_ALLOWED_HOSTS: 'parent.example',
    FARMSLOT_GATEWAY_AUTH_MODE: 'token',
    FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS: '1',
    FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS: '127.0.0.1',
    FARMSLOT_NODE_TOKEN: 'parent-node',
    FARMSLOT_GATEWAY_TOKEN: 'parent-gateway',
    FARMSLOT_GATEWAY_PASSWORD: 'parent-password',
    FARMSLOT_SLOT_REPO: root,
    FARMSLOT_RUNTIME_DIR: path.join(root, 'runtime'),
    FARMSLOT_HOME: path.join(root, 'home'),
    STACK_CREDENTIAL_CAPTURE: capture,
  };
  for (const key of Object.keys(env)) {
    if (key === 'TYPESAFE_API_KEY' || key.startsWith('FARMSLOT_ASSESSMENT_')) delete env[key];
  }
  return {
    root,
    env,
    capture,
    run() {
      execFileSync('bash', [path.join(root, 'scripts/dev.sh')], { env, stdio: 'pipe' });
      return JSON.parse(readFileSync(capture, 'utf8'));
    },
  };
}

test('dev stack admits page origins without exporting NODE_ENV', (t) => {
  const f = fixture(t);
  delete f.env.NODE_ENV;
  delete f.env.FARMSLOT_DEV_UI_ORIGINS;
  const child = f.run();
  assert.equal(child.FARMSLOT_DEV_UI_ORIGINS, '1');
  assert.equal(child.NODE_ENV, null);
  const kept = fixture(t);
  kept.env.NODE_ENV = 'production';
  const keptChild = kept.run();
  assert.equal(keptChild.NODE_ENV, 'production');
  assert.equal(keptChild.FARMSLOT_DEV_UI_ORIGINS, '1');
});

test('dev stack drops inherited parent credentials before co-launching its node', (t) => {
  const f = fixture(t);
  const child = f.run();
  for (const key of keys) assert.equal(child[key], null, key);
  assert.equal(child.GATEWAY_URL, 'ws://127.0.0.1:0');
  assert.equal(child.GATEWAY_HOST, '127.0.0.1');
  assert.equal(child.FARMSLOT_GATEWAY_AUTH_MODE, null);
  assert.equal(child.FARMSLOT_UI_HOST, null);
  assert.equal(child.FARMSLOT_UI_ALLOWED_HOSTS, null);
  // An unactivated stack refuses to start while proxy-header trust is declared.
  assert.equal(child.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS, null);
  assert.equal(child.FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS, null);
});

for (const activated of [false, true]) {
  test(`support-bundle dev script resolves slot dependencies with activation=${activated}`, (t) => {
    const f = fixture(t);
    const support = mkdtempSync(path.join(tmpdir(), 'dev-support-bundle-'));
    t.after(() => rmSync(support, { recursive: true, force: true }));
    for (const relative of ['scripts/dev.sh', 'scripts/lib/stack-credentials.sh']) {
      mkdirSync(path.dirname(path.join(support, relative)), { recursive: true });
      copyFileSync(path.join(repo, relative), path.join(support, relative));
    }
    mkdirSync(path.join(support, 'node_modules'));
    symlinkSync(path.join(repo, 'node_modules/tsx'), path.join(support, 'node_modules/tsx'), 'dir');
    if (activated) {
      writeFileSync(
        path.join(f.env.FARMSLOT_HOME, 'credentials.json'),
        JSON.stringify({
          schemaVersion: 1,
          activatedAt: '2026-10-10T00:00:00.000Z',
          principals: [],
          credentials: [],
        }),
      );
    }
    execFileSync('bash', [path.join(support, 'scripts/dev.sh')], {
      env: f.env,
      stdio: 'pipe',
      timeout: 15_000,
    });
    const child = JSON.parse(readFileSync(f.capture, 'utf8'));
    assert.equal(child.GATEWAY_HOST, activated ? '0.0.0.0' : '127.0.0.1');
    assert.equal(child.FARMSLOT_HOME, f.env.FARMSLOT_HOME);
    for (const key of keys) assert.equal(child[key], null, key);
  });
}

test('retired checkout auth is ignored and the selected home supplies its node credential', (t) => {
  for (const auth of [
    'FARMSLOT_GATEWAY_TOKEN=stack-token\n',
    'FARMSLOT_GATEWAY_PASSWORD=stack-password\n',
  ]) {
    const f = fixture(t, auth + 'FARMSLOT_NODE_TOKEN=retired-node\n');
    writeFileSync(path.join(f.env.FARMSLOT_HOME, 'node.secret'), 'stack-node', { mode: 0o600 });
    const child = f.run();
    assert.equal(child.FARMSLOT_NODE_TOKEN, 'stack-node');
    assert.equal(child.FARMSLOT_GATEWAY_TOKEN, null);
    assert.equal(child.FARMSLOT_GATEWAY_PASSWORD, null);
  }
});

test('sandbox companion clears parent credentials before both child entry points', (t) => {
  const f = fixture(t);
  const stub =
    '#!/bin/sh\nset +u\nprintf "%s" "$FARMSLOT_HOME" > "$STACK_CREDENTIAL_CAPTURE.home"\nprintf "%s" "$FARMSLOT_NODE_TOKEN$FARMSLOT_GATEWAY_TOKEN$FARMSLOT_GATEWAY_PASSWORD"';
  writeFileSync(
    path.join(f.root, 'projects/farmslot-farm/setup/sandbox-dev.sh'),
    stub + ' > "$STACK_CREDENTIAL_CAPTURE.gateway"\n',
  );
  writeFileSync(
    path.join(f.root, 'apps/companion/scripts/agentic/prepare-profile.sh'),
    stub + ' > "$STACK_CREDENTIAL_CAPTURE.companion"\n',
  );
  execFileSync(
    'bash',
    [
      path.join(f.root, 'projects/farmslot-farm/setup/sandbox-companion.sh'),
      '--gateway-port',
      '8808',
      '--metro-port',
      '8181',
    ],
    { env: f.env, stdio: 'pipe' },
  );
  assert.equal(readFileSync(f.capture + '.gateway', 'utf8'), '');
  assert.equal(readFileSync(f.capture + '.companion', 'utf8'), '');
  assert.equal(
    readFileSync(f.capture + '.home', 'utf8'),
    realpathSync(path.join(f.root, 'runtime/home')),
  );
});

test('current sandbox launcher isolates home even for an older slot dev script', (t) => {
  const f = fixture(t);
  const primary = path.join(f.root, 'primary');
  mkdirSync(primary);
  writeFileSync(
    path.join(f.root, 'projects/farmslot-farm/project.json'),
    JSON.stringify({ primary_repo: primary }),
  );
  // Bind selection is explicit here; other tests exercise the activation lookup.
  writeFileSync(
    path.join(f.root, '.env.ports'),
    'GATEWAY_PORT=8808\nVITE_PORT=8809\nGATEWAY_HOST=127.0.0.1\n',
  );
  writeFileSync(path.join(f.root, 'scripts/dev.sh'), '#!/bin/sh\nexec yarn dev\n');
  const bin = path.join(f.root, 'bin');
  // Readiness needs every answering port held by the launched stack.
  writeFileSync(
    path.join(bin, 'lsof'),
    '#!/bin/sh\ncat "$FARMSLOT_RUNTIME_DIR/sandbox-dev.pid" 2>/dev/null\nexit 0\n',
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(bin, 'curl'),
    '#!/usr/bin/env node\nconst fs=require("node:fs");if(!fs.existsSync(process.env.FARMSLOT_RUNTIME_DIR+"/sandbox-dev.pid"))process.exit(1);const deadline=Date.now()+5000;function poll(){if(fs.existsSync(process.env.STACK_CREDENTIAL_CAPTURE))process.exit(0);if(Date.now()>=deadline)process.exit(1);setTimeout(poll,10);}poll();\n',
    { mode: 0o755 },
  );
  try {
    execFileSync(
      'bash',
      [
        path.join(f.root, 'framework/projects/farmslot-farm/setup/sandbox-dev.sh'),
        'start',
        '--gateway-port',
        '8808',
      ],
      {
        env: { ...f.env, STACK_KEEP_CAPTURE_RUNNING: '1', FARMSLOT_RUNS_DIR: '' },
        stdio: 'pipe',
        timeout: 15_000,
      },
    );
  } catch (error) {
    const logFile = path.join(f.root, 'runtime/sandbox-dev.log');
    if (existsSync(logFile)) error.message += '\n' + readFileSync(logFile, 'utf8');
    throw error;
  }
  const child = JSON.parse(readFileSync(f.capture, 'utf8'));
  for (const key of keys) assert.equal(child[key], null, key);
  assert.equal(child.FARMSLOT_HOME, realpathSync(path.join(f.root, 'runtime/home')));
  assert.match(child.NODE_OPTIONS, /sandbox-home\.cjs/);
});

test('sandbox home stays private through checkout config and Node child reloads', (t) => {
  const f = fixture(t);
  const hostHome = path.join(f.root, 'operator-home');
  mkdirSync(hostHome);
  const activated = JSON.stringify({
    schemaVersion: 1,
    activatedAt: '2026-10-10T00:00:00Z',
    principals: [],
    credentials: [],
  });
  writeFileSync(path.join(hostHome, 'credentials.json'), activated);
  writeFileSync(
    path.join(f.root, '.env.ports'),
    `GATEWAY_PORT=0\nVITE_PORT=0\nFARMSLOT_HOME=${hostHome}\nNODE_OPTIONS=--conditions=fixture\n`,
  );
  const helper = path.join(f.root, 'scripts/lib/stack-credentials.sh');
  execFileSync(
    'bash',
    [
      '-c',
      'source "$1"; isolate_sandbox_home "$2"; bash "$3"',
      'fixture',
      helper,
      f.env.FARMSLOT_RUNTIME_DIR,
      path.join(f.root, 'scripts/dev.sh'),
    ],
    { env: { ...f.env, FARMSLOT_HOME: hostHome }, stdio: 'pipe' },
  );
  const child = JSON.parse(readFileSync(f.capture, 'utf8'));
  assert.equal(child.FARMSLOT_HOME, realpathSync(path.join(f.root, 'runtime/home')));
  assert.match(child.NODE_OPTIONS, /sandbox-home\.cjs/);
  assert.match(child.NODE_OPTIONS, /--conditions=fixture/);
  const reload = `process.env.FARMSLOT_HOME=${JSON.stringify(hostHome)}; process.env.NODE_OPTIONS='--conditions=reloaded'; const {execFileSync}=require('node:child_process'); process.stdout.write(execFileSync(process.execPath,['-e','process.stdout.write(process.env.FARMSLOT_HOME)'],{encoding:'utf8'}));`;
  assert.equal(
    execFileSync(process.execPath, ['-e', reload], {
      env: {
        ...f.env,
        FARMSLOT_HOME: child.FARMSLOT_HOME,
        FARMSLOT_SANDBOX_HOME: child.FARMSLOT_HOME,
        NODE_OPTIONS: child.NODE_OPTIONS,
      },
      encoding: 'utf8',
    }),
    child.FARMSLOT_HOME,
  );
  assert.equal(readFileSync(path.join(hostHome, 'credentials.json'), 'utf8'), activated);
  assert.equal(existsSync(path.join(child.FARMSLOT_HOME, 'credentials.json')), false);
});

test('an activated sandbox stays on loopback and owns its native sessions', (t) => {
  const f = fixture(t);
  const home = path.join(f.root, 'runtime/home-auth');
  mkdirSync(home, { recursive: true });
  writeFileSync(
    path.join(home, 'credentials.json'),
    JSON.stringify({
      schemaVersion: 1,
      activatedAt: '2026-10-10T00:00:00.000Z',
      principals: [],
      credentials: [],
    }),
  );
  writeFileSync(
    path.join(f.root, '.env.ports'),
    'GATEWAY_PORT=0\nVITE_PORT=0\nFARMSLOT_NATIVE_OWNER_PRINCIPAL_ID=local-admin\nFARMSLOT_RUNS_DIR=/operator/.runs\n',
  );
  const start = (env = {}) => {
    execFileSync(
      'bash',
      [
        '-c',
        'source "$1"; isolate_sandbox_home "$2" home-auth; bash "$3"',
        'fixture',
        path.join(f.root, 'scripts/lib/stack-credentials.sh'),
        f.env.FARMSLOT_RUNTIME_DIR,
        path.join(f.root, 'scripts/dev.sh'),
      ],
      { env: { ...f.env, ...env }, stdio: 'pipe' },
    );
    return JSON.parse(readFileSync(f.capture, 'utf8'));
  };
  const child = start({ FARMSLOT_SANDBOX_NATIVE_OWNER: 'test-automation' });
  assert.equal(child.FARMSLOT_HOME, realpathSync(home));
  assert.equal(child.GATEWAY_HOST, '127.0.0.1');
  assert.equal(child.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID, 'test-automation');
  assert.equal(child.FARMSLOT_RUNS_DIR, path.join(realpathSync(home), 'runs'));
  assert.equal(start().FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID, 'local-admin');
});

test('stack-local ports restore their bind host without retired auth policy', (t) => {
  const f = fixture(t, 'FARMSLOT_GATEWAY_PASSWORD=stack-password\n');
  writeFileSync(
    path.join(f.root, '.env.ports'),
    'GATEWAY_PORT=0\nVITE_PORT=0\nGATEWAY_HOST=localhost\nFARMSLOT_GATEWAY_AUTH_MODE=password\nFARMSLOT_UI_HOST=0.0.0.0\nFARMSLOT_UI_ALLOWED_HOSTS=lan.example\n',
  );
  const child = f.run();
  assert.equal(child.GATEWAY_HOST, 'localhost');
  assert.equal(child.FARMSLOT_UI_HOST, '0.0.0.0');
  assert.equal(child.FARMSLOT_UI_ALLOWED_HOSTS, 'lan.example');
  assert.equal(child.FARMSLOT_GATEWAY_AUTH_MODE, null);
  assert.equal(child.FARMSLOT_GATEWAY_PASSWORD, null);
  assert.equal(child.FARMSLOT_NODE_TOKEN, null);
});

test('development node expands its home, uses its machine secret and reads provider values literally', (t) => {
  const f = fixture(t);
  const devHome = path.join(f.env.HOME, '.farmslot-dev');
  const automationHome = path.join(f.env.HOME, '.farmslot-automation');
  mkdirSync(devHome);
  mkdirSync(automationHome);
  f.env.FARMSLOT_HOME = '~/.farmslot-dev';
  f.env.MACHINE_NAME = 'fixture-machine';
  writeFileSync(
    path.join(automationHome, 'fixture-machine-node-automation.secret'),
    'machine-node',
    { mode: 0o600 },
  );
  writeFileSync(
    path.join(devHome, 'providers.env'),
    'TYPESAFE_API_KEY="$(touch must-not-execute)"\nFARMSLOT_ASSESSMENT_MODEL=fixture-model\n',
    { mode: 0o600 },
  );
  const child = f.run();
  assert.equal(child.FARMSLOT_NODE_TOKEN, 'machine-node');
  assert.equal(child.TYPESAFE_API_KEY, '$(touch must-not-execute)');
  assert.equal(child.FARMSLOT_ASSESSMENT_MODEL, 'fixture-model');
  assert.equal(existsSync(path.join(f.root, 'must-not-execute')), false);
  for (const key of ['FARMSLOT_GATEWAY_TOKEN', 'FARMSLOT_GATEWAY_PASSWORD'])
    assert.equal(child[key], null);
});

test('a sandbox never borrows the automation node credential', (t) => {
  const f = fixture(t);
  const automationHome = path.join(f.env.HOME, '.farmslot-automation');
  mkdirSync(automationHome);
  writeFileSync(
    path.join(automationHome, 'fixture-machine-node-automation.secret'),
    'operator-node',
    { mode: 0o600 },
  );
  f.env.MACHINE_NAME = 'fixture-machine';
  const helper = path.join(f.root, 'scripts/lib/stack-credentials.sh');
  execFileSync(
    'bash',
    [
      '-c',
      'source "$1"; isolate_sandbox_home "$2"; bash "$3"',
      'fixture',
      helper,
      f.env.FARMSLOT_RUNTIME_DIR,
      path.join(f.root, 'scripts/dev.sh'),
    ],
    { env: f.env, stdio: 'pipe' },
  );
  const child = JSON.parse(readFileSync(f.capture, 'utf8'));
  assert.equal(child.FARMSLOT_NODE_TOKEN, null);
});

for (const [name, filename, content, mode] of [
  ['provider auth injection', 'providers.env', 'FARMSLOT_NODE_TOKEN=wrong-node\n', 0o600],
  ['public node credential', 'node.secret', 'private-node', 0o644],
  ['public provider settings', 'providers.env', 'TYPESAFE_API_KEY=private-provider\n', 0o644],
  ['malformed node credential', 'node.secret', 'two tokens', 0o600],
]) {
  test(`dev stack refuses ${name} without printing values`, (t) => {
    const f = fixture(t);
    const targetPath = path.join(f.env.FARMSLOT_HOME, filename);
    writeFileSync(targetPath, content, { mode });
    // Enforce exact permissions even when worker shells run with umask 077.
    chmodSync(targetPath, mode);
    assert.throws(
      () => f.run(),
      (error) => {
        const output = String(error.stdout) + String(error.stderr);
        assert.doesNotMatch(output, /wrong-node|private-node|private-provider|two tokens/);
        return true;
      },
    );
    assert.equal(existsSync(f.capture), false);
  });
}
