// The session health alert, the one-click rollover and the archived lane fold, end to end: a private
// gateway, native sessions on the fixture runner, the built UI, and real clicks in headless Chrome.
// Needs a current build: yarn --cwd apps/command-center/ui build
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-session-rollover.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

import { fixture, log, open, resize, runProof, until } from './lib/sessions-proof-stack.mjs';
import { pointerGestureEvents } from './cdp-pointer.mjs';

const MIB = 1024 * 1024;
const LIMIT = 512 * MIB;
const STATE = `const view=all.find(e=>e.tagName==='NATIVE-SESSION-VIEW');
  const lane=e=>e.dataset.pinnedLane.split('/')[1];
  return {selected:view?.selectedId??'',
    bytes:view?.session?.journalBytes??0,
    composer:Boolean(id('native-message')),
    alert:text(id('native-session-health-banner')??id('native-session-health-pill')),
    strip:Boolean(id('native-session-health-banner')),meter:text(id('native-context-meter-toggle')),
    started:view?.session?.startedAt??'',runner:view?.session?.runner??'',
    cost:view?.session?.liveUsage?.costUsd??0,details:Boolean(id('native-session-health-details')),rollover:text(id('native-session-rollover-open')),
    panel:text(id('native-session-rollover')),error:text(id('native-session-rollover-error')),
    confirm:text(id('native-session-rollover-confirm')),
    lanes:all.filter(e=>e.dataset?.pinnedLane&&shown(e)).map(lane),
    archived:text(id('pinned-archived-lanes-toggle'))};`;

const journal = (id) => path.join(fixture.root, 'sessions', `${id}.journal`);
/** Grows an idle session's journal to exactly `size` with entries that record nothing. */
function growJournal(id, size) {
  for (let left = size - statSync(journal(id)).size; left > 0; ) {
    // Never leave less than the shortest entry, `{}` and its newline, for the last line.
    const line = left <= MIB ? left : Math.min(MIB, left - 3);
    appendFileSync(journal(id), `{${' '.repeat(line - 3)}}\n`);
    left -= line;
  }
  assert.equal(statSync(journal(id)).size, size);
}

await runProof(
  'apps/command-center/scripts/session-rollover-proof-fixture.mts',
  STATE,
  async ({ call, page, drive, runs: { lead, healthy, full } }) => {
    const { click, reach, shot, read } = drive;
    const target = (sessionId) => ({ sessionId, executionNodeId: 'local' });
    const sessions = async () => (await call('native.session.list', {})).sessions;
    const info = async (id) => (await sessions()).find((session) => session.id === id);
    const start = async (params) => {
      const { session } = await call('native.session.ensure', {
        sessionId: crypto.randomUUID(),
        runner: 'codex',
        cwd: fixture.cwd,
        approvalMode: 'ask',
        ...params,
      });
      await until(
        async () => (await info(session.id))?.state === 'idle',
        `${params.name ?? 'lead'} idle`,
      );
      return session.id;
    };
    // Padding is no event, so a turn follows it: that is what tells the page the session changed.
    const grow = async (id, size) => {
      growJournal(id, size);
      const { turnCount = 0 } = await info(id);
      await call('native.session.send', {
        ...target(id),
        commandId: crypto.randomUUID(),
        text: 'short turn',
      });
      await until(async () => {
        const now = await info(id);
        return now.state === 'idle' && now.turnCount > turnCount;
      }, 'turn done');
      return (await info(id)).journalBytes;
    };
    const under = (laneLabel) => ({
      name: laneLabel,
      hierarchy: { parentSessionId: lead, parentExecutionNodeId: 'local', laneLabel },
    });
    const chat = (id) => open({ page }, `#native?sessionId=${id}&executionNodeId=local`);
    const openRollover = async () => {
      await click("id('native-session-health-pill')");
      await reach((s) => s.details && s.rollover, 'health details');
      await click("id('native-session-rollover-open')");
      // The details give way, so the confirmation is never pushed off a short screen.
      await reach((s) => s.panel && !s.details, 'the confirmation alone');
    };
    const results = {};

    // A name is checked against the running host, which the first session starts.
    await start({ sessionId: lead });
    await call('native.session.rename', { ...target(lead), name: 'proof-lead' });
    const live = await start({ ...under('Lane 7: live-lane'), env: { PROOF_MODE: '1' } });
    const recent = await start(under('recent-lane'));
    await call('native.session.close', target(recent));
    const ids = (await sessions()).map((session) => session.id);
    const old = ids.filter((id) => id.startsWith('2222222'));
    assert.equal(old.length, 2, 'the seeded lanes are listed');
    log('sessions seeded');

    // 0. Age, spend and a 61 MB log are no reason to interrupt; a nearly full context is.
    const viewports = [
      ['desktop-1440', 1440, 900, false],
      ['phone-390', 390, 844, true],
    ];
    for (const [name, ...size] of viewports) {
      await resize(page, ...size);
      await chat(healthy);
      const quiet = await reach((s) => s.selected === healthy && /13%/.test(s.meter), 'meter 13%');
      assert.equal(quiet.runner, 'antigravity');
      assert.equal(Math.round(quiet.bytes / MIB), 61);
      assert.equal(quiet.cost, 250);
      const hours = Math.round((Date.now() - Date.parse(quiet.started)) / 3_600_000);
      // Only macOS lets the fixture backdate a journal's birth; elsewhere only spend is proven here.
      if (process.platform === 'darwin') assert.equal(hours, 34);
      else log('age not proven: this system cannot backdate a journal');
      assert.deepEqual([quiet.alert, quiet.strip, quiet.rollover], ['', false, '']);
      await shot(`old-healthy-${name}`);
      await chat(full);
      const alert = await reach((s) => s.selected === full && s.strip, 'context alert');
      assert.match(alert.alert, /^88% ctx/);
      await shot(`old-full-${name}`);
      results[name] = { healthy: quiet, full: alert };
    }
    log('an old or costly session stays quiet');

    // 1. Just under 512 MiB: nothing to see.
    await resize(page, 1280, 860, false);
    const below = await grow(lead, LIMIT - MIB);
    assert.ok(below > LIMIT - MIB && below <= LIMIT, `${below} is just under`);
    await chat(lead);
    results.belowLimit = await reach(
      (s) => s.composer && s.bytes >= below && s.bytes <= LIMIT,
      'chat under 512 MiB',
    );
    assert.deepEqual([results.belowLimit.alert, results.belowLimit.rollover], ['', '']);
    await shot('under-512-mib');

    // 2. Lanes closed over 24 hours ago fold behind one row; everything else stays.
    await click('document.querySelector(\'.fa-nav-toggle[title="Expand sidebar"]\')');
    await click("named('BUTTON','+ Pin')");
    await click("id('pinned-child-lanes-toggle')");
    const folded = await reach((s) => s.archived === '+2 archived', 'archived lanes folded');
    assert.deepEqual(folded.lanes.toSorted(), [live, recent].toSorted());
    await shot('lanes-folded');
    await click("id('pinned-archived-lanes-toggle')");
    const unfolded = await reach((s) => s.archived === 'Hide archived', 'archived lanes shown');
    assert.deepEqual(unfolded.lanes.toSorted(), [live, recent, ...old].toSorted());
    await shot('lanes-unfolded');
    await click("id('pinned-archived-lanes-toggle')");
    await reach((s) => s.archived === '+2 archived' && s.lanes.length === 2, 'folded again');
    results.lanes = { folded: folded.lanes.length, unfolded: unfolded.lanes.length };
    log('lane fold');

    // 3. Past it, the alert names the size and offers the rollover, on a phone too.
    const large = await grow(lead, 640 * MIB);
    for (const [name, ...size] of [
      ['phone', 375, 812, true],
      ['desktop', 1280, 860, false],
    ]) {
      await resize(page, ...size);
      await chat(lead);
      const alert = await reach((s) => s.bytes >= large && s.alert, `${name} alert`);
      assert.match(alert.alert, /^640 MB/);
      assert.doesNotMatch(alert.alert, /too large|crash|memory/i);
      await shot(`${name}-alert`);
      // A growing log with a healthy context is a bare pill; its details hold the rollover.
      assert.deepEqual([alert.strip, alert.rollover], [false, '']);
      await openRollover();
      const asked = await reach((s) => s.panel, `${name} confirmation`);
      assert.match(asked.panel, /Replace session "proof-lead"\?/);
      assert.ok(asked.panel.includes(`${fixture.cwd} on local · codex`), asked.panel);
      assert.match(asked.panel, /640\.\d MB log/);
      assert.match(asked.panel, /1 open child lane keeps running/);
      // On screen and pressable as it opens, without scrolling to it.
      const over = await read(`const e=id('native-session-rollover-confirm');
        const b=e.getBoundingClientRect(),x=b.left+b.width/2,y=b.top+b.height/2;
        return x<innerWidth&&y>0&&y<innerHeight?hit(x,y,e):'off screen at '+y;`);
      assert.equal(over, '', `${name} confirmation is reachable`);
      await shot(`${name}-confirmation`);
      results[name] = { alert: alert.alert, confirmation: asked.panel };
    }
    assert.equal((await sessions()).length, ids.length, 'asking starts nothing');
    log('alert and confirmation');

    // 4. Two presses in a row: one successor, seeded, named, and open; the old session closed.
    const bytes = statSync(journal(lead)).size;
    const at = await read(`const b=id('native-session-rollover-confirm').getBoundingClientRect();
      return {x:b.left+b.width/2,y:b.top+b.height/2};`);
    await Promise.all(
      [...pointerGestureEvents(at), ...pointerGestureEvents(at)].map((event) =>
        page.session.call('Input.dispatchMouseEvent', event),
      ),
    );
    const arrived = await reach(
      (s) => s.selected && s.selected !== lead && s.composer,
      'successor',
    );
    const added = (await sessions()).filter((session) => !ids.includes(session.id));
    assert.deepEqual(
      added.map((session) => session.id),
      [arrived.selected],
    );
    const [successor] = added;
    assert.equal(arrived.hash.includes(successor.id), true);
    assert.equal(successor.name, 'proof-lead');
    assert.equal(successor.cwd, (await info(lead)).cwd);
    const source = await info(lead);
    assert.equal(source.state, 'closed');
    assert.ok(source.closedAt);
    assert.ok(existsSync(journal(lead)) && statSync(journal(lead)).size >= bytes, 'journal kept');
    const brief = readFileSync(path.join(fixture.cwd, 'inputs'), 'utf8');
    for (const part of [lead, fixture.cwd, 'proof-lead', live, 'live-lane'])
      assert.ok(brief.includes(part), `the brief has ${part}`);
    for (const id of [...old, recent]) assert.ok(!brief.includes(id), 'no closed lane in it');
    assert.deepEqual([arrived.alert, arrived.panel], ['', '']);
    assert.equal((await info(live)).state, 'idle', 'the open lane was left alone');
    await shot('successor');
    results.rollover = { source: source.state, successors: added.length, brief };
    log('rolled over', successor.id);

    // 5. A lane rolled over stays a lane: its parent link lives in the gateway, not on its host.
    await grow(live, 600 * MIB);
    await chat(live);
    await openRollover();
    // The host keeps no environment values to pass on, so the reader is told before confirming.
    await reach((s) => s.panel.includes('its own environment values'), 'environment warning');
    await click("id('native-session-rollover-confirm')");
    const lane = await reach((s) => s.selected && s.selected !== live && s.composer, 'new lane');
    const moved = await info(lane.selected);
    assert.equal(moved.hierarchy?.parentSessionId, lead);
    // The successor is renamed: its lane keeps the number, not the old description.
    assert.equal(moved.hierarchy.laneLabel, 'Lane 7');
    assert.equal((await info(live)).state, 'closed');
    log('lane rolled over');

    // 6. A start the host refuses is shown, and the old session stays open.
    const gone = path.join(fixture.cwd, 'gone');
    mkdirSync(gone);
    const stuck = await start({ name: 'proof-stuck', cwd: gone });
    await grow(stuck, 600 * MIB);
    rmSync(gone, { recursive: true });
    await chat(stuck);
    await openRollover();
    await click("id('native-session-rollover-confirm')");
    const refused = await reach((s) => s.error, 'refused start');
    assert.equal(refused.confirm, 'Retry');
    assert.equal(refused.selected, stuck);
    assert.equal((await info(stuck)).state, 'idle');
    await shot('refused');
    results.refused = refused.error;
    log('refusal shown', refused.error);
    return results;
  },
  { built: true },
);
