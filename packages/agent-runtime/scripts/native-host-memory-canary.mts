// Real native host memory canary: a home with a live long orchestrator-sized session, a settled
// long session and many small settled ones; starts a real supervisor and host, pages old history,
// follows the settled long turn once it is dormant, and samples the host's RSS. Usage: node --import tsx <this> [journalMiB=400]
import { execFileSync } from 'node:child_process';
import fs, {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// CANARY_RUNTIME=dist runs the built host, as installed; otherwise the source host under TSX.
const runtime = process.env.CANARY_RUNTIME === 'dist' ? '../dist' : '../src';
const { NativeSessionClient } = (await import(
  `${runtime}/native/client.js`
)) as typeof import('../src/native/client.js');
const { readJson } = (await import(
  `${runtime}/native/storage.js`
)) as typeof import('../src/native/storage.js');

const targetBytes = Number(process.argv[2] ?? 400) * 1024 * 1024;
const home = mkdtempSync(join(tmpdir(), 'native-memory-canary-'));
const root = join(home, 'state');
const sessions = join(root, 'sessions');
mkdirSync(sessions, { recursive: true, mode: 0o700 });

const catalog = Array.from({ length: 120 }, (_, index) => ({
  name: `skill-${index}`,
  description: 'Skill description '.repeat(8),
  source: 'runner',
}));

function info(id: string, state: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    generation: 'gen-1',
    hostPid: 999_999,
    runner: 'codex',
    nativeSessionId: `native-${id}`,
    nativeSessionHasInput: true,
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'account',
    cwd: home,
    executable: '/bin/false',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state,
    availableCommands: catalog,
    capabilities: { modes: ['default'], streaming: true, tools: true, resume: true },
    ...extra,
  };
}

const compact = ({ availableCommands: _unchanged, ...rest }: ReturnType<typeof info>) => rest;

/** Write a journal shaped like a long orchestrator session until it reaches `bytes`. */
function writeJournal(id: string, state: string, bytes: number, extra = {}): number {
  const fd = openSync(join(sessions, `${id}.journal`), 'w', 0o600);
  let written = 0;
  let sequence = 0;
  const line = (entry: unknown) => {
    const text = `${JSON.stringify(entry)}\n`;
    written += writeSync(fd, text);
  };
  line({ info: info(id, 'running', extra), context: {} });
  const event = (type: string, fields: Record<string, unknown>) => ({
    event: {
      sessionId: id,
      generation: 'gen-1',
      sequence: ++sequence,
      at: '2026-12-17T00:00:00.000Z',
      type,
      ...fields,
    },
  });
  line(event('turn.started', { turnId: 't1' }));
  while (written < bytes) {
    const n = sequence;
    line(
      event('tool.started', {
        nativeId: `tool-${n}`,
        tool: { name: 'shell', input: 'i'.repeat(900) },
      }),
    );
    const output = 'o'.repeat(n % 40 === 0 ? 150_000 : 3_000);
    line(event('tool.completed', { nativeId: `tool-${n}`, tool: { name: 'shell', output } }));
    line(event('text.delta', { text: 'assistant text '.repeat(20) }));
    // Later snapshots leave out the unchanged catalog, as a host writes them.
    if (n % 30 === 0)
      line({ info: compact(info(id, 'running', extra)), sameAvailableCommands: true });
  }
  line(event('turn.completed', { turnId: 't1', status: 'completed' }));
  line({ info: compact(info(id, state, extra)), sameAvailableCommands: true });
  closeSync(fd);
  return sequence;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // ESRCH: the process is gone.
    return false;
  }
};

/**
 * Bytes the runtime reads for the same work, measured in this process on the same journals: the
 * dormant long turn followed page by page, and the latest info read with and without resolving
 * its command catalog.
 */
async function measureBytesScanned(): Promise<void> {
  let bytes = 0;
  const readSync = fs.readSync;
  fs.readSync = ((...args: Parameters<typeof readSync>) => {
    const read = readSync(...args);
    bytes += read;
    return read;
  }) as typeof readSync;
  syncBuiltinESMExports();
  const { NativeSessionManager } = (await import(
    `${runtime}/native/manager.js`
  )) as typeof import('../src/native/manager.js');
  const { readLastJournalInfoEntrySync } = (await import(
    `${runtime}/native/journal-tail.js`
  )) as typeof import('../src/native/journal-tail.js');
  const journal = join(sessions, 'archived.journal');
  const journalBytes = statSync(journal).size;
  const manager = new NativeSessionManager(sessions);
  const measure = (label: string, work: () => void) => {
    bytes = 0;
    const started = Date.now();
    work();
    const ratio = (bytes / journalBytes).toFixed(3);
    console.log(`${label}: ${bytes} bytes (${ratio} x journal) in ${Date.now() - started} ms`);
  };
  measure('dormant turn, every page', () => {
    for (let cursor = 0, more = true; more; ) {
      const page = manager.read('owner', 'archived', cursor, -1);
      [cursor, more] = [page.cursor, page.hasMore];
    }
  });
  measure('latest info read (default, tail only)', () => readLastJournalInfoEntrySync(journal));
  measure('info read resolving the catalog', () =>
    readLastJournalInfoEntrySync(journal, { resolveCommands: true }),
  );
  fs.readSync = readSync;
  syncBuiltinESMExports();
}

const rss = (pid: number) =>
  Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) / 1024;

const started = Date.now();
// Live: left idle by a host that stopped, so the new host replays it into its bounded window.
const longEvents = writeJournal('orchestrator', 'idle', targetBytes);
// Settled (closed, process stopped): once more recent sessions are read it is dormant again.
const archivedEvents = writeJournal('archived', 'closed', targetBytes, { processStopped: true });
const settled = Array.from({ length: 20 }, (_, index) => `settled-${index}`);
for (const id of settled) writeJournal(id, 'closed', 8 * 1024 * 1024, { processStopped: true });
const journalMiB = statSync(join(sessions, 'orchestrator.journal')).size / 1024 / 1024;
console.log(
  `live and settled journals ${journalMiB.toFixed(0)} MiB each (${longEvents} and ${archivedEvents} events), 20 settled x 8 MiB (${Date.now() - started} ms)`,
);

// CANARY_HOST_HEAP_MIB caps only the host's old space: a host that retains history dies under it.
if (process.env.CANARY_HOST_HEAP_MIB)
  process.env.NODE_OPTIONS = `--max-old-space-size=${process.env.CANARY_HOST_HEAP_MIB}`;
const client = new NativeSessionClient(root);
const samples: Record<string, number> = {};
const latencyMs: Record<string, number> = {};
let hostPid = 0;
try {
  const warmStart = Date.now();
  await client.warm();
  // host.json names the supervisor; the host is its child.
  const supervisor = readJson<{ pid: number }>(join(root, 'host.json')).pid;
  const children = execFileSync('pgrep', ['-P', String(supervisor)], { encoding: 'utf8' });
  console.log(`supervisor ${supervisor} children: ${children.trim().split('\n').join(' ')}`);
  hostPid = Math.max(...children.trim().split('\n').map(Number));
  samples.afterStartup = rss(hostPid);
  console.log(`host ${hostPid} ready in ${Date.now() - warmStart} ms`);
  // Page old history, the middle, and the tail of the long session, then read every settled
  // session; repeated, a bounded host stays flat instead of growing with each cycle.
  for (let cycle = 1; cycle <= Number(process.env.CANARY_CYCLES ?? 3); cycle++) {
    for (const after of [0, 500, Math.floor(longEvents / 2), longEvents - 400].filter(
      (after) => after >= 0 && after < longEvents,
    )) {
      const readStart = Date.now();
      const page = await client.read('owner', 'orchestrator', after, 200);
      if (page.events[0]?.sequence !== after + 1) throw new Error(`page after ${after} is wrong`);
      if (cycle <= 2) latencyMs[`cycle ${cycle}: page after ${after}`] = Date.now() - readStart;
    }
    for (const id of settled) await client.read('owner', id, 10, 50);
    // The default chat read: the latest turn of each, also of ones evicted back to dormant.
    const turnStart = Date.now();
    for (const id of ['orchestrator', 'archived', ...settled]) {
      const turn = await client.read('owner', id, 0, -1);
      if (turn.events[0]?.sequence !== 1) throw new Error(`latest turn of ${id} is wrong`);
    }
    if (cycle <= 2) latencyMs[`cycle ${cycle}: latest turn of all 22`] = Date.now() - turnStart;
    if (cycle === 1) {
      // The 20 settled reads evicted the settled long session: follow its one turn to the end,
      // a bounded page per read, as `chat read` does.
      let cursor = 0;
      let pages = 0;
      let slowest = 0;
      const followStart = Date.now();
      for (let more = true; more; pages++) {
        const pageStart = Date.now();
        const turn = await client.read('owner', 'archived', cursor, -1);
        if (turn.events[0]?.sequence !== cursor + 1) throw new Error(`dormant page ${pages} wrong`);
        slowest = Math.max(slowest, Date.now() - pageStart);
        cursor = turn.cursor;
        more = turn.hasMore;
      }
      if (cursor !== archivedEvents) throw new Error(`dormant turn ended at ${cursor}`);
      latencyMs[`dormant turn: ${pages} pages total`] = Date.now() - followStart;
      latencyMs['dormant turn: slowest page'] = slowest;
    }
    // Event-loop block: a list sent with a mid-journal page waits for the host to finish it.
    const blockStart = Date.now();
    const [, listMs] = await Promise.all([
      client.read('owner', 'orchestrator', Math.floor(longEvents / 3) + cycle, 200),
      client.list('owner').then(() => Date.now() - blockStart),
    ]);
    if (cycle <= 2) latencyMs[`cycle ${cycle}: list beside a mid-journal page`] = listMs;
    samples[`afterCycle${cycle}`] = rss(hostPid);
  }
  await new Promise((resolve) => setTimeout(resolve, 30_000));
  samples.steady = rss(hostPid);
  console.log(JSON.stringify({ rssMiB: samples, latencyMs }, null, 2));
} catch (error) {
  // The host's own log says why it stopped.
  console.log(readFileSync(join(root, 'host.log'), 'utf8').split('\n').slice(-40).join('\n'));
  throw error;
} finally {
  if (hostPid) {
    const supervisor = readJson<{ pid: number }>(join(root, 'host.json')).pid;
    // Retirement reads each journal's last info. None of these sessions recorded a runner, so
    // none gets a stop record: this times the reads, not the stop record's catalog marker.
    const stopStart = Date.now();
    process.kill(supervisor, 'SIGTERM');
    while (Date.now() - stopStart < 60_000 && alive(supervisor))
      await new Promise((resolve) => setTimeout(resolve, 50));
    console.log(`supervisor stopped in ${Date.now() - stopStart} ms`);
    await measureBytesScanned();
  }
  rmSync(home, { recursive: true, force: true });
}
