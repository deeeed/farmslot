import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { makeVars } from './test-fixtures.js';

const uuid = '01a28414-6a8e-748b-a60b-b3e3b9ad909f';
const stem = `2026-12-17T12-57-40-239Z_${uuid}`;
const turnStartedAt = 1_700_000_000_000;
// Production tmux calls use the default socket, so point it at a private server this file owns.
const tmuxDir = realpathSync(mkdtempSync('/tmp/pi-live-tmux-'));
delete process.env.TMUX;
delete process.env.TMUX_PANE;
process.env.TMUX_TMPDIR = tmuxDir;
const tmuxSocket = path.join(tmuxDir, `tmux-${process.getuid?.() ?? 0}`, 'default');
mkdirSync(path.dirname(tmuxSocket), { mode: 0o700 });
// Load the gateway only after its tmux environment points at the private server.
const { createPiHookObservability } = await import('./pi-observability.js');
const { readRunnerPromptAcceptance } = await import('./prompt-delivery-evidence.js');
const { submitRunnerPrompt } = await import('./registry/input-transport.js');
after(() => {
  // The server may never have started when setup failed; its status is not the result.
  spawnSync('tmux', ['-S', tmuxSocket, 'kill-server'], { stdio: 'ignore' });
  rmSync(tmuxDir, { recursive: true, force: true });
});

/** A real tmux pane, Pi transcript and stem-keyed hook snapshots, as the Pi extension writes them. */
function piWorkspace(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pi-delivery-live-')));
  const session = `pi-delivery-${process.pid}-${path.basename(root)}`;
  const tmux = (...args: string[]) =>
    execFileSync('tmux', ['-S', tmuxSocket, '-f', '/dev/null', ...args], {
      encoding: 'utf8',
      timeout: 3_000,
    }).trim();
  const sessionPath = path.join(root, `${stem}.jsonl`);
  writeFileSync(sessionPath, JSON.stringify({ type: 'session', id: uuid, cwd: root }) + '\n');
  // The pane echoes each submitted line into the transcript as Pi records a native user message.
  const pi = path.join(root, 'pi');
  const echo = `#!/usr/bin/env python3
import json,sys,datetime
for line in sys.stdin:
 row={'type':'message','id':'input','timestamp':datetime.datetime.now(datetime.timezone.utc).isoformat(),'message':{'role':'user','content':line.strip()}}
 open(sys.argv[1],'a').write(json.dumps(row)+'\\n')`;
  writeFileSync(pi, echo, { mode: 0o755 });
  tmux(
    'new-session',
    '-d',
    '-s',
    session,
    '-x',
    '200',
    '-y',
    '50',
    `sh -c '${pi} ${sessionPath}; :'`,
  );
  t.after(() => {
    tmux('kill-session', '-t', `=${session}`);
    rmSync(root, { recursive: true, force: true });
  });
  const paneId = tmux('list-panes', '-t', session, '-F', '#{pane_id}');
  const obs = path.join(root, 'obs');
  mkdirSync(path.join(obs, 'sessions'), { recursive: true });
  mkdirSync(path.join(obs, 'panes'), { recursive: true });
  const record = (sessionId = stem) =>
    JSON.stringify({
      hook_event_name: 'Stop',
      session_id: sessionId,
      transcript_path: sessionPath,
      tmuxPane: paneId,
      observedAt: Date.now(),
      turnActive: false,
      turnStartedAt,
    });
  const stop = (paneSession?: string) => {
    writeFileSync(path.join(obs, 'sessions', `${encodeURIComponent(stem)}.json`), record());
    writeFileSync(
      path.join(obs, 'panes', `${encodeURIComponent(paneId)}.json`),
      record(paneSession),
    );
  };
  stop();
  const vars = makeVars({
    machine: 'local',
    host: 'localhost',
    remoteRepo: root,
    repo: root,
    session,
    runnerObservabilityDir: obs,
  });
  return { session, sessionPath, vars, stop, tmux };
}

test('retained Pi header-id submitRunnerPrompt is sent, accepted in the transcript and settles on the Stop idle reading', async (t) => {
  const { sessionPath, vars, session, stop, tmux } = piWorkspace(t);
  const retained = { sessionId: uuid, sessionPath };
  const message = 'Address the new review';
  const since = Date.now() - 1000;
  const outcome = await submitRunnerPrompt(vars, session, 'pi', message, {
    timeoutMs: 3000,
    retainedSession: retained,
  });
  assert.equal(outcome, 'sent', tmux('capture-pane', '-p', '-t', session));
  // Follow-up admission settles on the same exact acceptance and an idle reading after it.
  stop();
  const observer = createPiHookObservability();
  const accepted = await readRunnerPromptAcceptance(
    observer,
    vars,
    session,
    message,
    since,
    retained,
  );
  assert.equal(accepted?.value, true);
  assert.equal(accepted?.exactPromptMatch, true);
  const state = await observer.getSessionDeliveryState(vars, session, uuid, sessionPath);
  assert.equal(state?.value, 'idle');
  assert.equal(state?.confidence, 'high');
  assert.ok(state.observedAt >= accepted.observedAt);
});
