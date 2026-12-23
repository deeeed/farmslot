import assert from 'node:assert/strict';
import test, { mock, type TestContext } from 'node:test';

import { Methods } from '@farmslot/protocol';

import { slot, WALLET } from './home-data.fixtures';
import {
  answer,
  barText,
  control,
  has,
  mountHome,
  press,
  seed,
  sent,
  settle,
  type,
  visited,
} from './progress-home.fixtures';

mock.module('../review-dispatch/ReviewDispatchPicker', {
  namedExports: { ReviewDispatchPicker: () => null },
});

async function dispatchHome(t: TestContext, setUp?: () => void) {
  await seed({ slots: [slot('a-1'), slot('b-1', { machine: 'beta' })] });
  const home = await mountHome(() => {
    answer(Methods.CONFIG_SESSION_TRANSPORT_GET, () => ({ defaultTransport: 'tmux' }));
    setUp?.();
  });
  t.after(home.unmount);
  return home;
}

test('pasted tickets become one run each; a refused one stays with its reason and retries alone', async (t) => {
  const home = await dispatchHome(t);
  await type('TEAM-12, TEAM-13');
  assert.equal(control('home-bar-submit').disabled, false);
  await press('home-bar-submit');
  assert.deepEqual(sent(Methods.RUN_CREATE), [], 'the sheet opens before anything starts');
  let refuse = true;
  answer(Methods.RUN_CREATE, ({ ticketOrPr }) => {
    if (ticketOrPr === 'TEAM-13' && refuse) throw new Error('TEAM-13 is closed');
    return { run: { id: `run-${String(ticketOrPr)}` } };
  });
  await press('dispatch-submit');
  assert.match(home.text(), /TEAM-13 is closed/);
  assert.ok(has('dispatch-run-TEAM-12'));
  refuse = false;
  await press('dispatch-submit');
  assert.deepEqual(
    sent(Methods.RUN_CREATE).map(({ ticketOrPr, project, flowType, transport }) => [
      ticketOrPr,
      project,
      flowType,
      transport,
    ]),
    [
      ['TEAM-12', 'wallet', 'fix-bug', 'tmux'],
      ['TEAM-13', 'wallet', 'fix-bug', 'tmux'],
      ['TEAM-13', 'wallet', 'fix-bug', 'tmux'],
    ],
  );
  await press('dispatch-done');
  assert.equal(barText(), '', 'dispatched tickets leave the bar');
  assert.equal(has('dispatch-sheet'), false);
});

test('closing the sheet keeps tickets that have no run, and one can be taken out', async (t) => {
  await dispatchHome(t);
  await type('TEAM-12 TEAM-13');
  await press('home-bar-submit');
  await press('dispatch-remove-TEAM-12');
  assert.equal(has('dispatch-ticket-TEAM-12'), false);
  await press('dispatch-close');
  assert.equal(barText(), 'TEAM-13');
  await press('home-bar-submit');
  await press('dispatch-remove-TEAM-13');
  assert.equal(has('dispatch-sheet'), false, 'no ticket, no sheet');
});

test('node and slot limit reach the run, and a pull request asks where its review runs', async (t) => {
  const home = await dispatchHome(t);
  answer(Methods.RUN_CREATE, () => ({ run: { id: 'run-1' } }));
  await type('TEAM-12 https://github.com/acme/wallet/pull/9');
  await press('home-bar-submit');
  assert.match(home.text(), /Choose a node for the review/);
  assert.equal(control('dispatch-submit').disabled, true);
  await press('dispatch-pr-flow-pr-complete');
  await press('dispatch-node-beta');
  await press('dispatch-limit-sequential');
  await press('dispatch-submit');
  assert.deepEqual(
    sent(Methods.RUN_CREATE).map(({ ticketOrPr, flowType, allowedSlots }) => [
      ticketOrPr,
      flowType,
      allowedSlots,
    ]),
    [
      ['TEAM-12', 'fix-bug', ['b-1']],
      ['acme/wallet#9', 'pr-complete', ['b-1']],
    ],
  );
});

test('nothing starts before the default transport is known; native goes its own way', async (t) => {
  let reply: (value: unknown) => void = () => {};
  await dispatchHome(t, () =>
    answer(Methods.CONFIG_SESSION_TRANSPORT_GET, () => new Promise((resolve) => (reply = resolve))),
  );
  answer(Methods.RUN_CREATE_NATIVE, () => ({ run: { id: 'run-1' } }));
  await type('TEAM-12');
  await press('home-bar-submit');
  assert.equal(control('dispatch-submit').disabled, true);
  reply({ defaultTransport: 'native' });
  await settle();
  await press('dispatch-submit');
  assert.equal(sent(Methods.RUN_CREATE_NATIVE)[0]?.transport, 'native');
  await press('dispatch-run-TEAM-12');
  assert.deepEqual(visited, [{ pathname: '/run/[id]', params: { id: 'run-1' } }]);
});

test('a default transport that could not be read holds the runs until it is', async (t) => {
  let broken = true;
  const home = await dispatchHome(t, () =>
    answer(Methods.CONFIG_SESSION_TRANSPORT_GET, () => {
      if (broken) throw new Error('Gateway busy');
      return { defaultTransport: 'tmux' };
    }),
  );
  answer(Methods.RUN_CREATE, () => ({ run: { id: 'run-1' } }));
  await type('TEAM-12');
  await press('home-bar-submit');
  assert.match(home.text(), /How your runs start could not be read: Gateway busy/);
  assert.equal(control('dispatch-submit').disabled, true);
  broken = false;
  await press('dispatch-transport-retry');
  assert.equal(has('dispatch-transport-retry'), false);
  await press('dispatch-submit');
  assert.equal(sent(Methods.RUN_CREATE)[0]?.transport, 'tmux');
});

test('an account that may not read the transport uses the built-in one', async (t) => {
  await dispatchHome(t, () =>
    answer(Methods.CONFIG_SESSION_TRANSPORT_GET, () => {
      throw Object.assign(new Error('Not allowed'), { code: 'AUTH_FORBIDDEN' });
    }),
  );
  await type('TEAM-12');
  await press('home-bar-submit');
  assert.equal(has('dispatch-transport-retry'), false);
  assert.equal(control('dispatch-submit').disabled, false);
});

test('a review can go to a node without slots; a ticket run cannot', async (t) => {
  await dispatchHome(t);
  await seed({
    slots: [slot('a-1')],
    machines: [{ machine: 'review-1', online: true, headroom: 'green' }],
  });
  await type('https://github.com/acme/wallet/pull/9');
  await press('home-bar-submit');
  await press('dispatch-node-review-1');
  await press('dispatch-pr-flow-pr-complete');
  assert.equal(has('dispatch-node-review-1'), false);
  assert.equal(control('dispatch-submit').disabled, false, 'the review’s node is not kept');
});

test('a ticket no project owns says so until a repo is chosen', async (t) => {
  const home = await dispatchHome(t, () =>
    answer(Methods.CONFIG_PROJECTS, () => ({ projects: [WALLET, { name: 'docs', repoUrl: '' }] })),
  );
  await type('OTHER-12');
  await press('home-bar-submit');
  assert.match(home.text(), /Choose a project for this ticket/);
  await press('dispatch-repo-wallet');
  assert.equal(control('dispatch-submit').disabled, false);
});
