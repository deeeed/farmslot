// Live proof that a CLI call a native session starts inside tmux keeps the session's principal. An
// isolated gateway and a private tmux server; the machine's default home (~/.farmslot) is signed in
// as a person, and the session runs as the automation service from ~/.farmslot-dev.
//
// Run: TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx \
//   scripts/runner-validation/gateway/tmux-session-principal.mts [evidence-dir]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  NativeSessionInfo,
  SlotReleaseManualResult,
} from '../../../packages/protocol/src/index.js';
import {
  cleanupOnExit,
  type IsolatedStackParts,
  poll,
  startIsolatedStack,
  startReaper,
  stopProcess,
  writeJson,
} from '../lib/isolated-stack.mjs';
import {
  leadDrivenGatewayEnv,
  proofEnv,
  proofFailure,
  proofTmuxServer,
  writeLeadDrivenFixture,
} from '../lib/lead-driven-fixture.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const evidence = path.resolve(root, process.argv[2] ?? `temp/tmux-session-principal/${Date.now()}`);
await mkdir(evidence, { recursive: true });
const fixture = await realpath(await mkdtemp(path.join(tmpdir(), 'farmslot-tmux-principal-')));
const tmuxDir = await mkdtemp('/tmp/tsp-');
const runnerLog = path.join(evidence, 'runner.jsonl');
const statusFile = path.join(fixture, 'status', 'farm-status.json');
const claudeHome = path.join(fixture, 'claude');
const runner = path.join(fixture, 'bin', 'claude');
const env = proofEnv({ tmuxDir, claudeHome, runnerLog, runner });
const tmuxServer = proofTmuxServer(tmuxDir);
const reaper = startReaper();
reaper.command(tmuxServer.stopArgv, { PATH: process.env.PATH });
reaper.path(fixture);
reaper.path(tmuxDir);
const parts: IsolatedStackParts = {};
let token = '';
const cleanupErrors: unknown[] = [];
const cleanup = cleanupOnExit(async () => {
  const attempt = (step: () => Promise<unknown>) =>
    step().catch((error: unknown) => cleanupErrors.push(error));
  parts.connection?.close();
  await attempt(() => stopProcess(parts.gateway));
  await attempt(tmuxServer.stop);
  await attempt(() => rm(fixture, { recursive: true, force: true }));
  await attempt(() => rm(tmuxDir, { recursive: true, force: true }));
  reaper.done();
});

const started = Date.now();
const note = (step: string) =>
  process.stderr.write(`${((Date.now() - started) / 1000).toFixed(1)}s ${step}\n`);
const proven: Record<string, unknown> = {};
let failure: unknown;
try {
  const slot = 'proof-1';
  const remote = path.join(fixture, 'remote.git');
  const slots = [slot];
  env.FARMSLOT_CLI = await writeLeadDrivenFixture({
    ...{ root, fixture, runner, runnerLog, claudeHome, remote, statusFile, slots },
  });
  // The native host keeps its state in the home, as a deployed node does.
  const { FARMSLOT_NATIVE_STATE_DIR: _moved, ...gatewayEnv } = leadDrivenGatewayEnv(
    fixture,
    statusFile,
  );
  const stack = await startIsolatedStack(
    { root, evidence, env, fixture, reaper, gatewayEnv },
    parts,
  );
  token = stack.token;
  const url = `ws://127.0.0.1:${stack.port}`;

  note('gateway up');

  const userHome = path.join(fixture, 'user');
  const sessionHome = path.join(userHome, '.farmslot-dev');
  await mkdir(userHome);
  await symlink(path.join(fixture, 'home'), sessionHome);
  const cliEnv: NodeJS.ProcessEnv = {
    ...env,
    HOME: userHome,
    TSX_TSCONFIG_PATH: path.join(root, 'packages/cli/tsconfig.json'),
  };
  const cliArgv = ['--import', 'tsx', path.join(root, 'packages/cli/src/entry.ts')];

  const { principal: person } = await stack.connection.call<{ principal: { id: string } }>(
    'principal.create',
    {
      subject: { type: 'person', displayName: 'operator' },
      roles: [{ role: 'admin', scope: { kind: 'global' } }],
    },
  );
  const issued = await stack.connection.call<{ secret: string }>('credential.issue', {
    principalId: person.id,
    displayName: 'operator-cli',
  });
  await writeJson(path.join(userHome, '.farmslot', 'gateways.json'), {
    active: 'personal',
    gateways: { personal: { url } },
  });
  // A person signs in with a device session, which only `login` makes.
  execFileSync(process.execPath, [...cliArgv, 'login', 'personal', '--token', issued.secret], {
    cwd: root,
    env: cliEnv,
    stdio: 'pipe',
  });
  note('person signed in to ~/.farmslot');

  const { session } = await stack.connection.call<{ session: NativeSessionInfo }>(
    'native.session.create',
    { executionNodeId: 'local', runner: 'claude', name: 'Lane', cwd: fixture },
  );
  note('session started');

  // The tmux server belongs to the human: it knows nothing of the session.
  execFileSync('tmux', ['new-session', '-d', '-s', 'human', 'sleep 600'], { env: cliEnv });
  let calls = 0;
  /** One CLI call in a new tmux session given only `passed`, as a helper script launches it. */
  const inTmux = async (passed: Record<string, string>, argv: string[]) => {
    const name = `call-${++calls}`;
    const script = path.join(fixture, `${name}.sh`);
    const out = path.join(fixture, `${name}.json`);
    const quoted = [process.execPath, ...cliArgv, '--json', ...argv]
      .map((part) => `'${part.replaceAll("'", `'\\''`)}'`)
      .join(' ');
    await writeFile(
      script,
      `cd '${root}'\n${quoted} > '${out}.part' 2>&1\nmv '${out}.part' '${out}'\n`,
    );
    const flags = Object.entries(passed).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
    execFileSync('tmux', ['new-session', '-d', '-s', name, ...flags, `sh '${script}'`], {
      env: cliEnv,
    });
    const text = await poll(
      `${name} in tmux`,
      async () => (existsSync(out) ? await readFile(out, 'utf8') : undefined),
      90_000,
      100,
    );
    return JSON.parse(text);
  };
  const connectedAs = (reply: any): string => {
    assert.equal(reply.profiles?.[0]?.state, 'authenticated', JSON.stringify(reply));
    return reply.profiles[0].principal.id;
  };
  const whoami = ['auth', 'status'];
  const identity = {
    FARMSLOT_NATIVE_SESSION_ID: session.id,
    FARMSLOT_NATIVE_EXECUTION_NODE_ID: session.executionNodeId,
    FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
  };

  // Loop 6 claimed slots from tmux: the claim was recorded under the person, so the session could
  // not release it.
  const claim = { slotId: slot, sessionId: 'loop-claim', executionNodeId: session.executionNodeId };
  const [human, lane, bareId, explicit, unknown, unknownStatus, claimed] = await Promise.all([
    inTmux({}, whoami),
    inTmux(identity, whoami),
    inTmux({ FARMSLOT_NATIVE_SESSION_ID: session.id }, whoami),
    inTmux({ ...identity, FARMSLOT_HOME: sessionHome }, whoami),
    inTmux({ ...identity, FARMSLOT_NATIVE_SESSION_ID: 'not-recorded-here' }, [
      'rpc',
      'fleet.status',
    ]),
    inTmux({ FARMSLOT_NATIVE_SESSION_ID: 'not-recorded-here' }, whoami),
    inTmux(identity, ['rpc', 'slot.claimManual', JSON.stringify(claim)]),
  ]);
  const replies = { human, lane, bareId, explicit, unknown, unknownStatus, claimed };
  await writeJson(path.join(evidence, 'replies.json'), replies);
  note('tmux calls answered');
  proven.humanShell = connectedAs(human);
  assert.equal(proven.humanShell, person.id);
  proven.laneWithoutHome = connectedAs(lane);
  assert.equal(proven.laneWithoutHome, 'test-automation');
  proven.laneSessionIdOnly = connectedAs(bareId);
  assert.equal(proven.laneSessionIdOnly, 'test-automation');
  proven.laneWithHome = connectedAs(explicit);
  assert.equal(proven.laneWithHome, 'test-automation');
  // A session no home records is refused before any credential is sent.
  assert.notEqual(unknown.status, 'ok');
  assert.match(JSON.stringify(unknown), /FARMSLOT_HOME is missing in native session/);
  assert.match(JSON.stringify(unknownStatus), /FARMSLOT_HOME is missing in native session/);
  proven.unrecordedSession = 'refused';

  assert.equal(claimed.reservation?.principalId, 'test-automation', JSON.stringify(claimed));
  proven.claimPrincipal = claimed.reservation.principalId;
  const released = await stack.connection.call<SlotReleaseManualResult>('slot.releaseManual', {
    slotId: slot,
    expectedSessionId: 'loop-claim',
  });
  assert.equal(released.released, true, JSON.stringify(released));
  proven.releasedByLane = true;
} catch (error) {
  failure = await proofFailure(error, path.join(evidence, 'gateway.log'), token);
}
await cleanup();
if (failure) throw failure;
if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'Cleanup failed');
await writeJson(path.join(evidence, 'result.json'), proven);
console.log(JSON.stringify({ evidence, ...proven }, null, 2));
