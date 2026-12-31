import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

// No real PTY or tmux command runs. This selector models tmux's separate active
// window and pane: selecting an inactive window's pane does not select its window.
const scratch = mkdtempSync(path.join(os.tmpdir(), 'terminal-attach-'));
const selector = path.join(scratch, 'selector');
const stateFile = path.join(scratch, 'selection.json');
writeFileSync(
  selector,
  `#!${process.execPath}
const fs = require('node:fs');
// Any tmux before 3.2 refuses \`-T\`; this one takes it.
if (process.argv.slice(2).join(' ') === '-T sync -V')
  process.exit(process.env.TERMINAL_ATTACH_OLD_TMUX ? 1 : 0);
const state = JSON.parse(fs.readFileSync(process.env.TERMINAL_ATTACH_STATE, 'utf8'));
let commands = [[]];
for (const arg of process.argv.slice(4)) {
  if (arg === ';') commands.push([]);
  else commands.at(-1).push(arg);
}
for (const args of commands) {
  if (args[0] === 'select-window') state.window = 'reviewer';
  if (args[0] === 'select-pane') state.pane = '1';
  if (args[0] === 'attach' || args[0] === 'attach-session')
    console.log(state.window + ':' + state.pane);
}
fs.writeFileSync(process.env.TERMINAL_ATTACH_STATE, JSON.stringify(state));
`,
  { mode: 0o700 },
);
after(() => rmSync(scratch, { recursive: true, force: true }));

const tmuxCommands: string[][] = [];
const existingSessions = new Set<string>();
mock.method(childProcess, 'execFileSync', (command: string, args: string[]) => {
  if (command === 'which' && args[0] === 'tmux') return selector;
  if (command === selector) {
    tmuxCommands.push([...args]);
    if (args[0] === 'set-option') return '';
    if (args[0] === 'has-session') {
      if (existingSessions.has(args[2]!)) return '';
      throw new Error('fixture session absent');
    }
    if (args[0] === 'new-session') {
      existingSessions.add(args[3]!);
      return '';
    }
  }
  throw new Error(`Unexpected process during PTY import: ${command}`);
});
syncBuiltinESMExports();

let spawned: { command: string; args: string[] } | undefined;
const exits: Array<() => void> = [];
let kills = 0;
mock.module('node-pty', {
  namedExports: {
    spawn: (command: string, args: string[]) => {
      spawned = { command, args };
      return {
        pid: 0,
        kill: () => {
          kills++;
        },
        onData: () => ({ dispose() {} }),
        onExit: (callback: (event: { exitCode: number }) => void) => {
          exits.push(() => callback({ exitCode: 0 }));
          return { dispose() {} };
        },
      };
    },
  },
});
/** Each PTY opened over the node link, and whether it was closed. */
const linked: Array<{ nodeId: string; closed: boolean }> = [];
mock.module('../fleet/node-link-terminal.js', {
  namedExports: {
    openLinkedPty: async ({ nodeId }: { nodeId: string }) => {
      const opened = { nodeId, closed: false };
      linked.push(opened);
      return { pid: 0, kill: () => void (opened.closed = true) };
    },
  },
});
const { getLinkedPtyTarget, hasPty, onPtyExit, reinitTmuxSession, subscribePty, unsubscribePty } =
  await import('./pty-stream.js');
const importCommands = tmuxCommands.map((args) => [...args]);

test('import sends no tmux server command', () => {
  assert.deepEqual(importCommands, []);
});

test('reinitializing an existing session leaves its server options untouched', async () => {
  existingSessions.add('existing-session');
  const before = tmuxCommands.length;
  assert.equal(await reinitTmuxSession('existing-session', '/fixture/repo'), true);
  assert.deepEqual(tmuxCommands.slice(before), [['has-session', '-t', 'existing-session']]);
});

test('creating an owned session applies tuning only after creation', async () => {
  const before = tmuxCommands.length;
  assert.equal(await reinitTmuxSession('new-owned-session', '/fixture/repo'), true);
  assert.deepEqual(tmuxCommands.slice(before), [
    ['has-session', '-t', 'new-owned-session'],
    ['new-session', '-d', '-s', 'new-owned-session', '-c', '/fixture/repo'],
    ['set-option', '-s', 'escape-time', '10'],
    ['set-option', '-t', 'new-owned-session', 'status-left-length', '30'],
  ]);
});

test('a reviewer PTY selects its window and exact pane before attaching', (t) => {
  t.after(() => exits.splice(0).forEach((exit) => exit()));
  writeFileSync(stateFile, JSON.stringify({ window: 'worker', pane: '0' }));
  subscribePty('slot:reviewer', 'proof-session', () => {}, 120, 40, {
    selectTarget: 'proof-session:reviewer.1',
  });
  assert.ok(spawned);
  assert.equal(spawned.command, 'zsh');
  assert.equal(spawned.args[0], '-lc');
  assert.match(spawned.args[1]!, /^exec '[^']+' '-T' 'sync' select-window /u);
  // Execute the POSIX attach script with sh so this regression also runs on Linux CI.
  const result = childProcess.spawnSync('sh', ['-c', spawned.args[1]], {
    encoding: 'utf8',
    env: { ...process.env, TERMINAL_ATTACH_STATE: stateFile },
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(result.stdout.trim(), 'reviewer:1');
});

test('a tmux before 3.2 is attached without client features', async (t) => {
  t.after(() => exits.splice(0).forEach((exit) => exit()));
  process.env.TERMINAL_ATTACH_OLD_TMUX = '1';
  t.after(() => delete process.env.TERMINAL_ATTACH_OLD_TMUX);
  // The answer is kept for the life of the module, so ask a new one.
  const fresh: typeof import('./pty-stream.js') = await import(String('./pty-stream.js?old-tmux'));
  await fresh.subscribePty('slot:old', 'old-session', () => undefined);
  assert.deepEqual(spawned, {
    command: selector,
    args: ['attach-session', '-t', 'old-session'],
  });
});

test('a detached worker PTY is replaced within the linger window', async (t) => {
  const key = 'worker-node:%42';
  const handler = () => undefined;
  const opts = { workerPaneId: '%42', selectTarget: '=proof-session:0.0' } as const;
  t.after(() => exits.splice(0).forEach((exit) => exit()));
  await subscribePty(key, 'proof-session', handler, 90, 25, opts);
  const attached = spawned;
  const count = kills;
  unsubscribePty(key, handler);
  const replacement = await subscribePty(key, 'proof-session', () => undefined, 90, 25, opts);
  assert.equal(replacement.joined, false);
  assert.notEqual(spawned, attached);
  assert.equal(kills, count + 1);
});

test('a live worker PTY joins the same session but rejects a linked alias', async (t) => {
  const key = 'worker-node:%43';
  const opts = { workerPaneId: '%42', selectTarget: '=proof-session:0.0' } as const;
  t.after(() => exits.splice(0).forEach((exit) => exit()));
  await subscribePty(key, 'proof-session', () => undefined, 90, 25, opts);
  const attached = spawned;
  assert.equal(
    (await subscribePty(key, 'proof-session', () => undefined, 90, 25, opts)).joined,
    true,
  );
  await assert.rejects(
    subscribePty(key, 'linked-alias', () => undefined, 90, 25, opts),
    /different worker session/u,
  );
  assert.equal(spawned, attached);
});

test('a detached slot PTY still reuses its linger window', async (t) => {
  const key = 'slot:linger';
  const handler = () => undefined;
  t.after(() => exits.splice(0).forEach((exit) => exit()));
  await subscribePty(key, 'slot-session', handler);
  const attached = spawned;
  unsubscribePty(key, handler);
  assert.equal((await subscribePty(key, 'slot-session', () => undefined)).joined, true);
  assert.equal(spawned, attached);
});

test('a viewer whose authority ended meanwhile does not join a running PTY', async () => {
  const key = 'slot:authority';
  const first = () => undefined;
  const second = () => undefined;
  const node = { nodeId: 'node-a', assertCurrent: () => undefined };
  await subscribePty(key, 'slot-session', first, 90, 25, node);
  const refuse = () => {
    throw new Error('link turned off');
  };
  await assert.rejects(
    subscribePty(key, 'slot-session', second, 90, 25, { ...node, assertCurrent: refuse }),
    /link turned off/u,
  );
  assert.deepEqual([hasPty(key, first), hasPty(key, second)], [true, false]);
  assert.equal((await subscribePty(key, 'slot-session', second, 90, 25, node)).joined, true);
});

test('a PTY on the other transport ends when a viewer opens the terminal again', async (t) => {
  t.after(() => exits.splice(0).forEach((exit) => exit()));
  const ended: string[] = [];
  t.after(onPtyExit((key) => void ended.push(key)));
  const node = { nodeId: 'node-a', assertCurrent: () => undefined };
  const viewers = [() => undefined, () => undefined, () => undefined];
  for (const [key, worker] of [
    ['slot:switched', {}],
    ['worker-node:%44', { workerPaneId: '%44', selectTarget: '=proof-session:0.0' }],
  ] as const) {
    ended.length = 0;
    const open = (viewer: number, options: object) =>
      subscribePty(key, 'proof-session', viewers[viewer]!, 90, 25, { ...worker, ...options });
    await open(0, {});
    // The link is turned on: the second viewer's input goes over the node, so its screen does too.
    assert.equal((await open(1, node)).joined, false, key);
    assert.equal(getLinkedPtyTarget(key)?.nodeId, 'node-a');
    assert.deepEqual([hasPty(key, viewers[0]), hasPty(key, viewers[1])], [false, true]);
    assert.deepEqual(ended, [key]);
    // And off again.
    assert.equal((await open(2, {})).joined, false, key);
    assert.equal(getLinkedPtyTarget(key), undefined);
    assert.equal(linked.at(-1)!.closed, true);
    assert.deepEqual(ended, [key, key]);
    // Nobody watches a detached PTY, so nobody is told that it ended.
    unsubscribePty(key, viewers[2]!);
    await open(1, node);
    assert.deepEqual(ended, [key, key]);
  }
});
