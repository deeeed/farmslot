import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { Methods, type TmuxWorkerRef } from '@farmslot/protocol';

import {
  type BenchCleanupState,
  connectUiClient,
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

type UiClient = Awaited<ReturnType<typeof connectUiClient>>;
type RpcCounter = ReturnType<typeof instrumentNodeRpcs>;

async function measureSingleAndBurst(
  label: string,
  echo: ReturnType<typeof createFramedEchoWaiter>,
  counter: RpcCounter,
  sendChar: (ch: string) => Promise<unknown>,
) {
  let seq = 0;
  await sendChar('W');
  await echo.waitFor(`<<R:${++seq}:W>>`);
  echo.reset();
  counter.reset();
  const singleRpc: number[] = [];
  const singleEcho: number[] = [];
  for (const ch of 'abcdefghij') {
    const t0 = performance.now();
    const echoPromise = echo.waitFor(`<<R:${++seq}:${ch}>>`);
    await sendChar(ch);
    singleRpc.push(performance.now() - t0);
    singleEcho.push((await echoPromise) - t0);
  }
  const singleNodeRpcs = counter.snapshot();
  counter.reset();

  const burstChars = 'abcdefghijklmnopqrstuvwxy';
  const burstRpc: number[] = [];
  const burstEcho: number[] = [];
  const inFlight: Promise<void>[] = [];
  for (let i = 0; i < burstChars.length; i += 1) {
    const ch = burstChars[i]!;
    const t0 = performance.now();
    inFlight.push(
      echo.waitFor(`<<R:${++seq}:${ch}>>`).then((at) => void (burstEcho[i] = at - t0)),
      sendChar(ch).then(() => void (burstRpc[i] = performance.now() - t0)),
    );
    if (i + 1 < burstChars.length) await new Promise((r) => setTimeout(r, 80));
  }
  await Promise.all(inFlight);
  assert.equal(burstEcho.length, burstChars.length, `${label}: all burst bytes must echo`);
  return {
    nextSeq: seq,
    single: {
      rpc: summarize(`${label}.single.rpc`, singleRpc),
      echo: summarize(`${label}.single.echo`, singleEcho),
      nodeRpcs: singleNodeRpcs,
    },
    burst25x80ms: {
      rpc: summarize(`${label}.burst.rpc`, burstRpc),
      echo: summarize(`${label}.burst.echo`, burstEcho),
      nodeRpcs: counter.snapshot(),
    },
  };
}

async function runSlotAndCopyMode(
  ui: UiClient,
  counter: RpcCounter,
  sock: string,
  env: NodeJS.ProcessEnv,
  slotId: string,
  runId: string,
  slotPaneId: string,
) {
  const echo = createFramedEchoWaiter(ui.dataListeners, (p) => p.slotId === slotId);
  try {
    await ui.rpc(Methods.TERMINAL_SUBSCRIBE, {
      slotId,
      runId,
      interactive: true,
      cols: 120,
      rows: 40,
    });
    await ui.rpc(Methods.TERMINAL_RESIZE, { slotId, runId, cols: 120, rows: 40 });
    const metrics = await measureSingleAndBurst('slot', echo, counter, (ch) =>
      ui.rpc(Methods.TERMINAL_INPUT, { slotId, runId, data: ch }),
    );
    runTmux(sock, env, ['copy-mode', '-t', slotPaneId]);
    const inModeBefore = runTmux(sock, env, [
      'display-message',
      '-p',
      '-t',
      slotPaneId,
      '#{pane_in_mode}',
    ]);
    assert.equal(inModeBefore, '1');
    await ui.rpc(Methods.TERMINAL_INPUT, { slotId, runId, data: 'Z' });
    await echo.waitFor(`<<R:${metrics.nextSeq + 1}:Z>>`);
    const inModeAfter = runTmux(sock, env, [
      'display-message',
      '-p',
      '-t',
      slotPaneId,
      '#{pane_in_mode}',
    ]);
    assert.equal(inModeAfter, '0');
    return {
      slot: { single: metrics.single, burst25x80ms: metrics.burst25x80ms },
      slotCopyModeExit: { inModeBefore, inModeAfter },
    };
  } finally {
    echo.dispose();
  }
}

async function waitFileReadable(file: string): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    try {
      await readFile(file, 'utf8');
      return;
    } catch {
      // Wait for the pane's `exec cat > file` redirection to create the log file.
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  await readFile(file, 'utf8');
}

async function verifyRoleWindowKill(
  ui: UiClient,
  sock: string,
  env: NodeJS.ProcessEnv,
  roleSlotId: string,
  roleRunId: string,
  workerLog: string,
  devLog: string,
) {
  await Promise.all([waitFileReadable(workerLog), waitFileReadable(devLog)]);
  await ui.rpc(Methods.TERMINAL_SUBSCRIBE, {
    slotId: roleSlotId,
    runId: roleRunId,
    interactive: true,
    cols: 120,
    rows: 40,
  });
  await ui.rpc(Methods.TERMINAL_INPUT, { slotId: roleSlotId, runId: roleRunId, data: 'D' });
  let devText = '';
  for (let i = 0; i < 40 && !devText.includes('D'); i += 1) {
    devText = await readFile(devLog, 'utf8');
    if (!devText.includes('D')) await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(devText, 'D');
  assert.equal(await readFile(workerLog, 'utf8'), '');
  runTmux(sock, env, ['kill-window', '-t', `${roleSlotId}:dev`]);
  await new Promise((r) => setTimeout(r, 80));
  await assert.rejects(
    () => ui.rpc(Methods.TERMINAL_INPUT, { slotId: roleSlotId, runId: roleRunId, data: 'X' }),
    /TERMINAL_TARGET_PENDING|TERMINAL_TARGET_RETIRED/,
  );
  // Flush a sentinel directly to `worker` so FIFO readback proves zero leaked bytes preceded it.
  const sentinel = 'SENTINEL_ONLY';
  runTmux(sock, env, ['send-keys', '-t', `${roleSlotId}:worker`, '-l', sentinel]);
  let workerAfter = '';
  for (let i = 0; i < 40 && !workerAfter.includes(sentinel); i += 1) {
    workerAfter = await readFile(workerLog, 'utf8');
    if (!workerAfter.includes(sentinel)) await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(workerAfter, sentinel, 'sibling worker window must receive 0 bytes after dev dies');
  return { devBeforeKill: devText, workerBytesAfterKill: 0, refused: true };
}

async function runStaticWorker(
  ui: UiClient,
  counter: RpcCounter,
  machine: string,
  session: string,
  paneId: string,
) {
  const worker: TmuxWorkerRef = {
    nodeId: machine,
    session,
    window: '0',
    pane: '0',
    target: paneId,
    paneId,
  };
  const echo = createFramedEchoWaiter(ui.dataListeners, (p) => p.worker?.target === paneId);
  try {
    await ui.rpc(Methods.TERMINAL_WORKER_SUBSCRIBE, { worker, cols: 120, rows: 40 });
    await ui.rpc(Methods.TERMINAL_WORKER_RESIZE, { worker, cols: 120, rows: 40 });
    const m = await measureSingleAndBurst('worker', echo, counter, (ch) =>
      ui.rpc(Methods.TERMINAL_WORKER_INPUT, { worker, data: ch }),
    );
    return { single: m.single, burst25x80ms: m.burst25x80ms };
  } finally {
    echo.dispose();
  }
}

async function verifyDynamicCwdWorker(
  ui: UiClient,
  root: string,
  machine: string,
  slots: Array<{ id: string; session: string }>,
  sock: string,
  env: NodeJS.ProcessEnv,
  dyn: { session: string; paneId: string; allowedDir: string; disallowedDir: string },
) {
  const poolFile = await writePoolFile(root, machine, slots, {
    include: [{ session: 'bench-dyn-*', cwd: dyn.allowedDir }],
  });
  const future = new Date(Date.now() + 2000);
  await utimes(poolFile, future, future);
  const worker: TmuxWorkerRef = {
    nodeId: machine,
    session: dyn.session,
    window: '0',
    pane: '0',
    target: dyn.paneId,
    paneId: dyn.paneId,
  };
  const echo = createFramedEchoWaiter(ui.dataListeners, (p) => p.worker?.target === dyn.paneId);
  try {
    await ui.rpc(Methods.TERMINAL_WORKER_SUBSCRIBE, { worker, cols: 120, rows: 40 });
    await ui.rpc(Methods.TERMINAL_WORKER_INPUT, { worker, data: 'K' });
    await echo.waitFor('<<D:K>>');
    await ui.rpc(Methods.TERMINAL_WORKER_INPUT, { worker, data: '!' });
    let cur = '';
    for (let i = 0; i < 40 && cur !== dyn.disallowedDir; i += 1) {
      cur = runTmux(sock, env, ['display-message', '-p', '-t', dyn.paneId, '#{pane_current_path}']);
      if (cur !== dyn.disallowedDir) await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(cur, dyn.disallowedDir);
    await new Promise((r) => setTimeout(r, 3100));
    await assert.rejects(
      () => ui.rpc(Methods.TERMINAL_WORKER_INPUT, { worker, data: 'Z' }),
      /excluded by tmux worker filter config/,
    );
    return { allowedInputEchoed: true, refusedAfterChdir: true };
  } finally {
    echo.dispose();
  }
}

async function verifySessionRenameWorker(
  ui: UiClient,
  root: string,
  machine: string,
  slots: Array<{ id: string; session: string }>,
  sock: string,
  env: NodeJS.ProcessEnv,
  sessionName: string,
  paneId: string,
) {
  const poolFile = await writePoolFile(root, machine, slots, {
    include: [{ session: 'bench-sess-*' }],
  });
  const future = new Date(Date.now() + 4000);
  await utimes(poolFile, future, future);
  const worker: TmuxWorkerRef = {
    nodeId: machine,
    session: sessionName,
    window: '0',
    pane: '0',
    target: paneId,
    paneId,
  };
  const echo = createFramedEchoWaiter(ui.dataListeners, (p) => p.worker?.target === paneId);
  try {
    await ui.rpc(Methods.TERMINAL_WORKER_SUBSCRIBE, { worker, cols: 120, rows: 40 });
    await ui.rpc(Methods.TERMINAL_WORKER_INPUT, { worker, data: 'S' });
    await echo.waitFor('<<R:1:S>>');
    // Rename session outside `bench-sess-*` while `%N` stays alive; wait past pre-existing 3s cache.
    runTmux(sock, env, ['rename-session', '-t', sessionName, 'renamed-outside']);
    await new Promise((r) => setTimeout(r, 3100));
    await assert.rejects(
      () => ui.rpc(Methods.TERMINAL_WORKER_INPUT, { worker, data: 'X' }),
      /not present in current tmux inventory|excluded by tmux worker filter config/,
    );
    return { allowedInputEchoed: true, refusedAfterRename: true };
  } finally {
    echo.dispose();
  }
}

async function main() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fs-term-bench-')));
  const tmuxDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fs-tmux-bench-')));
  const uid = process.getuid?.() ?? 0;
  await mkdir(path.join(tmuxDir, `tmux-${uid}`), { mode: 0o700, recursive: true });
  const tmuxSock = path.join(tmuxDir, `tmux-${uid}`, 'default');
  const tmuxEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxDir };
  delete tmuxEnv.TMUX;
  delete tmuxEnv.TMUX_PANE;
  delete tmuxEnv.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;

  // Register teardown ownership + signal cleanup BEFORE spawning any child process or server.
  const state: BenchCleanupState = { tmuxSock, tmuxEnv, tmuxDir, root, cleaned: false };
  const onSignal = (sig: NodeJS.Signals) => {
    void stopBenchRuntime(state).finally(() => process.exit(sig === 'SIGINT' ? 130 : 143));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const machine = 'bench-node';
  const [slotId, roleSlotId, workerSession, dynSession, sessRenameSession] = [
    'bench-slot-1',
    'bench-role-1',
    'bench-worker-1',
    'bench-dyn-1',
    'bench-sess-1',
  ];
  const [runId, roleRunId] = ['bench-run-1', 'bench-role-run-1'];
  const slots = [
    { id: slotId, session: slotId },
    { id: roleSlotId, session: roleSlotId },
  ];
  try {
    const dirs = ['pool', 'projects', 'runs', 'home', 'native', 'repo', 'dyn-allowed', 'dyn-out'];
    await Promise.all(dirs.map((d) => mkdir(path.join(root, d), { recursive: true })));
    const statusPath = path.join(root, 'farm-status.json');
    const chdirScript = path.join(root, 'chdir-echo.mjs');
    await Promise.all([
      writePoolFile(root, machine, slots, { include: [{ nodeId: machine }] }),
      writeFile(
        statusPath,
        JSON.stringify({
          slots: [
            { slot: slotId, slot_epoch: 1, current_run_id: runId, status: 'running' },
            { slot: roleSlotId, slot_epoch: 1, current_run_id: roleRunId, status: 'running' },
          ],
        }),
      ),
      writeFile(
        chdirScript,
        'process.stdin.setRawMode?.(true);\nprocess.stdin.resume();\nprocess.stdout.write("READY\\n");\nprocess.stdin.on("data",(b)=>{const s=b.toString("utf8");if(s.includes("!"))process.chdir(process.argv[2]);else process.stdout.write("<<D:"+s+">>");});\n',
      ),
    ]);
    const makeEcho = (s: string) =>
      runTmux(tmuxSock, tmuxEnv, [
        'new-session',
        '-d',
        '-P',
        '-F',
        '#{pane_id}',
        '-s',
        s,
        `${process.execPath} -e '${FRAMED_ECHO_SCRIPT}'`,
      ]);
    const slotPaneId = makeEcho(slotId);
    const workerPaneId = makeEcho(workerSession);
    const sessRenamePaneId = makeEcho(sessRenameSession);
    const [workerLog, devLog] = [
      path.join(root, 'role-worker.log'),
      path.join(root, 'role-dev.log'),
    ];
    runTmux(tmuxSock, tmuxEnv, [
      'new-session',
      '-d',
      '-s',
      roleSlotId,
      '-n',
      'worker',
      `sh -c 'stty raw -echo && exec cat > "${workerLog}"'`,
    ]);
    runTmux(tmuxSock, tmuxEnv, [
      'new-window',
      '-t',
      roleSlotId,
      '-n',
      'dev',
      `sh -c 'stty raw -echo && exec cat > "${devLog}"'`,
    ]);
    const [allowedDir, disallowedDir] = [
      path.join(root, 'dyn-allowed'),
      path.join(root, 'dyn-out'),
    ];
    const dynPaneId = runTmux(tmuxSock, tmuxEnv, [
      'new-session',
      '-d',
      '-P',
      '-F',
      '#{pane_id}',
      '-s',
      dynSession,
      '-c',
      allowedDir,
      `${process.execPath} "${chdirScript}" "${disallowedDir}"`,
    ]);
    await new Promise((r) => setTimeout(r, 250));

    const runtime = await startBenchRuntime(
      state,
      machine,
      [
        makeBenchRun(runId, slotId, slotId, slotPaneId),
        makeBenchRun(roleRunId, roleSlotId, roleSlotId, `${roleSlotId}:dev`),
      ],
      statusPath,
    );
    const counter = instrumentNodeRpcs(runtime.connectedNode.ws);
    const ui = await connectUiClient(runtime.gwUrl, runtime.uiToken);
    state.ui = ui;

    const { slot, slotCopyModeExit } = await runSlotAndCopyMode(
      ui,
      counter,
      tmuxSock,
      tmuxEnv,
      slotId,
      runId,
      slotPaneId,
    );
    const roleWindowKill = await verifyRoleWindowKill(
      ui,
      tmuxSock,
      tmuxEnv,
      roleSlotId,
      roleRunId,
      workerLog,
      devLog,
    );
    const worker = await runStaticWorker(ui, counter, machine, workerSession, workerPaneId);
    const dynamicCwdCanary = await verifyDynamicCwdWorker(
      ui,
      root,
      machine,
      slots,
      tmuxSock,
      tmuxEnv,
      { session: dynSession, paneId: dynPaneId, allowedDir, disallowedDir },
    );
    const sessionRenameCanary = await verifySessionRenameWorker(
      ui,
      root,
      machine,
      slots,
      tmuxSock,
      tmuxEnv,
      sessRenameSession,
      sessRenamePaneId,
    );
    console.log(
      JSON.stringify(
        {
          slotTarget: slotPaneId,
          workerTarget: workerPaneId,
          slot,
          slotCopyModeExit,
          roleWindowKill,
          worker,
          dynamicCwdCanary,
          sessionRenameCanary,
        },
        null,
        2,
      ),
    );
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await stopBenchRuntime(state);
  }
}

await main();
process.exit(0);
