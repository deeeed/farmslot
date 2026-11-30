import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

import type { ResourceDefinition, SlotStatus } from '@farmslot/protocol';

// Exercise the real shutdown front door without starting processes or a server.
const cleanupCommands: string[] = [];
const controlTimeouts: Array<number | undefined> = [];
let prepareSeconds: number | undefined = 600;
let compileSeconds: number | undefined;
const realConfig = await import('../core/config.js');
mock.module('../core/config.js', {
  namedExports: {
    ...realConfig,
    resolveSlot: async () => ({
      pool: { project: 'cleanup-fixture' },
      slot: {
        id: 'cleanup-slot',
        resources: { server: {}, browser: {}, device: {} },
      },
    }),
    loadSlotVars: async () => ({
      slotId: 'cleanup-slot',
      host: 'localhost',
      machine: 'fixture',
      repo: '/fixture',
      remoteRepo: '/fixture',
      resourceVars: {},
    }),
    loadProjectVars: async () => ({
      projectJson: {
        timeouts: { prepare_preflight_s: prepareSeconds, build_compile_s: compileSeconds },
        resources: {
          server: {
            type: 'dev-server',
            hooks: {
              health: 'probe-stopped',
              boot: 'install-and-start',
              shutdown: 'stop-owned-helper',
            },
          },
          browser: {
            type: 'browser',
            hooks: { health: 'probe-stopped', shutdown: 'stop-owned-helper' },
          },
          device: {
            type: 'device',
            hooks: { health: 'probe-stopped', shutdown: 'stop-owned-helper' },
          },
        },
      },
    }),
  },
});
const realExec = await import('../core/exec.js');
mock.module('../core/exec.js', {
  namedExports: {
    ...realExec,
    execLocal: async (cmd: string, options?: { timeout?: number }) => {
      cleanupCommands.push(cmd);
      if (cmd.endsWith('install-and-start')) controlTimeouts.push(options?.timeout);
      return { stdout: '', stderr: '', exitCode: cmd.endsWith('probe-stopped') ? 1 : 0 };
    },
  },
});
const realNodeRpc = await import('./node-rpc.js');
let remoteLocality = false;
mock.module('./node-rpc.js', {
  namedExports: {
    ...realNodeRpc,
    getSlotLocality: async () => ({
      isLocal: !remoteLocality,
      machine: remoteLocality ? 'remote-fixture' : 'fixture',
    }),
  },
});

const {
  executeResourceControl,
  buildBrowserNodeWatchCommand,
  buildBrowserPidFileOwnsCdpCommand,
  buildBrowserPidRecoveryCommand,
  inferSharedProcessPollProvider,
  isEmptyIosSimulatorProbe,
  isSimulatorDeviceProbe,
  isSlotResourceConfigured,
  purgeRemovedSlotWarnings,
  resourceControlTimeoutMs,
  resourceStatusFromHealth,
  shouldProbeResourceForSlot,
  slotHasActiveRun,
} = await import('./resource-manager.js');

test('purgeRemovedSlotWarnings drops warnings for slots removed from the fleet', () => {
  const warnings = new Map([
    ['active-slot', 'metro'],
    ['removed-slot', 'browser'],
  ]);
  purgeRemovedSlotWarnings(warnings, new Set(['active-slot']));
  assert.deepEqual([...warnings], [['active-slot', 'metro']]);
});

test('isSlotResourceConfigured only accepts resources declared by the slot', () => {
  const resources = { 'ios-sim': { simulator: 'mmdev-1' }, 'dev-server': { port: 8061 } };
  assert.equal(isSlotResourceConfigured(resources, 'ios-sim'), true);
  assert.equal(isSlotResourceConfigured(resources, 'android-emu'), false);
  assert.equal(isSlotResourceConfigured(undefined, 'ios-sim'), false);
});

test('resource control allows cold device boots without extending other hooks', () => {
  assert.equal(resourceControlTimeoutMs('device', 'boot'), 120_000);
  assert.equal(resourceControlTimeoutMs('device', 'shutdown'), 30_000);
  assert.equal(resourceControlTimeoutMs('dev-server', 'boot'), 30_000);
  assert.equal(resourceControlTimeoutMs('dev-server', 'boot', 600_000), 600_000);
  assert.equal(resourceControlTimeoutMs('device', 'boot', 3_600_000), 3_600_000);
  assert.equal(resourceControlTimeoutMs('browser', 'shutdown', 600_000), 30_000);
  assert.equal(resourceControlTimeoutMs('browser', 'boot', Number.NaN), 30_000);
});

test('resource.control gives dev-server boots the project preparation budget', async () => {
  const { resourceControl } = await import('../methods/resource.js');
  controlTimeouts.length = 0;
  try {
    for (const [prepare, compile] of [
      [600, undefined],
      [undefined, 480],
      [undefined, 5400],
      [undefined, undefined],
    ]) {
      prepareSeconds = prepare;
      compileSeconds = compile;
      const result = await resourceControl({
        slotId: 'cleanup-slot',
        resourceId: 'server',
        action: 'boot',
      });
      assert.equal(result.ok, true, result.detail);
    }
    assert.deepEqual(controlTimeouts, [600_000, 900_000, 5_400_000, 900_000]);
  } finally {
    prepareSeconds = 600;
    compileSeconds = undefined;
  }
});

const iosSimResource = {
  type: 'device',
  platform: 'ios',
  watch: {
    type: 'process-poll',
    cmd: "xcrun simctl list devices booted | grep -q '{{simulator}}'",
  },
  hooks: { health: "xcrun simctl list devices booted | grep -q '{{simulator}}'" },
} as ResourceDefinition;

const metroResource = {
  type: 'dev-server',
  watch: { type: 'port-listen', port: '{{port}}' },
  hooks: { health: 'lsof -i :{{port}} >/dev/null 2>&1' },
} as ResourceDefinition;

function slot(
  currentRunId: string | null,
  lifecycle: SlotStatus['lifecycle'] = 'busy',
): Pick<SlotStatus, 'currentRunId' | 'lifecycle'> {
  return { currentRunId, lifecycle };
}

test('slotHasActiveRun requires an active slot lifecycle', () => {
  assert.equal(slotHasActiveRun(slot('run-1', 'busy')), true);
  assert.equal(slotHasActiveRun(slot('run-1', 'held')), true);
  assert.equal(slotHasActiveRun(slot('run-1', 'ready')), false);
  assert.equal(slotHasActiveRun(slot(null, 'busy')), false);
});

test('isSimulatorDeviceProbe only matches iOS simctl device probes', () => {
  assert.equal(isSimulatorDeviceProbe(iosSimResource), true);
  assert.equal(isSimulatorDeviceProbe(metroResource), false);
});

test('shared process-poll provider is explicit for new configs and inferred for legacy iOS probes', () => {
  assert.equal(
    inferSharedProcessPollProvider(
      iosSimResource,
      "xcrun simctl list devices booted 2>/dev/null | grep -q 'mm-1'",
      'mm-1',
    ),
    'ios-simulator-inventory',
  );
  assert.equal(
    inferSharedProcessPollProvider(
      iosSimResource,
      "xcrun simctl list devices booted 2>/dev/null | grep -q 'different-sim'",
      'mm-1',
    ),
    undefined,
  );
  assert.equal(
    inferSharedProcessPollProvider(
      iosSimResource,
      "xcrun simctl list devices booted 2>/dev/null | grep -q 'mm-1' && test -f ready",
      'mm-1',
    ),
    undefined,
  );
  assert.equal(inferSharedProcessPollProvider(metroResource, 'lsof -i :8061', 'mm-1'), undefined);
  assert.equal(
    inferSharedProcessPollProvider(
      {
        ...metroResource,
        watch: {
          type: 'process-poll',
          provider: 'ios-simulator-inventory',
        },
      },
      'custom legacy fallback',
      'mm-1',
    ),
    undefined,
  );
  assert.equal(
    inferSharedProcessPollProvider(
      {
        ...iosSimResource,
        watch: {
          type: 'process-poll',
          provider: 'ios-simulator-inventory',
        },
      },
      'custom legacy fallback',
      'mm-1',
    ),
    'ios-simulator-inventory',
  );
});

test('empty iOS simulator selectors are skipped instead of becoming always-true probes', () => {
  assert.equal(
    isEmptyIosSimulatorProbe(
      iosSimResource,
      "xcrun simctl list devices booted 2>/dev/null | grep -q ''",
    ),
    true,
  );
  assert.equal(
    isEmptyIosSimulatorProbe(
      iosSimResource,
      "xcrun simctl list devices booted 2>/dev/null | grep -q 'mm-1'",
    ),
    false,
  );
  assert.equal(isEmptyIosSimulatorProbe(metroResource, "grep -q ''"), false);
});

test('shouldProbeResourceForSlot suppresses simulator probes without an active run', () => {
  assert.equal(shouldProbeResourceForSlot(slot('run-1', 'busy'), iosSimResource), true);
  assert.equal(shouldProbeResourceForSlot(slot('run-1', 'ready'), iosSimResource), false);
  assert.equal(shouldProbeResourceForSlot(slot(null, 'busy'), iosSimResource), false);
  assert.equal(shouldProbeResourceForSlot(undefined, iosSimResource), false);
  assert.equal(shouldProbeResourceForSlot(slot(null, 'ready'), metroResource), true);
});

// Runs a generated browser probe with fake `lsof` (printing `listeners`, recording host-wide
// scans), `nc` (the port is open when anything listens) and `capture-helper` (recording that
// it ran) first on PATH.
function runBrowserProbe(
  build: (dir: string) => string,
  {
    pidFile,
    listeners,
    shell = ['/bin/sh', '-c'],
    pidDir = '.',
    refuseHostScan = false,
  }: {
    pidFile?: string;
    listeners: number[];
    shell?: string[];
    pidDir?: string;
    refuseHostScan?: boolean;
  },
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'browser-probe-'));
  try {
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, 'lsof'),
      [
        '#!/bin/sh',
        'intersect=0; pid=; port=; listen=0',
        'args="$*"',
        'while [ "$#" -gt 0 ]; do',
        '  case "$1" in',
        '    -a) intersect=1 ;;',
        '    -p) shift; pid="$1" ;;',
        '    -iTCP:*) port="${1#-iTCP:}" ;;',
        '    -sTCP:LISTEN) listen=1 ;;',
        '  esac',
        '  shift',
        'done',
        `case "$args" in *-p*) ;; *) touch '${dir}/host-scan-ran' ;; esac`,
        ...(refuseHostScan
          ? [
              'if [ "$intersect" != 1 ] || [ -z "$pid" ]; then',
              '  echo "host-wide listener scan exceeded its budget" >&2',
              '  exit 124',
              'fi',
              'test "$port" = 7666 && test "$listen" = 1 || exit 1',
            ]
          : []),
        'matched=0',
        `for listener in ${listeners.map(String).join(' ')}; do`,
        '  if [ -z "$pid" ] || [ "$listener" = "$pid" ]; then',
        '    printf "%s\\n" "$listener"',
        '    matched=1',
        '  fi',
        'done',
        'test "$matched" = 1',
        '',
      ].join('\n'),
    );
    writeFileSync(path.join(bin, 'nc'), `#!/bin/sh\nexit ${listeners.length > 0 ? 0 : 1}\n`);
    writeFileSync(
      path.join(bin, 'capture-helper'),
      `#!/bin/sh\ntouch '${dir}/capture-helper-ran'\n`,
    );
    chmodSync(path.join(bin, 'lsof'), 0o755);
    chmodSync(path.join(bin, 'nc'), 0o755);
    chmodSync(path.join(bin, 'capture-helper'), 0o755);
    if (pidFile !== undefined) writeFileSync(path.join(dir, 'browser.pid'), pidFile);
    const result = spawnSync(shell[0], [...shell.slice(1), build(dir)], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    });
    const read = (name: string) => {
      const file = path.join(dir, pidDir, name);
      return existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
    };
    return {
      status: result.status,
      browserPid: read('browser.pid'),
      chromiumPid: read('chromium.pid'),
      captureHelperRan: existsSync(path.join(dir, 'capture-helper-ran')),
      hostScanRan: existsSync(path.join(dir, 'host-scan-ran')),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const livePid = process.pid;
// Above any macOS or Linux pid_max, so `kill -0` always fails.
const deadPid = 99_999_999;

test('browser probes never run capture-helper', () => {
  for (const command of [
    buildBrowserNodeWatchCommand('/tmp/runtime/browser.pid', '7666'),
    buildBrowserNodeWatchCommand('/tmp/runtime/browser.pid'),
    buildBrowserPidRecoveryCommand(7666, '/tmp/runtime'),
    buildBrowserPidFileOwnsCdpCommand('/tmp/runtime/browser.pid', 7666),
  ]) {
    assert.doesNotMatch(command, /capture-helper|capture_helper/);
  }
  const probe = runBrowserProbe(
    (dir) => buildBrowserNodeWatchCommand(path.join(dir, 'browser.pid'), '7666'),
    { pidFile: String(livePid), listeners: [livePid] },
  );
  assert.equal(probe.status, 0);
  assert.equal(probe.captureHelperRan, false);
});

test('buildBrowserPidFileOwnsCdpCommand checks the recorded live PID owns its CDP listener', () => {
  const check = (pidFile: string, listeners: number[], port: number | null = 7666) =>
    runBrowserProbe(
      (dir) => buildBrowserPidFileOwnsCdpCommand(path.join(dir, 'browser.pid'), port),
      { pidFile, listeners },
    ).status;
  assert.equal(check(String(livePid), [livePid]), 0);
  assert.notEqual(check(String(livePid), [livePid + 1]), 0);
  assert.notEqual(check(String(livePid), []), 0);
  assert.equal(check(String(livePid), [livePid, livePid + 1]), 0);
  assert.notEqual(check(String(deadPid), [deadPid]), 0);
  // Without a CDP port only liveness can be proven.
  assert.equal(check(String(livePid), [], null), 0);
  assert.notEqual(check(String(deadPid), [], null), 0);
});

for (const [name, build] of [
  [
    'health',
    (dir: string) => buildBrowserPidFileOwnsCdpCommand(path.join(dir, 'browser.pid'), 7666),
  ],
  ['watch', (dir: string) => buildBrowserNodeWatchCommand(path.join(dir, 'browser.pid'), '7666')],
] as const) {
  test(`known browser ${name} succeeds when a host-wide scan cannot finish`, () => {
    const healthy = runBrowserProbe(build, {
      pidFile: String(livePid),
      listeners: [livePid],
      refuseHostScan: true,
    });
    assert.equal(healthy.status, 0);
    assert.equal(healthy.browserPid, String(livePid), 'keep the recorded browser owner');
    assert.equal(healthy.chromiumPid, null, 'healthy ownership needs no recovery');
    assert.equal(healthy.captureHelperRan, false);
    const foreign = runBrowserProbe(build, {
      pidFile: String(livePid),
      listeners: [livePid + 1],
      refuseHostScan: true,
    });
    assert.notEqual(foreign.status, 0, 'PID liveness cannot replace CDP ownership');
    assert.equal(foreign.browserPid, String(livePid));
  });
}

test('buildBrowserPidRecoveryCommand rewrites browser pid files from the CDP listener', () => {
  // The same pid twice is an IPv4 and an IPv6 listener of one browser.
  const recovered = runBrowserProbe(
    (dir) => buildBrowserPidRecoveryCommand(7666, `${dir}/slot runtime`),
    { listeners: [livePid, livePid], pidDir: 'slot runtime' },
  );
  assert.equal(recovered.status, 0);
  assert.equal(recovered.browserPid, String(livePid));
  assert.equal(recovered.chromiumPid, String(livePid));

  const command = buildBrowserPidRecoveryCommand(7666, '/tmp/slot runtime');
  assert.match(command, /-iTCP:7666 -sTCP:LISTEN/);
  assert.match(command, /'\/tmp\/slot runtime'/);

  for (const listeners of [[], [deadPid], [livePid, livePid + 1]]) {
    assert.notEqual(
      runBrowserProbe((dir) => buildBrowserPidRecoveryCommand(7666, dir), { listeners }).status,
      0,
    );
  }
});

test('buildBrowserNodeWatchCommand keeps an owning pid file and repairs a stale one', () => {
  const watch = (dir: string) =>
    buildBrowserNodeWatchCommand(path.join(dir, 'browser.pid'), '7666');

  const kept = runBrowserProbe(watch, { pidFile: String(livePid), listeners: [livePid] });
  assert.equal(kept.status, 0);
  assert.equal(kept.browserPid, String(livePid));
  assert.equal(kept.chromiumPid, null);

  const repaired = runBrowserProbe(watch, { pidFile: String(deadPid), listeners: [livePid] });
  assert.equal(repaired.status, 0);
  assert.equal(repaired.browserPid, String(livePid));
  assert.equal(repaired.chromiumPid, String(livePid));

  // The node runs watch commands with `zsh -f -c`.
  if (existsSync('/bin/zsh')) {
    const underZsh = runBrowserProbe(watch, {
      pidFile: String(deadPid),
      listeners: [livePid],
      shell: ['/bin/zsh', '-f', '-c'],
    });
    assert.equal(underZsh.status, 0);
    assert.equal(underZsh.browserPid, String(livePid));
  }

  const missing = runBrowserProbe(watch, { listeners: [livePid] });
  assert.equal(missing.status, 0);
  assert.equal(missing.browserPid, String(livePid));

  assert.notEqual(runBrowserProbe(watch, { pidFile: String(deadPid), listeners: [] }).status, 0);

  const pidFileOnly = (dir: string) => buildBrowserNodeWatchCommand(path.join(dir, 'browser.pid'));
  assert.equal(runBrowserProbe(pidFileOnly, { pidFile: String(livePid), listeners: [] }).status, 0);
  assert.notEqual(
    runBrowserProbe(pidFileOnly, { pidFile: String(deadPid), listeners: [] }).status,
    0,
  );
});

// F309: macwork-mmedev-5/-6 had no browser, and their watch ran a host-wide lsof for an unused
// CDP port every poll. On a node with 1,685 processes each scan took seconds.
test('an idle browser slot checks its CDP port without scanning the host', () => {
  const watch = (dir: string) =>
    buildBrowserNodeWatchCommand(path.join(dir, 'browser.pid'), '7666');
  const shells: string[][] = [['/bin/sh', '-c']];
  // The node runs watch commands with `zsh -f -c`.
  if (existsSync('/bin/zsh')) shells.push(['/bin/zsh', '-f', '-c']);
  for (const shell of shells) {
    for (const pidFile of [undefined, String(deadPid)]) {
      const idle = runBrowserProbe(watch, { pidFile, listeners: [], shell });
      assert.notEqual(idle.status, 0);
      assert.equal(idle.hostScanRan, false, `no host scan (${shell[0]}, pid file ${pidFile})`);
    }
  }
  const recovery = runBrowserProbe((dir) => buildBrowserPidRecoveryCommand(7666, dir), {
    listeners: [],
  });
  assert.notEqual(recovery.status, 0);
  assert.equal(recovery.hostScanRan, false);
  // A listener without a valid pid file still gets its owner from the host scan.
  const repaired = runBrowserProbe(watch, { listeners: [livePid] });
  assert.equal(repaired.status, 0);
  assert.equal(repaired.browserPid, String(livePid));
  assert.equal(repaired.hostScanRan, true);
});

test('a resource with no health hook is unknown, never running', () => {
  // The rule a re-targeted capability lease is judged by is the same one the
  // slot-wide poll uses. Trusting the health hook's exit code directly would
  // have called a provider with no health hook healthy.
  const withHook = { hooks: { health: 'true' } };
  assert.equal(resourceStatusFromHealth(withHook, { ok: true }), 'running');
  assert.equal(resourceStatusFromHealth(withHook, { ok: false }), 'stopped');
  assert.equal(resourceStatusFromHealth(withHook, undefined), 'error');
  assert.equal(resourceStatusFromHealth({ hooks: {} }, { ok: true }), 'unknown');
  assert.equal(resourceStatusFromHealth(undefined, { ok: true }), 'unknown');
});

test('a stopped server or browser still runs its shutdown hook to reap owned helpers', async () => {
  for (const resourceId of ['server', 'browser']) {
    cleanupCommands.length = 0;
    const result = await executeResourceControl('cleanup-slot', resourceId, 'shutdown');
    assert.equal(result.ok, true);
    assert.ok(cleanupCommands.some((cmd) => cmd.endsWith('stop-owned-helper')));
    assert.notEqual(result.detail, 'already stopped');
  }
});

test('an already stopped device retains its idempotent shutdown shortcut', async () => {
  cleanupCommands.length = 0;
  assert.equal(
    (await executeResourceControl('cleanup-slot', 'device', 'shutdown')).detail,
    'already stopped',
  );
  assert.ok(!cleanupCommands.some((cmd) => cmd.endsWith('stop-owned-helper')));
});

test('remote executeResourceControl fails immediately when the node connection closes mid-boot', async () => {
  const { WebSocket } = await import('ws');
  const { registerNode, unregisterByWs } = await import('./machine-registry.js');
  const sent: string[] = [];
  let onSentFrame!: () => void;
  const sentFrame = new Promise<void>((resolve) => {
    onSentFrame = resolve;
  });
  const ws = {
    readyState: WebSocket.OPEN,
    send(payload: string) {
      sent.push(payload);
      onSentFrame();
    },
    close() {},
    terminate() {},
  } as unknown as InstanceType<typeof WebSocket>;
  registerNode('remote-fixture', 99999, ws);
  remoteLocality = true;
  try {
    const startedAt = Date.now();
    const controlPromise = executeResourceControl(
      'cleanup-slot',
      'server',
      'boot',
      undefined,
      undefined,
      {
        bootTimeoutMs: 600_000,
      },
    );
    await sentFrame;
    assert.equal(sent.length, 1);
    realNodeRpc.failRequestsBoundTo(ws);
    const result = await controlPromise;
    const elapsedMs = Date.now() - startedAt;
    assert.equal(result.ok, false);
    assert.match(result.detail ?? '', /connection closed before it replied/);
    assert.ok(elapsedMs < 5_000, `expected immediate disconnect failure, took ${elapsedMs}ms`);
  } finally {
    remoteLocality = false;
    unregisterByWs(ws);
  }
});
