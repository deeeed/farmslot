// Seeds the private gateway of prove-sessions-workbench.mjs before it boots: three runs, and one
// shared device that its last run left quarantined. Run in the gateway's own environment.
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import {
  createRun,
  getRun,
  persistRunNow,
  updateRun,
} from '../../../services/gateway/src/runs/store.js';
import {
  acquireShared,
  sharedFixture,
} from '../../../services/gateway/src/runtime-capabilities/shared-devices/fixture.test-support.js';

const output = process.argv[2]!;
const cleanups: Array<() => unknown> = [];
const createdAt = new Date().toISOString();

async function seed(ticketOrPr: string, change: Parameters<typeof updateRun>[1]): Promise<string> {
  const { id } = createRun({ flowType: 'dev', project: 'workbench-proof', ticketOrPr });
  updateRun(id, change);
  await persistRunNow(getRun(id)!, 'workbench proof seed');
  return id;
}

const decision = await seed('PROOF-DECISION', {
  status: 'monitoring',
  decisions: [
    {
      id: 'proof-decision',
      type: 'monitor_proof',
      title: 'The worker stopped',
      description: 'Nothing changed for ten minutes. Dismiss the alert?',
      actions: [{ id: 'dismiss', label: 'Dismiss', style: 'primary' }],
      createdAt,
    },
  ],
});
const gate = await seed('PROOF-GATE', {
  status: 'human-gating',
  decisions: [
    {
      id: 'proof-gate',
      type: 'engine_proof_gate',
      title: 'Wrong app on the slot',
      description: 'The slot runs another app.',
      actions: [{ id: 'continue', label: 'Continue', style: 'primary' }],
      createdAt,
      payload: {
        kind: 'app_binding_mismatch',
        slotId: 'slot-a',
        runApp: 'wallet',
        slotApp: 'other',
        source: 'slot',
      },
    },
  ],
});
const quarantined = await seed('PROOF-DEVICE', { status: 'cancelled', completedAt: createdAt });

const fixture = await sharedFixture({ after: (fn: () => unknown) => cleanups.push(fn) });
const registry = fixture.open();
await acquireShared(registry, 'slot-a', quarantined);
fixture.device.forced.set('uninstall-app', 'fail');
await registry.release({ slotId: 'slot-a', ownerRunId: quarantined });
const { capabilityStore } = currentFarmPaths('gateway').state;
mkdirSync(path.dirname(capabilityStore), { recursive: true });
copyFileSync(fixture.storePath, capabilityStore);
for (const cleanup of cleanups) await cleanup();

writeFileSync(output, JSON.stringify({ decision, gate, quarantined }));
process.exit(0);
