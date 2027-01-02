// Live canary (yarn test:host-reload-live, macOS): a node daemon restarted by launchd under the
// service keys deploy-node.sh ships leaves a busy detached native host running on the same PIDs;
// the turn finishes through the new daemon, which then refreshes the older host once it is idle.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  setup,
  stopNativeStack,
  until,
} from '@farmslot/agent-runtime/native/durability.test-support';
import { RUNTIME_VERSION } from '@farmslot/agent-runtime/version';

const here = path.dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);
/** launchctl and pgrep report "nothing there" through their exit code: return it with stdout. */
const exec = (file: string, args: string[]) =>
  execFileAsync(file, args, { encoding: 'utf8' }).then(
    ({ stdout }) => ({ code: 0, stdout }),
    (error: { code?: number; stdout?: string }) => ({
      code: error.code ?? 1,
      stdout: error.stdout ?? '',
    }),
  );
const mustExec = async (file: string, args: string[]) => {
  const result = await exec(file, args);
  assert.equal(result.code, 0, `${file} ${args.join(' ')} exited ${result.code}`);
  return result.stdout;
};
const nodeDir = path.resolve(here, '../..');
const deployScript = path.resolve(nodeDir, '../../scripts/deploy-node.sh');

/** The launchd keys deploy-node.sh writes between RunAtLoad and the log paths. */
function shippedServiceKeys(): string {
  const script = readFileSync(deployScript, 'utf8');
  const keys = /(<key>RunAtLoad<\/key>[\s\S]*?)<key>StandardOutPath<\/key>/.exec(script)?.[1];
  assert.ok(keys, 'deploy-node.sh renders a launchd job');
  assert.match(keys, /<key>AbandonProcessGroup<\/key>\s*<true\/>/);
  assert.match(script, /^\[Service\][^[]*^KillMode=process$/m);
  return keys;
}

function call(port: number, route: string, body: unknown = {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: route, method: 'POST' }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => (text += chunk.toString()));
      res.on('end', () => {
        const answer = JSON.parse(text) as { ok: boolean; value?: unknown; error?: string };
        if (answer.ok) resolve(answer.value);
        else reject(new Error(answer.error));
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test(
  'a launchd node restart keeps a busy native host on its PIDs and refreshes it on idle',
  { skip: process.platform !== 'darwin' && 'launchd only' },
  async (t) => {
    const keys = shippedServiceKeys();
    const fixture = setup({ manualTurns: true });
    const hostRoot = path.join(fixture.cwd, 'nodes', 'fixture-node');
    const stateFile = path.join(fixture.cwd, 'daemon.json');
    const label = `com.farmslot.canary.host-reload.${process.pid}`;
    const domain = `gui/${process.getuid?.()}`;
    const plist = path.join(fixture.cwd, `${label}.plist`);
    t.after(async () => {
      // Already gone when the test passed: its exit code is the only answer bootout gives.
      await exec('launchctl', ['bootout', `${domain}/${label}`]);
      await stopNativeStack({ ...fixture, root: hostRoot });
      fixture.restore();
    });
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      TSX_TSCONFIG_PATH: 'tsconfig.json',
    };
    writeFileSync(
      plist,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${[process.execPath, '--import', 'tsx', path.join(here, 'native-host-reload.live-support.ts'), fixture.cwd, stateFile].map((arg) => `<string>${arg}</string>`).join('')}</array>
<key>EnvironmentVariables</key><dict>${Object.entries(env)
        .map(([key, value]) => `<key>${key}</key><string>${value}</string>`)
        .join('')}</dict>
<key>WorkingDirectory</key><string>${nodeDir}</string>
${keys}<key>StandardOutPath</key><string>${path.join(fixture.cwd, 'daemon.log')}</string>
<key>StandardErrorPath</key><string>${path.join(fixture.cwd, 'daemon.log')}</string>
</dict></plist>
`,
    );
    // A cold tsx start of the daemon on a busy host outlasts the fixture's 12 s `until`.
    const daemon = async (notPid?: number) => {
      for (const deadline = Date.now() + 60_000; Date.now() < deadline; await sleep(100)) {
        if (!existsSync(stateFile)) continue;
        const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { pid: number; port: number };
        if (state.pid !== notPid) return state;
      }
      throw new Error(`the daemon did not start within 60 s; see ${stateFile}`);
    };
    await mustExec('launchctl', ['bootstrap', domain, plist]);
    const first = await daemon();
    const route = (port: number, method: string, params: Record<string, unknown>) =>
      call(port, '/route', { method, params });
    const sessionState = async (port: number, id: string) =>
      (
        (await route(port, 'native.session.list', {})) as {
          sessions: Array<{ id: string; state: string }>;
        }
      ).sessions.find((session) => session.id === id)?.state;

    const { session } = (await route(first.port, 'native.session.create', {
      runner: 'codex',
      cwd: fixture.cwd,
    })) as { session: { id: string } };
    await route(first.port, 'native.session.send', {
      sessionId: session.id,
      commandId: 'turn',
      text: 'first',
    });
    // The turn runs and waits for the fixture to finish it: the host is busy across the restart.
    await until(() => existsSync(path.join(fixture.cwd, '.turn-ready')));
    assert.notEqual(await sessionState(first.port, session.id), 'idle');
    const hostFile = path.join(hostRoot, 'host.json');
    const host = JSON.parse(readFileSync(hostFile, 'utf8')) as Record<string, unknown>;
    const stack = (await exec('pgrep', ['-f', hostRoot])).stdout
      .split('\n')
      .filter(Boolean)
      .map(Number);
    assert.ok(stack.includes(host.pid as number), 'the supervisor runs under the fixture home');
    assert.ok(stack.length >= 2, `supervisor and host.js run: ${stack.join(', ')}`);
    // As after a deploy of a newer runtime: the running host now reports an older one.
    writeFileSync(
      hostFile,
      JSON.stringify({ ...host, runtimeVersion: '0.0.0', protocolVersion: 0 }),
    );

    await mustExec('launchctl', ['kickstart', '-k', `${domain}/${label}`]);
    const second = await daemon(first.pid);
    assert.equal(alive(first.pid), false, 'the previous daemon exited');
    for (const pid of stack)
      assert.ok(alive(pid), `native host process ${pid} survived the reload`);
    const restarted = (await call(second.port, '/state')) as {
      drainArmed: boolean;
      host: Record<string, unknown>;
    };
    assert.deepEqual(restarted.host, {
      nativeHostSkew: true,
      nativeHostRuntimeVersion: '0.0.0',
      nativeHostRuntimeBuild: host.runtimeBuild,
      nativeHostEvalCapsuleVersion: host.evalCapsuleVersion,
      // Eval trials run in an isolated eval host and are not blocked by a skewed primary chat host.
      nativeHostEvalCapsuleIncompatible: false,
    });
    assert.equal(restarted.drainArmed, true, 'the new daemon waits for idle to refresh the host');

    await fixture.completeTurn();
    await until(async () => (await sessionState(second.port, session.id)) === 'idle');
    assert.equal(
      (JSON.parse(readFileSync(hostFile, 'utf8')) as { pid: number }).pid,
      host.pid,
      'the turn finished on the host that started it',
    );

    await until(() => {
      if (!existsSync(hostFile)) return false;
      const next = JSON.parse(readFileSync(hostFile, 'utf8')) as {
        pid: number;
        runtimeVersion?: string;
      };
      return next.pid !== host.pid && next.runtimeVersion === RUNTIME_VERSION;
    });
    const refreshed = (await call(second.port, '/state')) as {
      host: unknown;
      hostPushes: unknown[];
    };
    assert.deepEqual(refreshed.host, {});
    // The gateway hears the refresh without a reconnect: the daemon pushes the cleared state.
    await until(async () => {
      const { hostPushes } = (await call(second.port, '/state')) as { hostPushes: unknown[] };
      return JSON.stringify(hostPushes.at(-1)) === '{}';
    });
  },
);
