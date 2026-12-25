// A process that streams like a host: every delta it reports on stdout was appended before.
import { writeSync } from 'node:fs';

import { flushDeltasOnStop } from './delta-batch.js';
import { appendSessionEvent } from './events.js';
import { loadPersistedSessions } from './journal.js';
import { makeState } from './session-state.test-support.js';

const state = makeState(process.env.STREAM_ROOT);
loadPersistedSessions(state, () => {});
const record = state.sessions.get('live')!;
flushDeltasOnStop();
let count = 0;
setInterval(() => {
  const text = `${count++} `.padEnd(1024, '.');
  appendSessionEvent(state, record, { type: 'text.delta', text });
  writeSync(1, text);
}, 1);
