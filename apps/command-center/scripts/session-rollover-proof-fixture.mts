// Seeds the private gateway of prove-session-rollover.mjs before it boots: two lanes under the lead
// that closed days ago, as the journals their host left behind.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  makeInfo,
  makeState,
  writeJournal,
} from '../../../packages/agent-runtime/src/native/manager/session-state.test-support.js';

const LEAD = '11111111-1111-4111-8111-111111111111';
const DAY = 24 * 60 * 60 * 1000;
const owner = 'test-automation';

const native = process.env.FARMSLOT_NATIVE_STATE_DIR!;
const root = path.join(native, 'sessions');
for (const dir of [native, root]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const state = makeState(root);
[2, 9].forEach((days, index) => {
  const label = `old-lane-${index + 1}`;
  writeJournal(
    state,
    makeInfo(`2222222${index}-2222-4222-8222-222222222222`, {
      ownerPrincipalId: owner,
      accountContextId: `native-local:${owner}`,
      name: label,
      state: 'closed',
      closedAt: new Date(Date.now() - days * DAY).toISOString(),
      hierarchy: { parentSessionId: LEAD, parentExecutionNodeId: 'local', laneLabel: label },
    }),
    1,
  );
});
writeFileSync(process.argv[2]!, JSON.stringify({ lead: LEAD }));
