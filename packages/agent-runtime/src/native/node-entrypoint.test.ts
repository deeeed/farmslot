import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';

import { observeClaudeAccount } from './account-claude.js';
import { NativeSessionManager, resolveNativeExecutable } from './manager.js';
import {
  hasEnvNodeShebang,
  prependPathEntry,
  resolveRunnerLaunchCommand,
  versionProbeOptions,
} from './node-entrypoint.js';
import type { NativeWorkerLaunch } from './worker-launch.js';

function writeFailingNodeShim(directory: string): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, 'node'),
    `#!/bin/sh
echo "No version is set for command node (cwd=$PWD)" >&2
exit 126
`,
    { mode: 0o755 },
  );
}

test('hasEnvNodeShebang and resolveRunnerLaunchCommand handle Node scripts and non-Node files safely', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'node-entrypoint-unit-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const envNodeLf = join(root, 'codex.js');
  writeFileSync(envNodeLf, '#!/usr/bin/env node\nconsole.log("ok");\n', { mode: 0o755 });
  assert.equal(hasEnvNodeShebang(envNodeLf), true);
  assert.deepEqual(resolveRunnerLaunchCommand(envNodeLf, ['--version']), {
    command: process.execPath,
    args: [envNodeLf, '--version'],
  });

  const envNodeCrlf = join(root, 'cli-crlf.js');
  writeFileSync(envNodeCrlf, '#!/usr/bin/env node\r\nconsole.log("ok");\r\n', { mode: 0o755 });
  assert.equal(hasEnvNodeShebang(envNodeCrlf), true);

  const nonExecutable = join(root, 'not-exec.js');
  writeFileSync(nonExecutable, '#!/usr/bin/env node\nconsole.log("no");\n', { mode: 0o644 });
  assert.equal(hasEnvNodeShebang(nonExecutable), false);
  assert.deepEqual(resolveRunnerLaunchCommand(nonExecutable, ['--version']), {
    command: nonExecutable,
    args: ['--version'],
  });

  const envNodeWithFlags = join(root, 'flagged.js');
  writeFileSync(envNodeWithFlags, '#!/usr/bin/env node --no-warnings\n', { mode: 0o755 });
  assert.equal(hasEnvNodeShebang(envNodeWithFlags), false);

  const shellScript = join(root, 'wrapper.sh');
  writeFileSync(shellScript, '#!/bin/sh\necho ok\n', { mode: 0o755 });
  assert.equal(hasEnvNodeShebang(shellScript), false);

  const explicitNode = join(root, 'explicit.js');
  writeFileSync(explicitNode, `#!${process.execPath}\nconsole.log("ok");\n`, { mode: 0o755 });
  assert.equal(hasEnvNodeShebang(explicitNode), false);

  const binary = join(root, 'native-bin');
  writeFileSync(binary, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]), {
    mode: 0o755,
  });
  assert.equal(hasEnvNodeShebang(binary), false);

  assert.equal(hasEnvNodeShebang(join(root, 'missing')), false);

  const nodeBin = dirname(process.execPath);
  assert.equal(prependPathEntry(`/shim:${nodeBin}:/usr/bin`, nodeBin), `${nodeBin}:/shim:/usr/bin`);
  assert.equal(prependPathEntry(`${nodeBin}:/shim:/usr/bin`, nodeBin), `${nodeBin}:/shim:/usr/bin`);
  assert.equal(prependPathEntry(undefined, nodeBin), nodeBin);

  assert.equal(versionProbeOptions({ PATH: '/shim' }, '/').cwd, '/');
  assert.equal(versionProbeOptions({ PATH: '/shim' }, root).cwd, tmpdir());
  assert.equal(versionProbeOptions({ PATH: '/shim' }, '/').env.PATH, `${nodeBin}:/shim`);
});

test('resolveNativeExecutable isolates --version probes from target repo .nvmrc and broken node shims', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'version-probe-isolation-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repoCwd = join(root, 'target-repo');
  const brokenShims = join(root, 'broken-shims');
  const runnerDir = join(root, 'runner-bin');
  const probeRecordFile = join(root, 'probe-record.json');
  mkdirSync(repoCwd, { recursive: true });
  mkdirSync(runnerDir, { recursive: true });
  writeFileSync(join(repoCwd, '.nvmrc'), 'lts/*\n');
  writeFileSync(join(repoCwd, '.tool-versions'), 'nodejs 99.0.0\n');
  writeFailingNodeShim(brokenShims);

  // Case 1: Node CLI entrypoint (`#!/usr/bin/env node`), e.g. an npm-installed runner.
  const jsRunner = join(runnerDir, 'codex.js');
  writeFileSync(
    jsRunner,
    `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) {
  fs.writeFileSync(process.env.PROBE_RECORD_FILE, JSON.stringify({
    cwd: fs.realpathSync(process.cwd()),
    firstPathEntry: (process.env.PATH || '').split(${JSON.stringify(delimiter)})[0],
  }));
  console.log('codex-cli 0.166.0');
  process.exit(0);
}
`,
    { mode: 0o755 },
  );

  const envWithBrokenShim: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: [brokenShims, '/usr/bin', '/bin'].join(delimiter),
    PROBE_RECORD_FILE: probeRecordFile,
  };
  const resolvedJs = await resolveNativeExecutable(jsRunner, repoCwd, envWithBrokenShim);
  assert.equal(resolvedJs.executable, jsRunner);
  assert.equal(resolvedJs.version, 'codex-cli 0.166.0');

  const jsProbeRecord = JSON.parse(readFileSync(probeRecordFile, 'utf8')) as {
    cwd: string;
    firstPathEntry: string;
  };
  assert.equal(jsProbeRecord.cwd, realpathSync(tmpdir()));
  assert.notEqual(jsProbeRecord.cwd, repoCwd);
  assert.equal(jsProbeRecord.firstPathEntry, dirname(process.execPath));

  // Case 2: Shell wrapper that invokes `node` from PATH (not a direct `#!/usr/bin/env node` file).
  const wrapperRecordFile = join(root, 'wrapper-probe.json');
  const shellWrapper = join(runnerDir, 'wrapper-cli');
  writeFileSync(
    shellWrapper,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  exec node -e '
    const fs = require("node:fs");
    fs.writeFileSync(process.env.PROBE_RECORD_FILE, JSON.stringify({
      cwd: fs.realpathSync(process.cwd()),
      firstPathEntry: (process.env.PATH || "").split(${JSON.stringify(delimiter)})[0],
    }));
    console.log("wrapper-cli 2.0.0");
  '
fi
exit 1
`,
    { mode: 0o755 },
  );
  const resolvedWrapper = await resolveNativeExecutable(shellWrapper, repoCwd, {
    ...envWithBrokenShim,
    PROBE_RECORD_FILE: wrapperRecordFile,
  });
  assert.equal(resolvedWrapper.executable, shellWrapper);
  assert.equal(resolvedWrapper.version, 'wrapper-cli 2.0.0');

  const wrapperProbeRecord = JSON.parse(readFileSync(wrapperRecordFile, 'utf8')) as {
    cwd: string;
    firstPathEntry: string;
  };
  assert.equal(wrapperProbeRecord.cwd, realpathSync(tmpdir()));
  assert.equal(wrapperProbeRecord.firstPathEntry, dirname(process.execPath));
});

test('observeNativeAccount isolates --version probe from target repo .nvmrc and broken node shims', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'account-probe-isolation-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repoCwd = join(root, 'target-repo');
  const brokenShims = join(root, 'broken-shims');
  const runnerDir = join(root, 'runner-bin');
  const versionCwdFile = join(root, 'version-cwd.txt');
  mkdirSync(repoCwd, { recursive: true });
  mkdirSync(runnerDir, { recursive: true });
  writeFileSync(join(repoCwd, '.nvmrc'), 'lts/*\n');
  writeFailingNodeShim(brokenShims);

  const runner = join(runnerDir, 'claude.js');
  writeFileSync(
    runner,
    `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) {
  fs.writeFileSync(process.env.VERSION_CWD_FILE, fs.realpathSync(process.cwd()));
  console.log('claude 2.1.0');
  process.exit(0);
}
if (process.argv.includes('status')) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'dev@example.test' }));
  process.exit(0);
}
process.exit(1);
`,
    { mode: 0o755 },
  );

  const observed = await observeClaudeAccount({
    cwd: repoCwd,
    executable: runner,
    env: {
      ...process.env,
      PATH: [brokenShims, '/usr/bin', '/bin'].join(delimiter),
      VERSION_CWD_FILE: versionCwdFile,
    },
  });
  assert.equal(observed.installed, true);
  assert.equal(observed.version, 'claude 2.1.0');
  assert.equal(observed.login, 'authenticated');
  assert.equal(readFileSync(versionCwdFile, 'utf8'), realpathSync(tmpdir()));
});

test('native worker starts a Node CLI runner cleanly despite a failing project node shim while preserving project PATH', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'worker-nvmrc-isolation-')));
  const repoCwd = join(root, 'target-repo');
  const asdf = join(root, 'asdf');
  const shims = join(asdf, 'shims');
  const runnerDir = join(root, 'runner-bin');
  const observedPathFile = join(root, 'observed-path.txt');

  mkdirSync(repoCwd, { recursive: true });
  mkdirSync(runnerDir, { recursive: true });
  writeFileSync(join(repoCwd, '.nvmrc'), 'lts/*\n');
  writeFailingNodeShim(shims);

  const runner = join(runnerDir, 'codex.js');
  writeFileSync(
    runner,
    `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) {
  console.log('codex-cli 0.166.0');
  process.exit(0);
}
fs.writeFileSync(process.env.OBSERVED_PATH_FILE, process.env.PATH || '');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') send({ id: message.id, result: {} });
  if (message.method === 'thread/start') send({ id: message.id, result: { thread: { id: 'isolated-worker' } } });
});
`,
    { mode: 0o755 },
  );

  const manager = new NativeSessionManager(join(root, 'state'));
  const launch: NativeWorkerLaunch = {
    leaseId: randomUUID(),
    executable: runner,
    safetyTier: 'full-auto',
    environment: {
      set: {
        ASDF_DATA_DIR: asdf,
        CODEX_HOME: join(root, 'account'),
        OBSERVED_PATH_FILE: observedPathFile,
      },
      unset: [],
    },
  };
  const session = await manager.ensure(
    'owner',
    { sessionId: randomUUID(), runner: 'codex', cwd: repoCwd },
    launch,
  );
  t.after(async () => {
    await manager.closeWorker('owner', session.id, session.generation, launch.leaseId);
    rmSync(root, { recursive: true, force: true });
  });

  assert.equal(session.version, 'codex-cli 0.166.0');
  assert.equal(session.nativeSessionId, 'isolated-worker');
  // Project shims remain first on PATH for tool shells inside the worker session.
  const workerPath = readFileSync(observedPathFile, 'utf8').split(delimiter);
  assert.deepEqual(workerPath.slice(0, 2), [shims, runnerDir]);
});
