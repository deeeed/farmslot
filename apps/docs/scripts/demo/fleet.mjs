// The Fleet page with a second machine: a real second node, named by MINI, beside the demo's own.
// Runs last, because it replaces the pool the other captures use.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  base,
  env,
  open,
  source,
  temporary,
} from '../../../command-center/scripts/lib/sessions-proof-stack.mjs';

import { FLEET, MACHINE, MINI, PROJECT } from './story.mjs';
import { demos, resize } from './web.mjs';

const at = (...parts) => path.join(temporary, ...parts);

function writePool(machine, file) {
  const slots = FLEET[machine].map(({ id, platform, branch }) => {
    const repo = `/Users/Shared/dev/${id}`;
    execFileSync('git', ['clone', '-q', `/Users/Shared/dev/${PROJECT}`, repo], { env: base });
    execFileSync('git', ['checkout', '-q', '-B', branch], { cwd: repo, env: base });
    return { id, platform, repo, session: id, project: PROJECT };
  });
  const pool = { machine, host: 'localhost', platform: 'ios', project: PROJECT, slots };
  writeFileSync(at('pool', file), JSON.stringify(pool));
}

function startMini() {
  const token = readFileSync(at('mini.secret'), 'utf8').trim(); // Issued by seed.mts.
  mkdirSync(at('mini'), { recursive: true });
  return spawn(process.execPath, ['--import', 'tsx', 'services/node/src/index.ts'], {
    cwd: source,
    stdio: 'ignore',
    env: {
      ...base,
      DEMO_MACHINE: MINI,
      MACHINE_NAME: MINI,
      FARMSLOT_HOME: at('mini', 'home'),
      FARMSLOT_POOL_DIR: at('pool'),
      FARMSLOT_NATIVE_STATE_DIR: at('mini', 'native'),
      FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
      FARMSLOT_NODE_TOKEN: token,
      SCREEN_CONTROL_SOCKET: at('mini', 'screen.sock'),
      GATEWAY_URL: `ws://127.0.0.1:${env.GATEWAY_PORT}`,
      TSX_TSCONFIG_PATH: path.join(source, 'services/node/tsconfig.json'),
    },
  });
}

export async function capture({ page, drive, call, until, log }) {
  writePool(MACHINE, 'proof.json');
  writePool(MINI, 'mini.json');
  const mini = startMini();
  try {
    await until(
      async () => (await call('nodes.list', {})).nodes.some((node) => node.machine === MINI),
      `${MINI} connected`,
      60_000,
    );
    await delay(2000);
    const { fleet } = await call('fleet.refresh', {});
    log(
      'slots',
      JSON.stringify(
        fleet.slots.map((s) => [s.slot, s.machine, s.lifecycle, s.phase, s.current_flow_type]),
      ),
    );
    await resize(page, 1440, 620);
    await open({ page }, '#fleet');
    await until(
      () =>
        drive.read(
          'return all.filter(e=>!e.children.length&&shown(e)&&/^MEM$/.test(e.textContent.trim())).length===2',
        ),
      'metrics of both machines',
      75_000,
    );
    await delay(1000);
    // The two machines alone, then their left half up close.
    for (const [name, width, scale] of [
      ['fleet', 1392, 1],
      ['close-fleet', 690, 2],
    ]) {
      const { data } = await page.session.call('Page.captureScreenshot', {
        format: 'png',
        clip: { x: 48, y: 176, width, height: 368, scale },
      });
      writeFileSync(path.join(demos, `${name}.png`), Buffer.from(data, 'base64'));
      log('still', name);
    }
  } finally {
    mini.kill('SIGTERM');
  }
}
