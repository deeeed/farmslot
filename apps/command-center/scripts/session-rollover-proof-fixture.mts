// Seeds the private gateway of prove-session-rollover.mjs before it boots, as the journals a host
// left behind: two lanes under the lead that closed days ago, and two Antigravity sessions 34 hours
// old with a 61 MB log and $250 spent, one with a healthy context and one nearly full.
import { appendFileSync, mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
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
const LOG_BYTES = 61 * 1024 * 1024;
const oldSession = (id: string, name: string, percent: number): string => {
  const at = new Date(Date.now() - 34 * 60 * 60 * 1000).toISOString();
  const info = makeInfo(id, {
    ownerPrincipalId: owner,
    accountContextId: `native-local:${owner}`,
    runner: 'antigravity',
    name,
    turnCount: 1,
    liveUsage: {
      sessionKey: id,
      runner: 'antigravity',
      final: false,
      available: true,
      observedAt: at,
      costUsd: 250,
    },
  });
  const file = writeJournal(state, info, 1, (sequence) => ({
    sessionId: id,
    generation: 'gen-1',
    sequence,
    at,
    type: 'turn.completed',
    status: 'completed',
    usage: { costUsd: 250, context: { used: percent * 10_000, size: 1_000_000 } },
  }));
  // An entry that records nothing, so only the size of the log changes.
  appendFileSync(file, `{${' '.repeat(LOG_BYTES - statSync(file).size - 3)}}\n`);
  // A session starts when its journal was born. macOS moves the birth time back with the mtime;
  // Linux does not, and the proof then leaves the age out.
  utimesSync(file, new Date(at), new Date(at));
  return id;
};
writeFileSync(
  process.argv[2]!,
  JSON.stringify({
    lead: LEAD,
    healthy: oldSession('33333333-3333-4333-8333-333333333333', 'old-healthy', 13),
    full: oldSession('44444444-4444-4444-8444-444444444444', 'old-full', 88),
  }),
);
