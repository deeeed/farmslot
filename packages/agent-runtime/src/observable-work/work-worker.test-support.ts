// One writer process for the race and crash tests: waits at a gate, makes one call, reports it.
import { readFileSync, renameSync } from 'node:fs';

import { ObservableWorkError } from './errors.js';
import { type PublishIo, syncDirectory } from './files.js';
import { putWorkUnit, replyToWorkUnit, resolveWorkUnit, type WorkStoreOptions } from './store.js';
import type { WorkerCall } from './work.test-support.js';

const call = JSON.parse(process.argv[2]!) as WorkerCall;

function die(): void {
  process.kill(process.pid, 'SIGKILL');
  // The signal is delivered asynchronously; do nothing else before it lands.
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
}

const io: Partial<PublishIo> = {
  rename(from, to) {
    if (call.dieAt === 'before-rename') die();
    renameSync(from, to);
    if (call.dieAt === 'after-rename') die();
  },
  syncDirectory(directory) {
    syncDirectory(directory);
    if (call.dieAt === 'before-acknowledgement') die();
  },
};
const options: WorkStoreOptions = {
  root: call.root,
  lockTimeoutMs: 20_000,
  lockStrategy: call.strategy,
  ...(call.dieAt ? { io } : {}),
};

process.stdout.write('ready\n');
readFileSync(0);
let result: { exitCode: number; seq?: number };
try {
  const { id, seq, value } = call;
  const snapshot =
    call.verb === 'put'
      ? putWorkUnit(id, seq, { note: value }, options)
      : call.verb === 'reply'
        ? replyToWorkUnit(id, seq, value, options)
        : resolveWorkUnit(id, seq, 'withdraw', 'running', options);
  result = { exitCode: 0, seq: snapshot.seq };
} catch (error) {
  if (!(error instanceof ObservableWorkError)) throw error;
  result = { exitCode: error.exitCode };
}
process.stdout.write(`${JSON.stringify(result)}\n`);
