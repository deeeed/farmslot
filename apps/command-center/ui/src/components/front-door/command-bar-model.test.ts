import assert from 'node:assert/strict';
import test from 'node:test';

import {
  commandIntent,
  type LaneChoices,
  laneSlots,
  mayBeTickets,
  ownedJiraKeys,
  parseTicketRefs,
  planLanes,
  projectForRef,
  withoutTicket,
} from './command-bar-model.js';

const PROJECTS = [
  { name: 'wallet', repoUrl: 'git@github.com:acme/wallet.git', jira: { project: 'CONF' } },
  { name: 'site', repoUrl: 'https://github.com/acme/site', jira: { project: 'WPN' } },
  { name: 'site-next', repoUrl: 'https://github.com/acme/site', jira: { project: 'NXT' } },
];

const slot = (id: string, project: string, machine: string, lifecycle: 'ready' | 'busy') => ({
  slot: id,
  project,
  machine,
  lifecycle,
  enabled: true,
  missingFromPool: false,
});
const SLOTS = [
  slot('a-2', 'wallet', 'alpha', 'busy'),
  slot('a-1', 'wallet', 'alpha', 'ready'),
  slot('b-1', 'wallet', 'beta', 'ready'),
];

const CHOICES: LaneChoices = {
  project: '',
  machine: '',
  limit: 'parallel',
  jiraFlow: 'fix-bug',
  prFlow: 'review-pr',
};

const ids = (text: string) => parseTicketRefs(text).refs.map((ref) => ref.id);

test('tickets are read from keys, Jira links and pull request URLs, once each and in order', () => {
  assert.deepEqual(ids('CONF-2274, WPN-2333\nCONF-2274'), ['CONF-2274', 'WPN-2333']);
  assert.deepEqual(
    ids('https://acme.atlassian.net/browse/CONF-12?x=1 https://github.com/acme/site/pull/7/files'),
    ['CONF-12', 'acme/site#7'],
  );
  assert.deepEqual(ids('https://www.github.com/acme/site/pull/7'), ['acme/site#7']);
  assert.deepEqual(ids('https://acme.atlassian.net/browse/TEAM-7'), ['TEAM-7']);
  // Version names, branches and single digits are words.
  assert.deepEqual(ids('GPT-5 fix/CONF-2274-title conf-2274 X-12'), []);
});

test('only a bare list of tickets turns the bar into the dispatch card', () => {
  const kind = (text: string) => commandIntent(text).kind;
  assert.equal(kind(' '), 'empty');
  assert.equal(kind('- CONF-2274\n- WPN-2333 and https://github.com/acme/site/pull/7'), 'dispatch');
  assert.equal(kind('why did CONF-2274 fail?'), 'chat');
  assert.deepEqual(commandIntent('/idea  dark mode'), { kind: 'idea', text: 'dark mode' });
  assert.deepEqual(commandIntent('/idea'), { kind: 'idea', text: '' });
  assert.equal(kind('/ideas are cheap'), 'chat');
  assert.deepEqual(commandIntent('> alpha'), { kind: 'shell', node: 'alpha' });
});

test('a key with one digit is a ticket when a project here owns it', () => {
  const owned = ownedJiraKeys(PROJECTS);
  assert.equal(commandIntent('CONF-7 WPN-12', owned).kind, 'dispatch');
  assert.equal(commandIntent('GPT-5', owned).kind, 'chat');
  // Before the projects are known it may be either, so nothing is sent on a guess.
  assert.deepEqual(['CONF-7', 'CONF-2274', 'why CONF-7?', 'hello'].map(mayBeTickets), [
    true,
    false,
    false,
    false,
  ]);
});

test('removing a ticket leaves a list that still reads as tickets', () => {
  const intent = commandIntent('CONF-2274 https://github.com/acme/site/pull/7 WPN-2333');
  const left = withoutTicket(intent, 'CONF-2274');
  assert.deepEqual(ids(left), ['acme/site#7', 'WPN-2333']);
  assert.equal(commandIntent(left).kind, 'dispatch');
});

test('a ticket belongs to the one project that names it', () => {
  const project = (text: string) => projectForRef(parseTicketRefs(text).refs[0]!, PROJECTS);
  assert.equal(project('CONF-2274'), 'wallet');
  assert.equal(project('https://github.com/Acme/Wallet/pull/3'), 'wallet');
  assert.equal(project('https://github.com/acme/site/pull/3'), undefined, 'two projects claim it');
  assert.equal(project('OTHER-22'), undefined);
});

test('lanes use the idle slots first and no more than the limit', () => {
  assert.deepEqual(laneSlots(SLOTS, 'wallet', '', 'two'), ['a-1', 'b-1']);
  assert.deepEqual(laneSlots(SLOTS, 'wallet', 'alpha', 'sequential'), ['a-1']);
  assert.deepEqual(laneSlots([{ ...SLOTS[1]!, enabled: false }], 'wallet', '', 'two'), []);
});

test('each ticket gets one run, or the reason it cannot start', () => {
  const { refs } = parseTicketRefs('CONF-2274 OTHER-22 https://github.com/acme/wallet/pull/3');
  const lanes = planLanes(refs, CHOICES, PROJECTS, SLOTS);
  assert.deepEqual(lanes[0]?.params, {
    flowType: 'fix-bug',
    project: 'wallet',
    ticketOrPr: 'CONF-2274',
  });
  assert.match(lanes[1]?.problem ?? '', /project/);
  assert.match(lanes[2]?.problem ?? '', /node/);

  const chosen = planLanes(
    refs,
    {
      ...CHOICES,
      project: 'wallet',
      machine: 'alpha',
      limit: 'sequential',
      runner: 'r',
      model: 'm',
    },
    PROJECTS,
    SLOTS,
  );
  assert.deepEqual(chosen[0]?.params?.allowedSlots, ['a-1']);
  assert.deepEqual(chosen[2]?.params?.reviewWorkspaceTarget, { machine: 'alpha' });
  assert.equal(chosen[2]?.params?.allowedSlots, undefined, 'a review holds no slot');
  const nowhere = planLanes(refs, { ...CHOICES, machine: 'gamma' }, PROJECTS, SLOTS);
  assert.equal(nowhere[0]?.problem, 'wallet has no slot on gamma.');
});
