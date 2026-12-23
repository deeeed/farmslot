// A second machine for the proofs that switch between two: its pool and its node daemon.
import { spawn } from 'node:child_process';
import { closeSync, openSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { base, output, source, temporary, until, url } from './sessions-proof-stack.mjs';

export const OTHER = 'proof-b';

/** Call before `runProof`: the gateway reads its pools at start. Terminals attach only on `localhost`. */
export const addSecondPool = (slots, host = 'proof-b.invalid') =>
  writeFileSync(
    path.join(temporary, 'pool', 'proof-b.json'),
    JSON.stringify({ machine: OTHER, host, slots }),
  );

/** A second node daemon, registered with its own credential, on the same private tmux server. */
async function startOther(call) {
  const { principal } = await call('principal.create', {
    subject: {
      type: 'node',
      displayName: `node-${OTHER}`,
      machine: OTHER,
      nativeOwnerPrincipalId: 'test-automation',
    },
    roles: [],
  });
  const { secret } = await call('credential.issue', {
    principalId: principal.id,
    displayName: OTHER,
  });
  const fd = openSync(path.join(output, 'node-b.log'), 'w');
  const child = spawn(process.execPath, ['--import', 'tsx', 'services/node/src/index.ts'], {
    cwd: source,
    env: {
      ...base,
      FARMSLOT_HOME: path.join(temporary, 'node-b-home'),
      FARMSLOT_POOL_DIR: path.join(temporary, 'pool'),
      // Under the first node's folder, which the stack also stops by path.
      FARMSLOT_NATIVE_STATE_DIR: path.join(temporary, 'node-native', 'b'),
      FARMSLOT_NODE_TOKEN: secret,
      FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
      SCREEN_CONTROL_SOCKET: path.join(temporary, 'screen-b.sock'),
      GATEWAY_URL: url,
      MACHINE_NAME: OTHER,
      TSX_TSCONFIG_PATH: path.join(source, 'services/node/tsconfig.json'),
    },
    stdio: ['ignore', fd, fd],
  });
  closeSync(fd);
  return child;
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, delay(5_000)]);
  if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
}

/** Runs `steps` while the second node is connected. */
export async function withSecondNode(call, steps) {
  const other = await startOther(call);
  try {
    await until(async () => (await call('nodes.list', {})).nodes.length === 2, 'two nodes', 60_000);
    return await steps();
  } finally {
    await stop(other);
  }
}
