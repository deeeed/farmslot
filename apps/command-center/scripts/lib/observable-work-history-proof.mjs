// Two chats in one checkout, and the past units of one of them, for prove-observable-work-sessions.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';

import { env, log, open, resize } from './sessions-proof-stack.mjs';

export const chat = (session) => `#native?sessionId=${session.id}&executionNodeId=local`;
export const sessionRoot = ({ id }) =>
  path.join(env.XDG_STATE_HOME, 'observable-work', 'v1', 'sessions', id);

/** A second chat in the lane's own checkout: its units stay its own, and past ones can be opened. */
export async function proveHistory({ call, page, drive, farmslotIn, lane, repo }) {
  const { session } = await call('native.session.create', {
    runner: 'codex',
    cwd: repo,
    name: 'Sibling chat',
  });
  const farmslot = farmslotIn(session);
  const finish = async (title, note, proof = false) => {
    let { snapshot } = await farmslot('work', 'init', '--title', title, '--step', `${title} step`);
    const write = async (verb, args, ...command) => {
      const target = [snapshot.id, '--if-seq', String(snapshot.seq)];
      ({ snapshot } = await farmslot('work', verb, ...target, ...args, ...command));
    };
    await write('step', ['--step', '1', '--status', 'done', '--note', note]);
    if (proof) await write('prove', [], '--', process.execPath, '-e', '0');
    await write('put', ['--state', 'done']);
    return snapshot.id;
  };
  const first = await finish('First task', 'Noted first', true);
  await finish('Second task', 'Noted second');
  await open({ page }, chat(session));
  await drive.reach(
    (s) => s.strips.some((e) => e.item === 'Second task'),
    'the bar when just done',
  );
  assert.equal((await drive.state()).chip, '', 'no chip in the turn that finished it');
  await drive.shot('history-bar');
  await call('native.session.send', {
    sessionId: session.id,
    executionNodeId: 'local',
    commandId: 'newer-turn',
    text: 'hello',
  });
  await drive.reach((s) => s.chip === 'Work · 2 done', 'the chip after a newer turn');
  await drive.shot('history-chip');
  await drive.click("id('work-chip')");
  const both = await drive.reach((s) => s.inspector?.units.length === 2, 'both units listed');
  assert.match(both.inspector.units[0], /Second task Current/);
  assert.equal(both.inspector.title, 'Second task');
  await drive.click("ids('work-history-unit')[1]");
  await drive.reach((s) => s.inspector?.title === 'First task', 'the past unit');
  await drive.click(`ids('work-step')[0].querySelector('button')`);
  await drive.reach((s) => s.inspector.open[0]?.includes('Noted first'), 'its own steps');
  await drive.shot('history-past-unit');
  // Its evidence goes away while the chat's row stays the same: picking it again must notice.
  await drive.reach((s) => s.inspector.proof.startsWith('Verified'), 'the past proof holds');
  rmSync(path.join(sessionRoot(session), first, 'evidence'), { recursive: true });
  await drive.click("ids('work-history-unit')[0]");
  await drive.reach((s) => s.inspector.title === 'Second task', 'back to the current unit');
  await drive.click("ids('work-history-unit')[1]");
  await drive.reach(
    ({ inspector: { title, proof } }) =>
      title === 'First task' && proof && !proof.startsWith('Verified'),
    'the past proof without its evidence',
  );
  await resize(page, 375, 812, true);
  await drive.shot('history-phone');
  await resize(page, 1280, 860, false);
  await drive.click("id('work-inspector-close')");
  // The first chat of the checkout still shows its own unit.
  await open({ page }, chat(lane));
  await drive.reach(
    (s) => s.strips.some((e) => e.item === 'Write the fix'),
    'the lane keeps its unit',
  );
  log('history', 'two chats in one checkout keep their units apart');
}
