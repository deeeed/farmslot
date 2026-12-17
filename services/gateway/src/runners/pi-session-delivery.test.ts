import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { submitRunnerPrompt } from './registry/input-transport.js';
import { buildPiSessionIdentityCommand, createPiHookObservability } from './pi-observability.js';
import { readRunnerPromptAcceptance } from './prompt-delivery-evidence.js';
import { makeVars } from './test-fixtures.js';

const uuid = '01a28414-6a8e-748b-a60b-b3e3b9ad909f';
const stem = `2026-12-17T12-57-40-239Z_${uuid}`;
const turnStartedAt = 1_700_000_000_000;
// Production tmux reads reach only the runner's private server through TMUX_TMPDIR.
const tmuxSandbox = process.env.FARMSLOT_TMUX_SANDBOX;
const isolated =
  !process.env.TMUX &&
  Boolean(process.env.TMUX_TMPDIR) &&
  tmuxSandbox === `${process.env.TMUX_TMPDIR}/tmux-${process.getuid?.() ?? 0}/default`;

/** A real tmux pane, Pi transcript and stem-keyed hook snapshots, as the Pi extension writes them. */
function piWorkspace(t: test.TestContext, headerCwd?: string) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pi-delivery-')));
  const session = `pi-delivery-${process.pid}-${path.basename(root)}`;
  const tmux = (...args: string[]) =>
    execFileSync('tmux', ['-S', tmuxSandbox!, '-f', '/dev/null', ...args], {
      encoding: 'utf8',
      timeout: 3_000,
    }).trim();
  const sessionPath = path.join(root, `${stem}.jsonl`);
  writeFileSync(
    sessionPath,
    JSON.stringify({ type: 'session', id: uuid, cwd: headerCwd ?? root }) + '\n',
  );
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

test('Pi transcript identity accepts only the header id of a regular session file', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pi-identity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, `${stem}.jsonl`);
  const read = (id: string, target = file) =>
    JSON.parse(
      execFileSync('bash', ['-c', buildPiSessionIdentityCommand(id, target)], { encoding: 'utf8' }),
    );
  writeFileSync(file, JSON.stringify({ type: 'session', id: uuid, cwd: '/elsewhere' }) + '\n');
  assert.deepEqual(read(uuid), { ok: true });
  assert.deepEqual(read('01a28414-0000-0000-0000-000000000000'), { ok: false });
  assert.deepEqual(read(uuid, path.join(root, 'missing.jsonl')), { ok: false });
  assert.deepEqual(read(uuid, root), { ok: false });
  writeFileSync(file, JSON.stringify({ type: 'message', id: uuid }) + '\n');
  assert.deepEqual(read(uuid), { ok: false });
  writeFileSync(file, '{"type":"session"');
  assert.deepEqual(read(uuid), { ok: false });
});

test(
  'Pi delivery state resolves a retained header id to its stem-keyed hook snapshot',
  { skip: !isolated },
  async (t) => {
    const { sessionPath, vars, session, stop } = piWorkspace(t, '/previous/owned/checkout');
    const observer = createPiHookObservability();
    const read = (id: string) => observer.getSessionDeliveryState(vars, session, id, sessionPath);
    const retained = await read(uuid);
    assert.equal(retained?.value, 'idle');
    assert.equal(retained?.confidence, 'high');
    assert.equal(retained?.sessionId, uuid);
    assert.equal(retained?.turnToken, `${uuid}:${turnStartedAt}`);
    const byStem = await read(stem);
    assert.equal(byStem?.value, 'idle');
    assert.equal(byStem?.sessionId, stem);
    assert.equal(byStem?.turnToken, `${stem}:${turnStartedAt}`);
    assert.equal(await read('01a28414-0000-0000-0000-000000000000'), null);
    stop('another-pi-session');
    assert.equal(await read(uuid), null);
  },
);

test(
  'Pi send and follow-up admission accept a retained header-id session binding',
  { skip: !isolated },
  async (t) => {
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
  },
);
