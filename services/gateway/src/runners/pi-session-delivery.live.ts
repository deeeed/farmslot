import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { after } from 'node:test';

import { makeVars } from './test-fixtures.js';

// Production tmux calls use the default socket, so point it at a private server this file owns.
const root = realpathSync(mkdtempSync('/tmp/pi-delivery-live-'));
delete process.env.TMUX;
delete process.env.TMUX_PANE;
process.env.TMUX_TMPDIR = root;
const tmuxSocket = path.join(root, `tmux-${process.getuid?.() ?? 0}`, 'default');
mkdirSync(path.dirname(tmuxSocket), { mode: 0o700 });
// Load the gateway only after its tmux environment points at the private server.
const { createPiHookObservability } = await import('./pi-observability.js');
const { readRunnerPromptAcceptance } = await import('./prompt-delivery-evidence.js');
const { submitRunnerPrompt } = await import('./registry/input-transport.js');
after(() => {
  // The server may never have started when setup failed; its status is not the result.
  spawnSync('tmux', ['-S', tmuxSocket, 'kill-server'], { stdio: 'ignore' });
  rmSync(root, { recursive: true, force: true });
});

test('retained Pi header-id submitRunnerPrompt is sent, accepted in the transcript and settles on the Stop idle reading', async () => {
  const uuid = '01a28414-6a8e-748b-a60b-b3e3b9ad909f';
  const sessionPath = path.join(root, `2026-12-17T12-57-40-239Z_${uuid}.jsonl`);
  const stem = path.basename(sessionPath, '.jsonl');
  const session = 'pi-delivery-live';
  const tmux = (...args: string[]) =>
    execFileSync('tmux', ['-S', tmuxSocket, '-f', '/dev/null', ...args], {
      encoding: 'utf8',
      timeout: 3_000,
    }).trim();
  writeFileSync(sessionPath, JSON.stringify({ type: 'session', id: uuid, cwd: root }) + '\n');
  // A foreground `pi` echoes each submitted line into the transcript as a native user message.
  const pi = path.join(root, 'pi');
  writeFileSync(
    pi,
    `#!/usr/bin/env python3
import json,sys,datetime
for line in sys.stdin:
 row={'type':'message','id':'input','timestamp':datetime.datetime.now(datetime.timezone.utc).isoformat(),'message':{'role':'user','content':line.strip()}}
 open(sys.argv[1],'a').write(json.dumps(row)+'\\n')`,
    { mode: 0o755 },
  );
  tmux('new-session', '-d', '-s', session, `sh -c '${pi} ${sessionPath}; :'`);
  const paneId = tmux('list-panes', '-t', session, '-F', '#{pane_id}');
  const obs = path.join(root, 'obs');
  const stop = () => {
    const record = JSON.stringify({
      hook_event_name: 'Stop',
      session_id: stem,
      transcript_path: sessionPath,
      tmuxPane: paneId,
      observedAt: Date.now(),
      turnActive: false,
      turnStartedAt: 1_700_000_000_000,
    });
    for (const [dir, key] of [
      ['sessions', stem],
      ['panes', paneId],
    ]) {
      mkdirSync(path.join(obs, dir), { recursive: true });
      writeFileSync(path.join(obs, dir, `${encodeURIComponent(key)}.json`), record);
    }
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
