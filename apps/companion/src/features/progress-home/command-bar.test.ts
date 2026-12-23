import assert from 'node:assert/strict';
import test, { mock, type TestContext } from 'node:test';

import { act } from 'react';

import { type LeadMode, Methods } from '@farmslot/protocol';

import { chat, WALLET } from './home-data.fixtures';
import {
  answer,
  barText,
  control,
  has,
  holdCreation,
  leaveHome,
  mountHome,
  nextChat,
  press,
  saved,
  sent,
  settle,
  switchFarm,
  type,
  visited,
} from './progress-home.fixtures';

mock.module('../review-dispatch/ReviewDispatchPicker', {
  namedExports: { ReviewDispatchPicker: () => null },
});

const PINNED: LeadMode = {
  mode: 'pinned',
  sessionId: 'lead',
  executionNodeId: 'alpha',
  label: 'lead',
};
const lead = chat('lead');

/** Home with this Lead Mode saved on the gateway. */
async function homeLedBy(t: TestContext, mode: LeadMode, setUp?: () => void) {
  const home = await mountHome(() => {
    answer(Methods.NATIVE_SESSION_LIST, () => ({ sessions: [lead] }));
    setUp?.();
  });
  t.after(home.unmount);
  await saveLead(mode);
  return home;
}
async function saveLead(mode: LeadMode) {
  const { operatorPrefs } = await import('../../lib/operator-prefs');
  await act(async () => operatorPrefs.save({ 'lead.mode': mode }));
}
const native = { sessionId: 'co-1', executionNodeId: 'alpha' };

test('opening Home and typing start nothing; sending wakes the Co-Pilot with the words', async (t) => {
  await homeLedBy(t, { mode: 'copilot' });
  await type('what is stuck?');
  const writes = () =>
    [Methods.COPILOT_START, Methods.NATIVE_SESSION_SEND, Methods.RUN_CREATE].flatMap(sent);
  assert.deepEqual(writes(), []);
  answer(Methods.COPILOT_START, () => ({ nativeSession: chat('co-1') }));
  answer(Methods.NATIVE_SESSION_SEND, () => ({ state: 'accepted' }));
  await press('home-bar-submit');
  const [message] = sent(Methods.NATIVE_SESSION_SEND);
  assert.deepEqual(
    { ...message, commandId: typeof message?.commandId },
    { ...native, commandId: 'string', text: 'what is stuck?' },
  );
  assert.equal(barText(), '');
  assert.deepEqual(visited, ['/(tabs)/copilot']);
});

test('an operator who left Home meanwhile is not pulled to the chat', async (t) => {
  await homeLedBy(t, { mode: 'copilot' });
  answer(Methods.COPILOT_START, () => {
    leaveHome();
    return { nativeSession: chat('co-1') };
  });
  answer(Methods.NATIVE_SESSION_SEND, () => ({ state: 'accepted' }));
  await type('hello');
  await press('home-bar-submit');
  assert.deepEqual(visited, []);
  assert.ok(has('home-bar-notice'));
});

test('a pinned lead gets the message; an unconfirmed one is settled by the receipts', async (t) => {
  const home = await homeLedBy(t, PINNED);
  answer(Methods.NATIVE_SESSION_SEND, () => ({ state: 'unknown' }));
  answer(Methods.NATIVE_SESSION_READ, () => ({
    session: lead,
    commands: sent(Methods.NATIVE_SESSION_SEND).map(({ commandId }) => ({
      commandId,
      state: 'accepted',
    })),
  }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await type('status please');
  await press('home-bar-submit');
  assert.equal(control('home-bar-submit').disabled, true, 'not sent twice while it waits');
  assert.equal(barText(), 'status please', 'the words stay until the chat has them');
  t.mock.timers.tick(300);
  await settle();
  assert.equal(barText(), '');
  assert.match(home.text(), /Sent to lead @ alpha/);
  assert.deepEqual(visited, [], 'a pinned lead is not opened over Home');
});

test('a failed send keeps the words, and the retry repeats its command ID', async (t) => {
  const home = await homeLedBy(t, PINNED);
  answer(Methods.NATIVE_SESSION_SEND, () => {
    throw new Error('Node offline');
  });
  await type('hello');
  await press('home-bar-submit');
  assert.match(home.text(), /Node offline\. Sending it again will not repeat it/);
  assert.equal(barText(), 'hello');
  answer(Methods.NATIVE_SESSION_SEND, () => ({ state: 'accepted' }));
  await press('home-bar-submit');
  const ids = sent(Methods.NATIVE_SESSION_SEND).map(({ commandId }) => commandId);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
});

test('another farm’s message does not cost an unconfirmed one its command ID', async (t) => {
  await homeLedBy(t, PINNED);
  answer(Methods.NATIVE_SESSION_SEND, () => {
    throw new Error('Connection lost');
  });
  await type('ship it');
  await press('home-bar-submit');
  const first = await switchFarm('farm-between');
  answer(Methods.NATIVE_SESSION_SEND, () => ({ state: 'accepted' }));
  await type('hello');
  await press('home-bar-submit');
  await switchFarm(first);
  await press('home-bar-submit');
  const ids = sent(Methods.NATIVE_SESSION_SEND).map(({ commandId }) => commandId);
  assert.equal(ids.length, 3);
  assert.equal(ids[2], ids[0]);
  assert.notEqual(ids[1], ids[0]);
});

test('receipts are asked of the farm the message went to and no other', async (t) => {
  const home = await homeLedBy(t, PINNED);
  answer(Methods.NATIVE_SESSION_SEND, () => ({ state: 'unknown' }));
  answer(Methods.NATIVE_SESSION_READ, () => ({ session: lead, commands: [] }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await type('status please');
  await press('home-bar-submit');
  const first = await switchFarm('farm-elsewhere');
  t.mock.timers.tick(300);
  await settle();
  assert.deepEqual(sent(Methods.NATIVE_SESSION_READ), []);
  await switchFarm(first);
  assert.match(home.text(), /The gateway connection changed/);
  assert.equal(barText(), 'status please');
});

test('a pinned chat that ended gets nothing', async (t) => {
  const home = await homeLedBy(t, PINNED, () =>
    answer(Methods.NATIVE_SESSION_LIST, () => ({ sessions: [{ ...lead, state: 'closed' }] })),
  );
  await type('hello');
  await press('home-bar-submit');
  assert.match(home.text(), /has ended\. Choose another lead/);
  assert.deepEqual(sent(Methods.NATIVE_SESSION_SEND), []);
});

test('Lead Off opens New Chat; a chat whose first message failed gets the retry', async (t) => {
  await homeLedBy(t, { mode: 'off' });
  await type('fix the build');
  await press('home-bar-submit');
  assert.equal(control('setup-create').value, 'fix the build');
  nextChat(chat('fresh'));
  answer(Methods.NATIVE_SESSION_SEND, () => {
    throw new Error('Runner is starting');
  });
  await press('setup-create');
  assert.equal(has('home-new-chat-sheet'), false);
  assert.equal(barText(), 'fix the build');
  answer(Methods.NATIVE_SESSION_SEND, () => ({ state: 'accepted' }));
  await press('home-bar-submit');
  assert.deepEqual(
    sent(Methods.NATIVE_SESSION_SEND).map(({ sessionId }) => sessionId),
    ['fresh', 'fresh'],
  );
  assert.equal(barText(), '');
  assert.equal(visited.length, 1);
});

test('words waiting for a new chat still go there after Lead Mode changes', async (t) => {
  const home = await homeLedBy(t, { mode: 'off' });
  await type('fix the build');
  await press('home-bar-submit');
  nextChat(chat('fresh'));
  answer(Methods.NATIVE_SESSION_SEND, () => {
    throw new Error('Runner is starting');
  });
  await press('setup-create');
  await saveLead(PINNED);
  answer(Methods.NATIVE_SESSION_SEND, () => ({ state: 'accepted' }));
  assert.match(home.text(), /Your message goes to fresh @ alpha/);
  await press('home-bar-submit');
  const recipients = () => sent(Methods.NATIVE_SESSION_SEND).map(({ sessionId }) => sessionId);
  assert.deepEqual(recipients(), ['fresh', 'fresh']);
  await type('and you?');
  await press('home-bar-submit');
  assert.equal(recipients()[2], 'lead', 'the next message goes to the lead');
});

test('the operator can send those words elsewhere', async (t) => {
  await homeLedBy(t, { mode: 'off' });
  await type('fix the build');
  await press('home-bar-submit');
  nextChat(chat('fresh'));
  answer(Methods.NATIVE_SESSION_SEND, () => {
    throw new Error('Runner is starting');
  });
  await press('setup-create');
  await saveLead(PINNED);
  answer(Methods.NATIVE_SESSION_SEND, () => ({ state: 'accepted' }));
  await press('home-bar-other-chat');
  await press('home-bar-submit');
  assert.equal(sent(Methods.NATIVE_SESSION_SEND)[1]?.sessionId, 'lead');
});

test('New Chat cannot be closed while its chat starts', async (t) => {
  await homeLedBy(t, { mode: 'off' });
  holdCreation(true);
  await type('hello');
  await press('home-bar-submit');
  await press('home-new-chat-close');
  assert.ok(has('home-new-chat-sheet'));
});

test('/idea captures on Home without a session, from the text or the button', async (t) => {
  const home = await homeLedBy(t, { mode: 'copilot' });
  answer(Methods.ROADMAP_SAVE, ({ item }) => ({ item: { ...Object(item), id: 'new-idea' } }));
  await type('/idea Batch the reads\nOne query per screen.');
  await press('home-bar-submit');
  assert.match(home.text(), /Captured “Batch the reads”/);
  await press('home-bar-idea');
  // In Idea mode a ticket key is part of the idea.
  await type('TEAM-12');
  await press('home-bar-submit');
  const saved = sent(Methods.ROADMAP_SAVE).map(({ item }) => Object(item));
  assert.deepEqual(
    saved.map(({ title, stage }) => [title, stage]),
    [
      ['Batch the reads', 'rough'],
      ['TEAM-12', 'rough'],
    ],
  );
  assert.match(saved[0].body, /One query per screen/);
  assert.deepEqual([Methods.COPILOT_START, Methods.NATIVE_SESSION_CREATE].flatMap(sent), []);
});

test('a refused Idea keeps its words', async (t) => {
  const home = await homeLedBy(t, { mode: 'copilot' });
  answer(Methods.ROADMAP_SAVE, () => {
    throw new Error('Read only');
  });
  await type('/idea Batch the reads');
  await press('home-bar-submit');
  assert.match(home.text(), /Read only/);
  assert.equal(barText(), '/idea Batch the reads');
});

test('a bare TEAM-7 waits for the projects, then opens dispatch when one owns it', async (t) => {
  let known = false;
  const home = await homeLedBy(t, PINNED, () =>
    answer(Methods.CONFIG_PROJECTS, () => {
      if (!known) throw new Error('Projects unavailable');
      return { projects: [WALLET] };
    }),
  );
  answer(Methods.NATIVE_SESSION_SEND, () => ({ state: 'accepted' }));
  await type('TEAM-7');
  await press('home-bar-submit');
  assert.match(home.text(), /Whether TEAM-7 is a ticket could not be read/);
  known = true;
  await press('home-bar-submit');
  assert.ok(has('dispatch-ticket-TEAM-7'));
  assert.deepEqual(sent(Methods.NATIVE_SESSION_SEND), []);
  await press('dispatch-remove-TEAM-7');
  assert.equal(has('dispatch-sheet'), false, 'a removed ticket does not come back');
  assert.equal(barText(), '');
});

test('a saved project list does not decide that TEAM-7 is words', async (t) => {
  const { configurationProjectsQuery } = await import('../../hooks/useConfigurationProjects');
  await homeLedBy(t, PINNED, () => saved(configurationProjectsQuery, { projects: [] }));
  answer(Methods.NATIVE_SESSION_SEND, () => ({ state: 'accepted' }));
  await type('TEAM-7');
  assert.ok(has('home-bar-as-message'));
  await press('home-bar-submit');
  assert.ok(has('dispatch-ticket-TEAM-7'));
  assert.deepEqual(sent(Methods.NATIVE_SESSION_SEND), []);
});

test('a saved project list does not decide that TEAM-7 is a ticket either', async (t) => {
  const { configurationProjectsQuery } = await import('../../hooks/useConfigurationProjects');
  let known = false;
  const home = await homeLedBy(t, PINNED, () => {
    saved(configurationProjectsQuery, { projects: [WALLET] });
    answer(Methods.CONFIG_PROJECTS, () => {
      if (!known) throw new Error('Projects unavailable');
      return { projects: [] };
    });
  });
  answer(Methods.NATIVE_SESSION_SEND, () => ({ state: 'accepted' }));
  await type('TEAM-7');
  await press('home-bar-submit');
  assert.equal(has('dispatch-sheet'), false);
  assert.match(home.text(), /Whether TEAM-7 is a ticket could not be read/);
  known = true;
  await press('home-bar-submit');
  assert.equal(has('dispatch-sheet'), false);
  assert.equal(sent(Methods.NATIVE_SESSION_SEND)[0]?.text, 'TEAM-7');
});

test('a bare key no project owns is a message, and the operator can say so at once', async (t) => {
  let known = false;
  await homeLedBy(t, PINNED, () =>
    answer(Methods.CONFIG_PROJECTS, () => {
      if (!known) throw new Error('Projects unavailable');
      return { projects: [WALLET] };
    }),
  );
  answer(Methods.NATIVE_SESSION_SEND, () => ({ state: 'accepted' }));
  await type('GPT-5');
  await press('home-bar-as-message');
  await press('home-bar-submit');
  known = true;
  await type('GPT-6');
  await press('home-bar-submit');
  assert.equal(has('dispatch-sheet'), false);
  assert.deepEqual(
    sent(Methods.NATIVE_SESSION_SEND).map(({ text }) => text),
    ['GPT-5', 'GPT-6'],
  );
});

test('a message that names a ticket goes to the lead, with dispatch offered beside it', async (t) => {
  await homeLedBy(t, PINNED);
  answer(Methods.NATIVE_SESSION_SEND, () => ({ state: 'accepted' }));
  await type('is TEAM-12 still open?');
  await press('home-bar-offer-dispatch');
  assert.ok(has('dispatch-ticket-TEAM-12'));
  await press('dispatch-as-message');
  assert.equal(has('dispatch-sheet'), false);
  await press('home-bar-submit');
  assert.equal(sent(Methods.NATIVE_SESSION_SEND)[0]?.text, 'is TEAM-12 still open?');
});

test('what was typed for one farm stays with it', async (t) => {
  await homeLedBy(t, { mode: 'copilot' });
  await type('for the first farm');
  const first = await switchFarm('farm-two');
  assert.equal(barText(), '');
  await switchFarm(first);
  assert.equal(barText(), 'for the first farm');
});
