/**
 * Terminal and node-link performance on an isolated loopback gateway, node and tmux server:
 * probe latency, cold subscribe on a new slot, the first keystroke, burst output, and a viewer that
 * stops reading until its output overflows.
 *   yarn workspace @farmslot/gateway test:terminal-link-perf-live [--out file.json] [--burst-only] [--interactive-only] [--keys-only] [--slow-viewer-only] [--probes-only] [--delay-ms 20]
 * `--delay-ms` puts that one-way delay on the node's connection, to show the effect of the window.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';

import { Methods } from '@farmslot/protocol';

import {
  type BenchCleanupState,
  connectUiClient,
  countFileSyncs,
  createFramedEchoWaiter,
  FRAMED_ECHO_SCRIPT,
  instrumentNodeRpcs,
  makeBenchRun,
  runTmux,
  startBenchRuntime,
  stopBenchRuntime,
  summarize,
  writePoolFile,
} from './terminal-input-latency-harness.test-support.js';

const { values: args } = parseArgs({
  options: {
    out: { type: 'string' },
    'delay-ms': { type: 'string', default: '0' },
    'burst-only': { type: 'boolean' },
    'probes-only': { type: 'boolean' },
    'interactive-only': { type: 'boolean' },
    'keys-only': { type: 'boolean' },
    'slow-viewer-only': { type: 'boolean' },
  },
});
const machine = 'bench-node';
const COLD_SLOTS = 8;
const ECHO_SLOTS = 8;
const range = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index + 1}`);
const coldSlots = range('cold', COLD_SLOTS);
const echoSlots = range('echo', ECHO_SLOTS);
const keySlots = range('key', 12);
const SLOW_SLOT = 'slow-1';
/** Far more than the viewer's limit and both loopback socket buffers hold. */
const FLOOD_MIB = 24;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const log = console.log;
console.log = () => undefined; // The gateway logs each attach; keep the report readable.

async function measureProbes(
  slotId: string,
  counter: ReturnType<typeof instrumentNodeRpcs>,
  syncs: ReturnType<typeof countFileSyncs>,
) {
  const { createNodeLinkCommandId, inspectNodeLinkPrograms, invokeNodeLink } =
    await import('../fleet/node-link.js');
  const { getNode } = await import('../fleet/machine-registry.js');
  const { probeLinkedTmuxSession } = await import('./terminal-linked.js');
  const { loadSlotVars } = await import('../core/config.js');
  const { execArgvOnSlot, execOnSlot } = await import('../core/exec.js');
  const { tmuxShellSnippet } = await import('../core/tmux.js');
  const vars = await loadSlotVars(slotId);
  const tmux = (await inspectNodeLinkPrograms(machine, ['tmux'])).paths.tmux!;
  const time = async (label: string, count: number, run: () => Promise<unknown>) => {
    const samples: number[] = [];
    counter.reset();
    syncs.reset();
    for (let i = 0; i < count; i += 1) {
      const t0 = performance.now();
      await run();
      samples.push(performance.now() - t0);
    }
    const requests = Object.values(counter.snapshot()).reduce((sum, n) => sum + n, 0);
    return {
      ...summarize(label, samples),
      nodeRequestsPerCall: requests / count,
      gatewayFsyncsPerCall: syncs.count() / count,
    };
  };
  const file = async (
    operation: 'file.inspect' | 'file.write-files',
    input: Record<string, unknown>,
  ) => {
    const id = createNodeLinkCommandId(60_000);
    const receipt = await invokeNodeLink(
      { operation, input: { root: vars.remoteRepo, relPath: '.', ...input } } as Parameters<
        typeof invokeNodeLink
      >[0],
      {
        commandId: id,
        target: { nodeId: machine, resourceId: slotId },
        root: vars.remoteRepo,
        authority: {
          requester: { kind: 'system' },
          executor: getNode(machine)!.nodePrincipal!,
          grantId: id,
          approvalId: id,
          approval: 'framework',
        },
        mode: 'ephemeral',
        assertCurrent: () => undefined,
      },
    );
    assert.equal(receipt.state, 'completed', JSON.stringify(receipt.error));
  };
  return {
    which: await time('system.which', 25, () => inspectNodeLinkPrograms(machine, ['tmux'])),
    session: await time('tmux session probe', 25, async () => {
      const found = await probeLinkedTmuxSession(slotId, vars, tmux, execArgvOnSlot);
      assert.equal(found.session, slotId);
    }),
    inspect: await time('file.inspect', 25, () => file('file.inspect', {})),
    hasSession: await time('has-session as slot code asks it', 25, async () => {
      const found = await execOnSlot(
        vars,
        tmuxShellSnippet(`has-session -t '=${slotId}' 2>/dev/null`),
        { timeout: 10_000 },
      );
      assert.equal(found.exitCode, 0);
    }),
    writeFiles: await time('file.write-files, 20 files', 15, () =>
      file('file.write-files', {
        files: Array.from({ length: 20 }, (_, index) => ({
          path: `fixture-${index}.md`,
          content: Buffer.alloc(2048, 'f').toString('base64'),
          mode: 0o644,
        })),
      }),
    ),
    mutating: await time('durable process.run true', 15, async () => {
      const done = await execArgvOnSlot(vars, ['/usr/bin/true'], { cwd: '/', timeout: 10_000 });
      assert.equal(done.exitCode, 0);
    }),
  };
}

/** `pty`: as a terminal streams, 1 KiB per PTY read. `pipe`: the link alone, 64 KiB per read. */
async function measureBurst(root: string, source: 'pty' | 'pipe', kib: number, rounds: number) {
  const { createNodeLinkCommandId, invokeNodeLink } = await import('../fleet/node-link.js');
  const { getNode } = await import('../fleet/machine-registry.js');
  const node = getNode(machine)!;
  const file = path.join(root, `burst-${kib}.txt`);
  // Colored lines, as a build log prints them. CSI E ends each one: a blocked macOS PTY can repeat
  // the \r it adds to a \n, which would look like damaged output.
  let text = '';
  for (let line = 0; text.length < kib * 1024; line += 1)
    text += `\x1b[32m${String(line).padStart(7, '0')}\x1b[0m ${'abcdefghij'.repeat(9)}\x1b[E`;
  await writeFile(file, text);
  const samples: number[] = [];
  const streaming: number[] = [];
  let frames = 0;
  for (let round = 0; round < rounds; round += 1) {
    const id = createNodeLinkCommandId(120_000);
    let received = '';
    let startedAt = 0;
    let firstAt = 0;
    let lastAt = 0;
    const receipt = await invokeNodeLink(
      {
        operation: 'process.run',
        input: {
          argv: ['/bin/cat', file],
          cwd: '/',
          timeoutMs: 60_000,
          maxOutputBytes: 32 * 1024 * 1024,
          environment: 'login',
          ...(source === 'pty' ? { terminal: { cols: 120, rows: 40 } } : {}),
        },
      },
      {
        commandId: id,
        target: { nodeId: machine, resourceId: `terminal:burst-${source}-${kib}` },
        authority: {
          requester: { kind: 'system' },
          executor: node.nodePrincipal!,
          grantId: id,
          approvalId: id,
          approval: 'framework',
        },
        timeoutMs: 60_000,
        assertCurrent: () => undefined,
        // Only a terminal reports its start.
        onDispatch: () => (startedAt = performance.now()),
        onStarted: () => (startedAt = performance.now()),
        onOutput: (_stream, chunk) => {
          received += chunk;
          frames += 1;
          firstAt ||= performance.now();
          lastAt = performance.now();
        },
      },
    );
    assert.equal(receipt.state, 'completed', JSON.stringify(receipt.error));
    // The macOS line discipline echoes its own end-of-file mark for a process without input.
    const output = received.replace('^D\b\b', '');
    let at = 0;
    while (at < text.length && output[at] === text[at]) at += 1;
    assert.ok(
      output === text,
      `output differs at ${at} of ${text.length} (${output.length}): ${JSON.stringify(output.slice(at, at + 60))}`,
    );
    samples.push(lastAt - startedAt);
    streaming.push(lastAt - firstAt);
  }
  const mib = Buffer.byteLength(text) / 1024 / 1024;
  const rate = (ms: number) => Number((mib / (ms / 1000)).toFixed(2));
  const fromStart = summarize(`${kib} KiB, attach to last byte`, samples);
  const stream = summarize(`${kib} KiB, first to last byte`, streaming);
  return {
    ...{ fromStart, stream, framesPerRound: frames / rounds },
    ...{ fromStartMiBs: rate(fromStart.p50Ms), streamMiBs: rate(stream.p50Ms) },
  };
}

/** A key typed as soon as the attach answers, before the input channel had time to get ready. */
async function measureColdKeys(
  ui: Awaited<ReturnType<typeof connectUiClient>>,
  counter: ReturnType<typeof instrumentNodeRpcs>,
) {
  const samples: number[] = [];
  counter.reset();
  for (const slotId of keySlots) {
    const target = { slotId, runId: `run-${slotId}` };
    const waiter = createFramedEchoWaiter(ui.dataListeners, (p) => p.slotId === slotId);
    await ui.rpc(Methods.TERMINAL_SUBSCRIBE, {
      ...{ ...target, interactive: true, cols: 120, rows: 40 },
    });
    const t0 = performance.now();
    const seen = waiter.waitFor('<<R:1:z>>');
    await ui.rpc(Methods.TERMINAL_INPUT, {
      ...{ ...target, data: 'z', seq: { stream: `cold-${slotId}`, n: 1 } },
    });
    samples.push((await seen) - t0);
    waiter.dispose();
  }
  const sent = counter.snapshot();
  assert.equal(sent['node.link.terminal.write'], keySlots.length);
  assert.equal(sent['tmux.send'], undefined, 'no key took the slower fallback');
  return summarize('key typed as the attach resolves', samples);
}

/** The viewer stops reading while its pane prints; it must stay connected and end on the screen. */
async function measureSlowViewer(
  ui: Awaited<ReturnType<typeof connectUiClient>>,
  state: BenchCleanupState,
) {
  const { TERMINAL_RESYNC_MARK } = await import('./terminal-frame.js');
  const file = path.join(state.root, 'flood.txt');
  await writeFile(file, `${'0123456789'.repeat(11)}\n`.repeat((FLOOD_MIB * 1024 * 1024) / 111));
  let received = '';
  let closeCode: number | undefined;
  ui.socket.once('close', (code) => (closeCode = code));
  ui.dataListeners.push((p) => p.slotId === SLOW_SLOT && (received += p.data));
  await ui.rpc(Methods.TERMINAL_SUBSCRIBE, {
    ...{ slotId: SLOW_SLOT, bareSession: true, interactive: true, cols: 120, rows: 40 },
  });
  await pause(400);
  ui.socket.pause();
  const tmux = (...argv: string[]) => runTmux(state.tmuxSock, state.tmuxEnv, argv);
  tmux('send-keys', '-t', SLOW_SLOT, `cat ${file}; echo FLOOD-$((40+2))-DONE`, 'Enter');
  const deadline = Date.now() + 40_000;
  while (!tmux('capture-pane', '-p', '-t', SLOW_SLOT).includes('FLOOD-42-DONE')) {
    assert.ok(Date.now() < deadline, 'the pane finishes printing while nobody reads');
    await pause(50);
  }
  await pause(500);
  const resumedAt = performance.now();
  ui.socket.resume();
  let mark = -1;
  while (mark < 0 || !received.slice(mark).includes('FLOOD-42-DONE')) {
    assert.equal(closeCode, undefined, 'the viewer stays connected');
    assert.ok(performance.now() - resumedAt < 10_000, 'the skipped viewer gets the current screen');
    await pause(5);
    mark = received.lastIndexOf(TERMINAL_RESYNC_MARK);
  }
  const resyncMs = performance.now() - resumedAt;
  assert.ok(received.length < FLOOD_MIB * 1024 * 1024, 'the overflow was skipped, not queued');
  await ui.rpc(Methods.TERMINAL_SNAPSHOT, { slotId: SLOW_SLOT });
  assert.equal(closeCode, undefined, 'the same connection still answers');
  return {
    printedMiB: FLOOD_MIB,
    receivedMiB: Number((received.length / 1024 / 1024).toFixed(2)),
    resyncs: received.split(TERMINAL_RESYNC_MARK).length - 1,
    resumeToScreenMs: Math.round(resyncMs),
    disconnected: closeCode !== undefined,
  };
}

/** Subscribe, keystroke and probe timings. */
async function measureInteractive(
  ui: Awaited<ReturnType<typeof connectUiClient>>,
  counter: ReturnType<typeof instrumentNodeRpcs>,
  syncs: ReturnType<typeof countFileSyncs>,
  report: Record<string, unknown>,
) {
  // Cold subscribe: the slot has no tmux session, so the gateway creates it, then attaches.
  const cold: number[] = [];
  let coldRpcs: Record<string, number> = {};
  let coldSyncs = 0;
  for (const [index, slotId] of coldSlots.entries()) {
    counter.reset();
    syncs.reset();
    const t0 = performance.now();
    await ui.rpc(Methods.TERMINAL_SUBSCRIBE, {
      ...{ slotId, bareSession: true, interactive: true, cols: 120, rows: 40 },
    });
    cold.push(performance.now() - t0);
    if (index === 0) [coldRpcs, coldSyncs] = [counter.snapshot(), syncs.count()];
  }
  report.coldSubscribe = {
    ...summarize('cold new-slot subscribe', cold),
    firstSlotNodeRpcs: coldRpcs,
    firstSlotGatewayFsyncs: coldSyncs,
  };

  // The operator reads the screen before typing: the first key comes 400 ms after the attach.
  // `run` is attached to the worker's pane, `bare` to the slot's session, as Slot View opens it.
  let typed = 0;
  for (const attach of ['run', 'bare'] as const) {
    const first: number[] = [];
    const warm: number[] = [];
    for (const slotId of echoSlots) {
      const target = {
        slotId,
        ...(attach === 'bare' ? { bareSession: true } : { runId: `run-${slotId}` }),
      };
      const waiter = createFramedEchoWaiter(ui.dataListeners, (p) => p.slotId === slotId);
      await ui.rpc(Methods.TERMINAL_SUBSCRIBE, {
        ...{ ...target, interactive: true, cols: 120, rows: 40 },
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      for (const [index, ch] of [...'abcdef'].entries()) {
        const t0 = performance.now();
        const seen = waiter.waitFor(`<<R:${typed + index + 1}:${ch}>>`);
        await ui.rpc(Methods.TERMINAL_INPUT, { ...target, data: ch });
        (index === 0 ? first : warm).push((await seen) - t0);
      }
      waiter.dispose();
    }
    typed += 6;
    report[`${attach}FirstKey`] = summarize(`first keystroke echo, ${attach}`, first);
    report[`${attach}WarmKey`] = summarize(`warm keystroke echo, ${attach}`, warm);
  }
  report.probes = await measureProbes(echoSlots[0]!, counter, syncs);
}

async function main() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fs-link-perf-')));
  const tmuxDir = await realpath(await mkdtemp('/tmp/fs-link-tmux-'));
  const uid = process.getuid?.() ?? 0;
  await mkdir(path.join(tmuxDir, `tmux-${uid}`), { mode: 0o700, recursive: true });
  const tmuxSock = path.join(tmuxDir, `tmux-${uid}`, 'default');
  const tmuxEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxDir };
  for (const name of ['TMUX', 'TMUX_PANE', 'FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID'])
    delete tmuxEnv[name];
  const state: BenchCleanupState = { tmuxSock, tmuxEnv, tmuxDir, root, cleaned: false };
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => void stopBenchRuntime(state).finally(() => process.exit(1)));
  try {
    for (const dir of ['pool', 'projects', 'runs', 'home', 'native', 'repo'])
      await mkdir(path.join(root, dir), { recursive: true });
    const slots = [...coldSlots, ...echoSlots, ...keySlots, SLOW_SLOT].map((id) => ({
      id,
      session: id,
    }));
    await writePoolFile(root, machine, slots, { include: [{ nodeId: machine }] });
    const statusPath = path.join(root, 'farm-status.json');
    await writeFile(
      statusPath,
      JSON.stringify({
        slots: slots.map(({ id }) => ({
          slot: id,
          slot_epoch: 1,
          status: 'ready',
          ...(/^(echo|key)-/.test(id) ? { current_run_id: `run-${id}` } : {}),
        })),
      }),
    );
    const echo = `${process.execPath} -e '${FRAMED_ECHO_SCRIPT}'`;
    const runSlots = [...echoSlots, ...keySlots];
    const panes = runSlots.map((id) =>
      runTmux(tmuxSock, tmuxEnv, [
        ...['new-session', '-d', '-P', '-F', '#{pane_id}', '-s', id],
        echo,
      ]),
    );
    const runtime = await startBenchRuntime(
      state,
      machine,
      runSlots.map((id, index) => makeBenchRun(`run-${id}`, id, id, panes[index]!)),
      statusPath,
      { nodeDelayMs: Number(args['delay-ms']) },
    );
    const counter = instrumentNodeRpcs(runtime.connectedNode.ws);
    const syncs = countFileSyncs();
    await syncs.ready;
    const ui = await connectUiClient(runtime.gwUrl, runtime.uiToken);
    state.ui = ui;
    const report: Record<string, unknown> = { delayMs: Number(args['delay-ms']) };

    const parts = ['burst', 'interactive', 'keys', 'slow-viewer', 'probes'] as const;
    const only = parts.filter((part) => args[`${part}-only`]);
    const wants = (part: (typeof parts)[number]) => only.length === 0 || only.includes(part);
    if (args['probes-only']) report.probes = await measureProbes(echoSlots[0]!, counter, syncs);
    else if (wants('interactive')) await measureInteractive(ui, counter, syncs, report);
    if (wants('burst')) {
      report.burst256 = await measureBurst(root, 'pty', 256, 25);
      report.burst2048 = await measureBurst(root, 'pty', 2048, 5);
      report.burstPipe256 = await measureBurst(root, 'pipe', 256, 25);
      report.burstPipe2048 = await measureBurst(root, 'pipe', 2048, 5);
    }
    // Last: a node carries 32 attachments, and the ones above have been left by now.
    if (wants('keys')) report.coldKey = await measureColdKeys(ui, counter);
    if (wants('slow-viewer')) report.slowViewer = await measureSlowViewer(ui, state);
    const text = JSON.stringify(report, null, 2);
    if (args.out) await writeFile(args.out, text);
    log(text);
  } finally {
    await stopBenchRuntime(state);
  }
}

await main();
process.exit(0);
