// Which turn ends of a child wake its parent, for prove-child-callbacks: one real child per row of
// the table in ADR-079 section 5, each reporting with the real `farmslot work`.
import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { env, fixture, log, until } from './sessions-proof-stack.mjs';

env.XDG_STATE_HOME = path.join(fixture.cwd, 'work-state');
const workRoot = ({ id }) => path.join(env.XDG_STATE_HOME, 'observable-work', 'v1', 'sessions', id);

/** Waits for every case, so one failure is not buried under the others' closed connections. */
async function together(cases) {
  const ended = await Promise.allSettled(cases);
  const failed = ended.flatMap(({ reason }) => (reason ? [reason] : []));
  if (failed.length) throw new AggregateError(failed, failed.map(String).join('\n'));
  return ended.map(({ value }) => value);
}

/** `tools` are the proof's own: its CLI, what the parent's runner received, and the links records. */
export async function proveRollup({ parent, child, cli, wakes, received, release, linksOf }) {
  const expected = new Map();
  /** Every message about the child so far, in order, as the status each one names. */
  const statuses = (name) => wakes(name).map((line) => /^\[from: .*? \| (\w+)\]/.exec(line)?.[1]);
  const expectWakes = async (name, ...wanted) => {
    expected.set(name, wanted);
    await until(
      () => statuses(name).length >= wanted.length,
      `${name}: ${wanted.join(', ') || 'nothing'}`,
      60_000,
    );
    assert.deepEqual(statuses(name), wanted, name);
  };
  /** `farmslot work`, without waiting for anybody to read it. */
  const write = async (session, verb, ...args) => {
    const target = session.unit ? [session.unit.id, '--if-seq', String(session.unit.seq)] : [];
    const scope = { session: session.id, workRoot: workRoot(session) };
    const unit = verb === 'init' ? [] : target;
    session.unit = (await cli(['work', verb, ...unit, ...args], scope)).snapshot;
  };
  const work = async (session, ...args) => {
    await write(session, ...args);
    // The host follows the file: wait until it reports this revision.
    const read = { sessionId: session.id, executionNodeId: 'local', limit: 1 };
    await until(
      async () =>
        (await cli(['rpc', 'native.session.read', JSON.stringify(read)])).session.observableWork
          ?.seq === session.unit.seq,
      `${session.name}: the host shows its work`,
    );
  };
  const begin = (session, state = 'running', put = work) => {
    const steps = ['--step', 'Read', '--step', 'Write', '--state', state];
    return put(session, 'init', '--title', `${session.name} unit`, ...steps);
  };
  const lane = async (name, { state, flags = [] } = {}) => {
    const session = Object.assign(await child(name, ...flags), { name });
    await begin(session, state);
    return session;
  };
  /** One whole turn, sent by the operator or `from` the parent; `during` runs while a held one does. */
  const turn = async (session, text, { from, during } = {}) => {
    const before = linksOf(session.id).settlement?.settledTurn;
    await cli(['chat', 'send', session.id, '--message', text], from ? { session: from } : {});
    await during?.();
    await until(
      () => {
        const { settledTurn, input } = linksOf(session.id).settlement;
        return !input && settledTurn !== before;
      },
      `${session.name}: '${text}' is settled`,
      60_000,
    );
  };
  /** A turn in which the child does `during`, and which ends right after that. */
  const turnWith = async (session, during) => {
    const text = `held ${session.name}`;
    await turn(session, text, {
      async during() {
        await during();
        release(text);
      },
    });
  };
  const quiet = (session) => linksOf(session.id).settlement.quiet;

  const rows = {
    async running() {
      const session = await lane('goes-on');
      await turn(session, 'step one');
      await turn(session, 'step two');
      assert.ok(quiet(session), 'the gateway keeps an eye on it');
      await expectWakes('goes-on');
      return session;
    },
    async queued() {
      const session = await lane('not-started', { state: 'queued' });
      await turn(session, 'look around');
      await expectWakes('not-started');
      return session;
    },
    async blocked() {
      const session = await lane('blocks');
      const ask = (question) =>
        work(session, 'put', '--ask', question, '--choice', 'a=One', '--choice', 'b=Two');
      await ask('Which port?');
      await turn(session, 'ask once');
      await expectWakes('blocks', 'idle');
      assert.match(wakes('blocks')[0], /Work: 0\/2 blocked/);
      await turn(session, 'still blocked');
      await expectWakes('blocks', 'idle');
      await work(session, 'reply', 'a');
      await turn(session, 'answered, not resolved');
      await expectWakes('blocks', 'idle');
      await work(session, 'resolve', 'accept', 'running');
      // The same words, but another question.
      await ask('Which port?');
      await turn(session, 'ask again');
      await expectWakes('blocks', 'idle', 'idle');
    },
    async noUnit() {
      // Its first unit is written just before the turn ends, as agents do.
      const session = Object.assign(await child('begins'), { name: 'begins' });
      await turn(session, 'no unit yet');
      await expectWakes('begins', 'idle');
      await turnWith(session, () => begin(session, 'running', write));
      await expectWakes('begins', 'idle');
    },
    async replaced() {
      const session = await lane('moves-on');
      await turnWith(session, async () => {
        await write(session, 'put', '--state', 'done');
        await begin(session, 'running', write);
      });
      await expectWakes('moves-on', 'idle');
      assert.match(wakes('moves-on')[0], /running.*Last finished: "moves-on unit" \(done\)/);
      await turn(session, 'go on');
      await expectWakes('moves-on', 'idle');
    },
    async finished() {
      await Promise.all(
        ['done', 'failed', 'cancelled'].map(async (state) => {
          const name = `ends-${state}`;
          const session = await lane(name);
          await turn(session, `begin ${state}`);
          await work(session, 'put', '--state', state);
          await turn(session, `end ${state}`);
          await expectWakes(name, 'idle');
          assert.ok(wakes(name)[0].includes(`0/2 ${state}`), wakes(name)[0]);
          await turn(session, `after ${state}`);
          await expectWakes(name, 'idle');
          if (state !== 'done') return;
          await begin(session);
          await work(session, 'put', '--state', state);
          await turn(session, 'another unit');
          await expectWakes(name, 'idle', 'idle');
        }),
      );
    },
    async late() {
      // The unit ends only after the turn did, as when the host's read of it was behind.
      const session = await lane('late-news');
      await turn(session, 'finish soon');
      await work(session, 'put', '--state', 'done');
      await expectWakes('late-news', 'idle');
    },
    async answer() {
      const session = await lane('answers');
      await turn(session, 'what is the state?', { from: parent.id });
      await expectWakes('answers', 'idle');
      // The next turn is not the parent's.
      await turn(session, 'carry on');
      await expectWakes('answers', 'idle');
    },
    async report() {
      const session = await lane('reports');
      await cli(['chat', 'send', session.id, '--message', 'held report']);
      await cli(['chat', 'send', '--parent', '--message', 'Half way.'], { session: session.id });
      release('held report');
      await until(() => received().includes('[from: reports] Half way.'), 'the report arrives');
      await until(() => linksOf(session.id).settlement.settledTurn, 'its turn is settled');
      await expectWakes('reports');
    },
    async echo() {
      // It reported a finished unit, and is then woken by somebody else.
      const session = await lane('echoes');
      await turnWith(session, async () => {
        await write(session, 'put', '--state', 'done');
        await cli(['chat', 'send', '--parent', '--message', 'DONE.'], { session: session.id });
      });
      await turn(session, 'a late reviewer');
      await turn(session, 'another one');
      await expectWakes('echoes');
      assert.equal(received().filter((line) => line === '[from: echoes] DONE.').length, 1);
    },
    async failed() {
      const session = await lane('breaks');
      await turn(session, 'break it');
      await expectWakes('breaks', 'failed');
    },
    async closed() {
      const session = await lane('closes');
      await cli(['chat', 'send', session.id, '--message', 'held close']);
      await until(() => linksOf(session.id).settlement.openTurn, 'its turn runs');
      await close(session);
      await expectWakes('closes', 'closed');
    },
    async approval() {
      const session = await lane('approves', { flags: ['--approval-mode', 'ask'] });
      await cli(['chat', 'send', session.id, '--message', 'approval']);
      await expectWakes('approves', 'waiting');
      assert.match(wakes('approves')[0], /is waiting on approval/);
    },
    async question() {
      const session = await lane('questions');
      await cli(['chat', 'send', session.id, '--message', 'question']);
      await expectWakes('questions', 'waiting');
      assert.ok(wakes('questions')[0].includes('Which one?'), wakes('questions')[0]);
    },
  };
  const parentRow = async () => {
    const { sessions } = await cli(['chat', 'list']);
    return sessions.find(({ id }) => id === parent.id);
  };
  const parentRests = () =>
    until(
      async () => {
        const { status, queuedCount } = await parentRow();
        return status === 'idle' && !queuedCount;
      },
      'the parent has read everything',
      60_000,
    );
  const close = ({ id }) =>
    cli([
      'rpc',
      'native.session.close',
      JSON.stringify({ sessionId: id, executionNodeId: 'local' }),
    ]);

  /** Children closed while what they caused still waits behind the parent's running turn. */
  async function proveClosed() {
    const [shut, told, cut] = await Promise.all(
      ['shuts', 'tells', 'cuts'].map((name) => lane(name)),
    );
    await cli(['chat', 'send', parent.id, '--message', 'held parent']);
    await until(async () => (await parentRow()).status === 'running', 'the parent is busy');
    await Promise.all([
      (async () => {
        await work(shut, 'put', '--state', 'done');
        await turn(shut, 'finish and stop');
      })(),
      turnWith(told, () =>
        cli(['chat', 'send', '--parent', '--message', 'READY.'], { session: told.id }),
      ),
      cli(['chat', 'send', cut.id, '--message', 'held cut']),
    ]);
    await until(async () => (await parentRow()).queuedCount === 2, 'a notice and a report wait');
    await until(() => linksOf(cut.id).settlement.openTurn, 'its turn runs');
    await Promise.all([shut, told, cut].map(close));
    await until(() => !linksOf(shut.id).settlement.closed, 'the closed child is dealt with');
    await until(() => linksOf(cut.id).settlement.settledTurn, 'the cut turn is settled');
    await until(async () => (await parentRow()).queuedCount === 2, 'a report and a close wait');
    release('held parent');
    await expectWakes('cuts', 'closed');
    await expectWakes('tells');
    await expectWakes('shuts');
    await until(() => received().includes('[from: tells] READY.'), 'the report is kept');
    log('closed children', 'idle notice taken back; report and mid-turn close kept');
  }

  const started = Date.now();
  const stall = ['stalls', 'watched', 'recent', 'led'].map(async (name) => {
    const session = await lane(name);
    await turn(session, `start ${name}`);
    await expectWakes(name);
    return session;
  });
  const [stalls, watched, recent, led, running, queued] = await together([
    ...stall,
    ...Object.values(rows).map((prove) => prove()),
  ]);
  await cli(['chat', 'watch', watched.id, '--after', '2h', '--label', 'nightly']);
  log('rollup table', `${Object.keys(rows).length} rows in ${Date.now() - started} ms`);

  const { children } = await cli(['chat', 'children'], { session: parent.id });
  const row = ({ id }) => children.find(({ sessionId }) => sessionId === id);
  assert.equal(row({ id: parent.id }), undefined, 'the parent is not its own child');
  const shown = row(running);
  assert.deepEqual(
    [shown.name, shown.state, shown.work, shown.watches],
    [
      'goes-on',
      'idle',
      { title: 'goes-on unit', state: 'running', done: 0, total: 2, step: 'Read' },
      [],
    ],
  );
  assert.ok(shown.idleMs > 0 && shown.idleMs < 600_000, `idle for ${shown.idleMs} ms`);
  assert.equal(row(queued).work.state, 'queued');
  assert.deepEqual(
    row(watched).watches.map(({ label }) => label),
    ['nightly'],
  );
  assert.equal(children.filter(({ needsAnswer }) => needsAnswer).length, 3, 'asks are marked');
  log('chat children', `${children.length} rows`);

  const aged = (settlement, minutes) => ({
    ...settlement,
    quiet: { since: new Date(Date.now() - minutes * 60_000).toISOString(), reads: 3 },
  });
  return {
    expected,
    /** While the gateway is down: the same silence, but older, and one lane that leads a run. */
    age(edit) {
      for (const session of [stalls, watched, queued])
        edit(session.id, (record) => ({ settlement: aged(record.settlement, 31) }));
      edit(recent.id, (record) => ({ settlement: aged(record.settlement, 29) }));
      edit(led.id, () => ({ leadDriven: { runId: 'proof-run' } }));
    },
    async proveStall() {
      await expectWakes('stalls', 'stalled');
      assert.match(wakes('stalls')[0], /idle for 30 minutes with its work still running/);
      await until(() => !quiet(stalls) && !quiet(queued), 'both are looked at once');
      assert.ok(quiet(recent) && quiet(watched), 'too early, and a watch will wake it');
      // A lead-driven worker keeps its message at each turn end, whatever its work says.
      await turn(led, 'report to the lead');
      await expectWakes('led', 'idle');
      const { children: now } = await cli(['chat', 'children', parent.id]);
      const { watches } = now.find(({ sessionId }) => sessionId === watched.id);
      await cli(['chat', 'unwatch', watches[0].id]);
      await expectWakes('watched', 'stalled');
      // Whatever still waits in the parent's queue would be a message too many.
      await parentRests();
      await proveClosed();
      await parentRests();
      await delay(1_000);
      const heard = [...expected.keys()].map((name) => [name, statuses(name)]);
      assert.deepEqual(Object.fromEntries(heard), Object.fromEntries(expected));
      log('stall check', 'once after 30 minutes, not with a watch, not before');
      return Object.fromEntries(expected);
    },
  };
}
