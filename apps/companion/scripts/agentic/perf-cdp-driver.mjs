#!/usr/bin/env node
// Helper driver for `perf-cdp-profile.recipe.json`.
// Opens Companion screens via platform deep links (iOS simctl or Android adb) and triggers
// realistic background chat streaming and terminal output bursts against an isolated sandbox
// gateway (`native-stream-stack.mts`). Never mutates app JS store state directly, and fails
// closed whenever a required fixture target or workload cannot be verified.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [command, arg] = process.argv.slice(2);
const platform = (process.env.PLATFORM ?? 'ios').toLowerCase();
const scheme = process.env.SCHEME ?? 'farmslot-development';
const appId =
  process.env.FARMSLOT_RECIPE_APP_ID ?? process.env.BUNDLE_ID ?? 'net.siteed.farmslot.development';
const target =
  platform === 'android'
    ? (process.env.ADB_SERIAL ?? process.env.ANDROID_SERIAL ?? process.env.ANDROID_DEVICE ?? '')
    : (process.env.IOS_SIMULATOR ?? 'booted');
const controlUrl = process.env.NATIVE_STREAM_CONTROL ?? '';
const stateFile = process.env.PERF_CDP_STATE ?? process.env.NATIVE_STREAM_STATE ?? '';

function openUrl(link) {
  if (platform === 'android') {
    if (!target) throw new Error('Set ADB_SERIAL for Android perf-cdp-driver.');
    execFileSync(
      'adb',
      [
        '-s',
        target,
        'shell',
        'am',
        'start',
        '-W',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        `'${link}'`,
        appId,
      ],
      { stdio: 'ignore' },
    );
    return;
  }
  execFileSync('xcrun', ['simctl', 'openurl', target, link], { stdio: 'ignore' });
}

function readState() {
  if (!stateFile || !existsSync(stateFile)) return {};
  return JSON.parse(readFileSync(stateFile, 'utf8'));
}

function writeState(next) {
  if (!stateFile) return;
  writeFileSync(stateFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
}

async function controlFetch(route, method = 'GET', signal) {
  if (!controlUrl) throw new Error('Set NATIVE_STREAM_CONTROL to the sandbox control URL.');
  const res = await fetch(`${controlUrl.replace(/\/$/, '')}${route}`, { method, signal });
  if (!res.ok) throw new Error(`Control ${method} ${route} failed: HTTP ${res.status}`);
  return res.json();
}

function sandboxTmuxArgs(tmuxDir, tmuxSocket, extraArgs) {
  const args = ['-f', path.join(tmuxDir, 'tmux.conf')];
  if (tmuxSocket) args.push('-S', tmuxSocket);
  return [...args, ...extraArgs];
}

function sandboxTmuxEnv(tmuxDir) {
  // Always strip inherited TMUX so launching from inside an operator tmux session can never
  // direct commands to the operator's tmux server.
  const env = { ...process.env, TMUX_TMPDIR: tmuxDir };
  delete env.TMUX;
  return env;
}

async function main() {
  if (command === 'setup') {
    const state = readState();
    if (!controlUrl) {
      throw new Error('perf-cdp-driver setup requires NATIVE_STREAM_CONTROL.');
    }
    const fixtures = await controlFetch('/fixtures', 'GET');
    if (!state.sessionId) {
      if (fixtures?.sessionId) {
        state.sessionId = fixtures.sessionId;
      } else {
        const created = await controlFetch('/session', 'POST');
        if (!created?.sessionId) throw new Error('Sandbox /session did not return a sessionId.');
        state.sessionId = created.sessionId;
        await controlFetch('/seed?turns=1', 'POST');
      }
    }
    if (!state.runId) {
      const existingRunId = Array.isArray(fixtures?.runIds) ? fixtures.runIds[0] : undefined;
      if (existingRunId) {
        state.runId = existingRunId;
      } else {
        const seeded = await controlFetch('/seed-run', 'POST');
        if (!seeded?.runId) throw new Error('Sandbox /seed-run did not return a runId.');
        state.runId = seeded.runId;
      }
    }
    if (!state.terminalUrl) {
      const term = fixtures?.terminals;
      if (term?.machine && term?.tmuxDir && term?.shellSession && term?.shellPaneId) {
        state.tmuxDir = term.tmuxDir;
        state.tmuxSocket = term.tmuxSocket;
        state.tmuxSession = term.shellSession;
        // Pass stable `%N` pane ID as `target` so `terminalWorkerSubscribe` matches node-link inventory.
        state.terminalUrl =
          `${scheme}:///terminal/worker?nodeId=${encodeURIComponent(term.machine)}` +
          `&session=${encodeURIComponent(term.shellSession)}` +
          `&target=${encodeURIComponent(term.shellPaneId)}` +
          `&paneId=${encodeURIComponent(term.shellPaneId)}`;
      }
    }
    if (!state.terminalUrl) {
      throw new Error(
        'perf-cdp-driver setup requires a shell-backed terminal fixture (start native-stream-stack.mts with NATIVE_STREAM_SEED_TERMINALS>=1 and NATIVE_STREAM_TERMINAL_SHELL=1).',
      );
    }
    writeState(state);
    console.log(JSON.stringify({ ok: true, command, state }));
    return;
  }

  if (command === 'trigger-runs-refresh') {
    // Mutating runs on the sandbox gateway broadcasts a real `resource.changed` event so
    // Companion fetches a fresh `run.list` RPC response inside the Runs List capture window.
    const seeded = await controlFetch('/seed-run', 'POST');
    if (!seeded?.runId) throw new Error('Sandbox /seed-run did not return a runId.');
    console.log(JSON.stringify({ ok: true, command, runId: seeded.runId }));
    return;
  }

  if (command === 'open') {
    const state = readState();
    const route = arg ?? 'runs';
    let url = `${scheme}://${route}`;
    if (route === 'run-detail') {
      if (!state.runId) throw new Error('Cannot open run-detail: missing state.runId.');
      url = `${scheme}://run/${encodeURIComponent(state.runId)}`;
    } else if (route === 'chat') {
      if (!state.sessionId) throw new Error('Cannot open chat: missing state.sessionId.');
      url = `${scheme}:///native?sessionId=${encodeURIComponent(state.sessionId)}&executionNodeId=local`;
    } else if (route === 'terminal') {
      if (!state.terminalUrl) throw new Error('Cannot open terminal: missing state.terminalUrl.');
      url = state.terminalUrl;
    }
    openUrl(url);
    console.log(JSON.stringify({ ok: true, command, route, url }));
    return;
  }

  if (command === 'trigger-chat-stream') {
    const before = await controlFetch('/read', 'GET');
    const beforeCommands = Number(before?.commands ?? 0);
    // Start a synthetic streaming turn; abort only on timeout (the server keeps streaming),
    // never swallow connection/HTTP failures.
    let triggerError = null;
    try {
      await controlFetch('/seed?turns=1', 'POST', AbortSignal.timeout(400));
    } catch (error) {
      if (!(error instanceof Error && error.name === 'TimeoutError')) triggerError = error;
    }
    if (triggerError) throw triggerError;
    // Prove the turn actually started or completed on the sandbox gateway.
    let verified = false;
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const current = await controlFetch('/read', 'GET');
      if (current?.state === 'running' || Number(current?.commands ?? 0) > beforeCommands) {
        verified = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!verified) {
      throw new Error('Sandbox chat stream did not start after POST /seed?turns=1.');
    }
    console.log(JSON.stringify({ ok: true, command, beforeCommands, verified }));
    return;
  }

  if (command === 'trigger-terminal-burst') {
    const state = readState();
    const tmuxDir = process.env.PERF_CDP_TMUX_DIR ?? state.tmuxDir ?? '';
    const tmuxSocket = process.env.PERF_CDP_TMUX_SOCKET ?? state.tmuxSocket ?? '';
    const session = process.env.PERF_CDP_TMUX_SESSION ?? state.tmuxSession ?? 'perf-shell';
    if (!tmuxDir || !existsSync(tmuxDir)) {
      throw new Error('Cannot run terminal burst: missing PERF_CDP_TMUX_DIR sandbox directory.');
    }
    const env = sandboxTmuxEnv(tmuxDir);
    const paneId = execFileSync(
      'tmux',
      sandboxTmuxArgs(tmuxDir, tmuxSocket, ['display-message', '-p', '-t', session, '#{pane_id}']),
      { env, encoding: 'utf8' },
    ).trim();
    if (!/^%\d+$/u.test(paneId)) {
      throw new Error(`Sandbox tmux session "${session}" did not resolve to a live pane.`);
    }
    const marker = `PERF_BURST_${Date.now()}`;
    execFileSync(
      'tmux',
      sandboxTmuxArgs(tmuxDir, tmuxSocket, [
        'send-keys',
        '-t',
        paneId,
        `seq 1 80; echo ${marker}`,
        'Enter',
      ]),
      { env, stdio: 'ignore' },
    );
    // Confirm the shell pane actually executed the burst and printed the marker.
    let markerVisible = false;
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const captured = execFileSync(
        'tmux',
        sandboxTmuxArgs(tmuxDir, tmuxSocket, ['capture-pane', '-p', '-t', paneId]),
        { env, encoding: 'utf8' },
      );
      if (captured.includes(marker)) {
        markerVisible = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!markerVisible) {
      throw new Error(`Sandbox terminal pane "${paneId}" did not echo burst marker ${marker}.`);
    }
    console.log(JSON.stringify({ ok: true, command, session, paneId, marker, markerVisible }));
    return;
  }

  console.error(
    'Usage: node scripts/agentic/perf-cdp-driver.mjs <setup|open <route>|trigger-runs-refresh|trigger-chat-stream|trigger-terminal-burst>',
  );
  process.exit(1);
}

await main();
