import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { credentialStorePath, loadCredentialStore } from './credential-store.js';
import { CredentialStoreRefusalError, withCredentialLock } from './credential-store-lock.js';

const DEAD_PID = '2147483647\n';
const WRITERS = 6;
const WRITES_PER_WRITER = 40;

// Each write adds one principal in its own locked read-modify-write. A refusal is retried:
// it reports contention, and only a write that was accepted and then vanished is lost.
const WRITER_SOURCE = `
const { existsSync, renameSync, writeFileSync } = await import('node:fs');
const { join } = await import('node:path');
const { CredentialStoreRefusalError, withCredentialStoreLock } = await import(process.env.LOCK_MODULE);
const { saveCredentialStore } = await import(process.env.STORE_MODULE);
const home = process.env.WRITER_HOME;
const env = { FARMSLOT_HOME: home };
const lockPath = join(home, 'credentials.lock');
writeFileSync(join(home, process.env.WRITER_NAME + '.ready'), '');
const pause = new Int32Array(new SharedArrayBuffer(4));
while (!existsSync(join(home, 'go'))) Atomics.wait(pause, 0, 0, 1);
for (let index = 0; index < Number(process.env.WRITER_COUNT); index += 1) {
  const id = process.env.WRITER_NAME + '-' + index;
  for (;;) {
    try {
      withCredentialStoreLock((store) => {
        const next = {
          ...store,
          principals: [...store.principals, { id, subject: { type: 'person', displayName: id }, roles: [] }],
        };
        if (process.env.WRITER_CRASHES !== '1') return { next, result: undefined };
        // Leave what a holder killed right after its write leaves: a dead pid in the lock.
        saveCredentialStore(next, join(home, 'credentials.json'));
        const dead = join(home, process.env.WRITER_NAME + '.dead');
        writeFileSync(dead, ${JSON.stringify(DEAD_PID)});
        renameSync(dead, lockPath);
        return { next: store, result: undefined };
      }, { env });
      break;
    } catch (error) {
      if (!(error instanceof CredentialStoreRefusalError)) throw error;
    }
  }
}
`;

function tempHome(t: { after(fn: () => void): void }): string {
  const home = mkdtempSync(join(tmpdir(), 'credential-lock-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

async function runWriters(
  t: { after(fn: () => void): void },
  home: string,
  crashes: boolean,
): Promise<void> {
  const names = Array.from({ length: WRITERS }, (_, index) => `writer-${index}`);
  const children = names.map((name) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', WRITER_SOURCE],
      {
        env: {
          ...process.env,
          LOCK_MODULE: new URL('./credential-store-lock.ts', import.meta.url).href,
          STORE_MODULE: new URL('./credential-store.ts', import.meta.url).href,
          WRITER_HOME: home,
          WRITER_NAME: name,
          WRITER_COUNT: String(WRITES_PER_WRITER),
          WRITER_CRASHES: crashes ? '1' : '0',
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    t.after(() => {
      child.kill('SIGKILL');
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    return once(child, 'close').then(([code]) => assert.equal(code, 0, stderr));
  });
  const finished = Promise.all(children);
  const polling = new AbortController();
  const ready = async () => {
    while (!names.every((name) => existsSync(join(home, `${name}.ready`))))
      await delay(5, undefined, { signal: polling.signal });
  };
  // A writer that dies before it is ready fails the test, and must also stop the polling.
  await Promise.race([ready(), finished]).finally(() => polling.abort());
  writeFileSync(join(home, 'go'), '');
  await finished;
}

function assertEveryWriteKept(home: string): void {
  const kept = new Set(
    loadCredentialStore(credentialStorePath({ FARMSLOT_HOME: home })).principals.map(
      (principal) => principal.id,
    ),
  );
  const lost = Array.from({ length: WRITERS }, (_, writer) =>
    Array.from({ length: WRITES_PER_WRITER }, (_, index) => `writer-${writer}-${index}`),
  )
    .flat()
    .filter((id) => !kept.has(id));
  assert.deepEqual(lost, [], `${lost.length} accepted writes were lost`);
}

test('concurrent processes never lose a write', { timeout: 60_000 }, async (t) => {
  const home = tempHome(t);
  await runWriters(t, home, false);
  assertEveryWriteKept(home);
  assert.deepEqual(
    readdirSync(home).filter((name) => name.startsWith('credentials.lock')),
    [],
  );
});

test(
  'concurrent processes never lose a write while reclaiming dead locks',
  { timeout: 60_000 },
  async (t) => {
    const home = tempHome(t);
    await runWriters(t, home, true);
    assertEveryWriteKept(home);
  },
);

test('a crash while reclaiming does not block later writers', (t) => {
  const home = tempHome(t);
  const lockPath = join(home, 'credentials.lock');
  writeFileSync(lockPath, DEAD_PID);
  writeFileSync(`${lockPath}.reclaim`, DEAD_PID);
  assert.equal(
    withCredentialLock(() => 'ran', { FARMSLOT_HOME: home }),
    'ran',
  );
  assert.deepEqual(readdirSync(home), []);
});

test('a dead lock is left alone while another live process is reclaiming it', (t) => {
  const home = tempHome(t);
  const lockPath = join(home, 'credentials.lock');
  writeFileSync(lockPath, DEAD_PID);
  writeFileSync(`${lockPath}.reclaim`, `${process.pid}\n`);
  assert.throws(
    () => withCredentialLock(() => undefined, { FARMSLOT_HOME: home }),
    CredentialStoreRefusalError,
  );
  assert.equal(readFileSync(lockPath, 'utf8'), DEAD_PID);
});

test('an empty lock is held while fresh and reclaimed once old', (t) => {
  const home = tempHome(t);
  const lockPath = join(home, 'credentials.lock');
  const env = { FARMSLOT_HOME: home };
  // A future mtime keeps the file fresh for the whole retry window.
  const future = new Date(Date.now() + 60_000);
  writeFileSync(lockPath, '');
  utimesSync(lockPath, future, future);
  assert.throws(() => withCredentialLock(() => undefined, env), CredentialStoreRefusalError);
  const past = new Date(Date.now() - 60_000);
  utimesSync(lockPath, past, past);
  assert.equal(
    withCredentialLock(() => 'ran', env),
    'ran',
  );
});
