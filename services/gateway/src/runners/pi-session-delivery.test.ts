import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildPiSessionIdentityCommand, createPiHookObservability } from './pi-observability.js';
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
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pi-delivery-')));
    const session = `pi-delivery-${process.pid}`;
    const tmux = (...args: string[]) =>
      execFileSync('tmux', ['-S', tmuxSandbox!, '-f', '/dev/null', ...args], {
        encoding: 'utf8',
        timeout: 3_000,
      }).trim();
    tmux('new-session', '-d', '-s', session, 'sleep 30');
    t.after(() => {
      tmux('kill-session', '-t', `=${session}`);
      rmSync(root, { recursive: true, force: true });
    });
    const paneId = tmux('list-panes', '-t', session, '-F', '#{pane_id}');
    // A WARM workspace reuses a session created in an earlier checkout.
    const header = { type: 'session', id: uuid, cwd: '/previous/owned/checkout' };
    const sessionPath = path.join(root, `${stem}.jsonl`);
    writeFileSync(sessionPath, JSON.stringify(header) + '\n');
    const obs = path.join(root, 'obs');
    const stop = (paneSession = stem) => {
      for (const [dir, key, id] of [
        ['sessions', stem, stem],
        ['panes', paneId, paneSession],
      ]) {
        mkdirSync(path.join(obs, dir), { recursive: true });
        const record = { hook_event_name: 'Stop', session_id: id, transcript_path: sessionPath };
        writeFileSync(
          path.join(obs, dir, `${encodeURIComponent(key)}.json`),
          JSON.stringify({
            ...record,
            tmuxPane: paneId,
            observedAt: Date.now(),
            turnActive: false,
            turnStartedAt,
          }),
        );
      }
    };
    stop();
    const vars = makeVars({
      machine: 'local',
      host: 'localhost',
      remoteRepo: root,
      session,
      runnerObservabilityDir: obs,
    });
    const read = (id: string) =>
      createPiHookObservability().getSessionDeliveryState(vars, session, id, sessionPath);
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
