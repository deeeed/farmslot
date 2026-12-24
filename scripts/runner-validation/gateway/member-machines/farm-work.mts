// What a member's machine must never get: farm work, reviews, or a connection over SSH.
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { type DispatchCandidatesResult, isRecord, Methods } from '@farmslot/protocol';

import type { GatewayConnection } from '../../../../packages/cli/src/gateway-client.js';

import { env, farm, pass, source, stop, until } from '../github-identity/stack.mjs';

import {
  CAM,
  MACHINE,
  laptop,
  poolFile,
  sshStarts,
  startLaptopNode,
  enrolled,
} from './machines.mjs';

export async function proveNoFarmWork(
  admin: GatewayConnection,
  pool: { slots: object[] },
  gatewayEnv: NodeJS.ProcessEnv,
  laptopNode: ChildProcess,
): Promise<ChildProcess> {
  // ── Farm work ──
  const slotId = `${MACHINE}-1`;
  const attempt = (method: string, params: unknown) =>
    admin.call(method, params).then(
      (value) => `accepted ${JSON.stringify(value)}`,
      (error: unknown) => `${isRecord(error) ? error.code : ''}: ${String(error)}`,
    );
  const farmWork = {
    claim: await attempt(Methods.SLOT_CLAIM_MANUAL, { slotId }),
    enable: await attempt(Methods.CONFIG_SLOT_UPDATE, { slotId, update: { enabled: true } }),
    replacePool: await attempt(Methods.CONFIG_POOL_UPDATE, {
      machine: MACHINE,
      content: JSON.stringify({ ...pool, registration: undefined, host: 'laptop.local' }),
    }),
  };
  const { candidates } = await admin.call<DispatchCandidatesResult>(Methods.DISPATCH_CANDIDATES, {
    project: 'app',
    flowType: 'dev',
  });
  assert.deepEqual(
    candidates.map((candidate) => candidate.slotId),
    ['opbox-1'],
    'dispatch offers the operator slot and not the member one',
  );
  // Even an edit on the gateway's own disk opens neither SSH, reviews nor the slot.
  fs.writeFileSync(
    poolFile(MACHINE),
    JSON.stringify({
      ...pool,
      host: 'laptop.example',
      ssh_user: 'cam',
      env: {},
      review_workspaces: { max_concurrent: 4 },
      slots: pool.slots.map((slot: object) => ({ ...slot, enabled: true, mode: 'dispatch' })),
    }),
  );
  const inGateway = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      path.join(source, 'scripts/runner-validation/fixtures/registered-machine-gates.mts'),
      MACHINE,
    ],
    {
      cwd: source,
      encoding: 'utf8',
      env: {
        ...env,
        ...gatewayEnv,
        TSX_TSCONFIG_PATH: path.join(source, 'services/gateway/tsconfig.json'),
      },
    },
  );
  const gates: Record<string, string> = JSON.parse(inGateway.trim().split('\n').at(-1) ?? '');
  fs.writeFileSync(poolFile(MACHINE), JSON.stringify(pool, null, 2));
  console.log(JSON.stringify({ farmWork, gates }, null, 2));
  assert.match(farmWork.claim, /MACHINE_OWNER_ONLY|member's own machine|disabled/iu);
  assert.match(farmWork.enable, /MACHINE_OWNER_ONLY/u);
  assert.match(farmWork.replacePool, /MACHINE_OWNER_ONLY/u);
  assert.equal(gates.refreshedMode, 'disabled', 'a refresh reads the edited slot as disabled');
  assert.match(gates.refreshedHost, /\.link-only\.invalid$/u);
  const refusing = ['claim', 'pickedSlot', 'pickedStaleSlot', 'validateSlot', 'validateStaleSlot'];
  for (const gate of [...refusing, 'review'])
    assert.match(gates[gate], /member's own machine/u, gate);
  for (const gate of ['ssh', 'terminal']) assert.match(gates[gate], /never over SSH/u, gate);
  pass('5 farm work aimed at the machine is refused', { ...farmWork, ...gates });

  // ── SSH ──
  const runScript = ([script, ...args]: string[]) =>
    spawnSync('bash', [path.join(source, 'scripts', script), ...args], {
      cwd: source,
      encoding: 'utf8',
      env: { ...env, ...gatewayEnv },
      timeout: 60_000,
    });
  const touch = async () => {
    await attempt(Methods.FLEET_REFRESH, {});
    await attempt(Methods.SLOT_REFRESH, { slotId });
    await attempt(Methods.SLOT_CHECK, { slotId });
    await attempt(Methods.SLOT_SHOW, { slotId });
    await attempt(Methods.SLOT_PREPARE, { slotId });
    await attempt(Methods.TERMINAL_SNAPSHOT, { slotId });
    await attempt(Methods.TERMINAL_SUBSCRIBE, { slotId, interactive: true, cols: 80, rows: 24 });
    await attempt(Methods.TMUX_LIST, { machine: MACHINE });
    assert.match(await attempt(Methods.NODE_DEPLOY, { machine: MACHINE }), /MACHINE_OWNER_ONLY/u);
    const scripts: Array<[args: string[], refusal: RegExp]> = [
      [
        ['post-review.sh', '--pr', '1', '--repo', 'a/b', '--commit-id', 'a'.repeat(40)].concat([
          ...['--slot', slotId, '--task-dir', '.task/x', '--dry-run'],
        ]),
        /never connects to it over SSH/u,
      ],
      [['sync-fixtures.sh', '--slot', slotId], /never connects to it over SSH/u],
      [['deploy-node.sh', MACHINE], /is a member's own machine/u],
    ];
    for (const [args, refused] of scripts)
      assert.match(runScript(args).stderr, refused, `${args[0]} refuses the machine`);
    const audit = runScript(['audit-remote-path.sh']).stdout;
    assert.ok(audit.includes('opbox') && !audit.includes(MACHINE), audit);
    await attempt(Methods.SLOT_REFRESH, { slotId: 'opbox-1' });
    await attempt(Methods.SLOT_CHECK, { slotId: 'opbox-1' });
    const before = sshStarts().length;
    const terminal = { slotId: 'opbox-1', interactive: true, cols: 80, rows: 24 };
    await attempt(Methods.TERMINAL_SUBSCRIBE, terminal);
    // Only the terminal is still running, so the next SSH start is its own.
    await until(() => sshStarts().length > before, 'the SSH start of the operator terminal');
  };
  await touch();
  await stop(laptopNode);
  await until(async () => !(await enrolled(admin, MACHINE))?.online, 'the laptop is offline');
  await touch();
  const starts = sshStarts();
  assert.ok(
    starts.some((line) => line.includes('opbox.invalid')),
    'the log sees SSH to an operator machine',
  );
  assert.deepEqual(
    starts.filter((line) => line.includes(MACHINE) || line.includes('link-only')),
    [],
  );
  pass('2 no SSH process starts for the registered node, online or offline', {
    operatorMachineStarts: starts.length,
    registeredMachineStarts: 0,
  });
  const returned = startLaptopNode(`gh-${CAM}`);
  await until(async () => (await enrolled(admin, MACHINE))?.online, 'the laptop returns');
  return returned;
}
