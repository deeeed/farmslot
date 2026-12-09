#!/usr/bin/env node
// Helper driver for `perf-cdp-profile.recipe.json`.
// Opens Companion screens via platform deep links (iOS simctl or Android adb) and triggers
// realistic background chat streaming and terminal output bursts against an isolated sandbox
// gateway (`native-stream-stack.mts`). Never mutates app JS store state directly.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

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

async function controlPost(route) {
  if (!controlUrl) return null;
  const res = await fetch(`${controlUrl.replace(/\/$/, '')}${route}`, { method: 'POST' });
  if (!res.ok) throw new Error(`Control POST ${route} failed: HTTP ${res.status}`);
  return res.json();
}

async function main() {
  if (command === 'setup') {
    const state = readState();
    if (controlUrl && !state.sessionId) {
      const created = await controlPost('/session');
      if (created?.sessionId) state.sessionId = created.sessionId;
      await controlPost('/seed?turns=1').catch(() => undefined);
    }
    writeState(state);
    console.log(JSON.stringify({ ok: true, command, state }));
    return;
  }

  if (command === 'open') {
    const state = readState();
    const route = arg ?? 'runs';
    let url = `${scheme}://${route}`;
    if (route === 'run-detail' && state.runId) {
      url = `${scheme}://run/${encodeURIComponent(state.runId)}`;
    } else if (route === 'chat' && state.sessionId) {
      url = `${scheme}:///native?sessionId=${encodeURIComponent(state.sessionId)}&executionNodeId=local`;
    } else if (route === 'terminal' && state.terminalUrl) {
      url = state.terminalUrl;
    } else if (route === 'terminal') {
      url = `${scheme}://workers`;
    }
    openUrl(url);
    console.log(JSON.stringify({ ok: true, command, route, url }));
    return;
  }

  if (command === 'trigger-chat-stream') {
    if (controlUrl) {
      // Fire asynchronously with a short client timeout so the sandbox gateway starts streaming
      // the turn while this driver exits promptly into the bounded CDP capture window.
      await fetch(`${controlUrl.replace(/\/$/, '')}/seed?turns=1`, {
        method: 'POST',
        signal: AbortSignal.timeout(300),
      }).catch(() => undefined);
    }
    console.log(JSON.stringify({ ok: true, command }));
    return;
  }

  if (command === 'trigger-terminal-burst') {
    const tmuxDir = process.env.PERF_CDP_TMUX_DIR;
    const session = process.env.PERF_CDP_TMUX_SESSION ?? 'scratch-01';
    if (tmuxDir && existsSync(tmuxDir)) {
      execFileSync(
        'tmux',
        ['-f', `${tmuxDir}/tmux.conf`, 'send-keys', '-t', session, 'seq 1 80', 'Enter'],
        { env: { ...process.env, TMUX_TMPDIR: tmuxDir }, stdio: 'ignore' },
      );
    }
    console.log(JSON.stringify({ ok: true, command, session, burst: Boolean(tmuxDir) }));
    return;
  }

  console.error(
    'Usage: node scripts/agentic/perf-cdp-driver.mjs <setup|open <route>|trigger-chat-stream|trigger-terminal-burst>',
  );
  process.exit(1);
}

await main();
