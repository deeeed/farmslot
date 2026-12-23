// The dispatch queue on Progress Home, for prove-front-door.mjs.
import assert from 'node:assert/strict';

import { visit } from './front-door-stack.mjs';
import { log, resize } from './sessions-proof-stack.mjs';

/** Queues a ticket for the slot that is only worked by hand, so it waits until it is removed. */
export const enqueue = async ({ client }, ticketOrPr) =>
  (
    await client.call('dispatch.queue.add', {
      flowType: 'fix-bug',
      project: 'proof-app',
      ticketOrPr,
      allowedSlots: ['proof-1'],
    })
  ).item;

/** Progress Home's banner of dispatches that wait for a slot. */
export async function proveQueue(ctx) {
  const { page, drive, client } = ctx;
  const { reach, shot, click } = drive;
  await visit(ctx, '#home');
  await reach((s) => s.home && s.units.length === 1 && !s.queued, 'no banner for an empty queue');
  const items = [];
  for (const ticket of ['CONF-31', 'CONF-32', 'CONF-33', 'CONF-34'])
    items.push(await enqueue(ctx, ticket));
  const { queued } = await reach((s) => /Dispatch queue \(4\)/.test(s.queued), 'the banner, live');
  assert.match(queued, /CONF-31.*CONF-32.*CONF-33/);
  assert.doesNotMatch(queued, /CONF-34/, 'the rest are on the queue page');
  await resize(page, 1366, 900, false);
  await shot('queue-desktop');
  await resize(page, 390, 844, true);
  await reach((s) => s.queued, 'the banner on a phone');
  await drive.read("id('home-pending-dispatches').scrollIntoView({block:'center'});");
  await shot('queue-phone');
  await click("id('home-pending-dispatches')");
  await reach((s) => s.hash.startsWith('#plan?tab=queue') && !s.home, 'the dispatch queue');
  await resize(page, 1440, 900, false);
  await visit(ctx, '#home?projects=another-app');
  await reach((s) => s.home && !s.queued, 'no banner for a project out of the filter');
  await visit(ctx, '#home?projects=proof-app');
  await reach((s) => /\(4\)/.test(s.queued), 'and back with its own');
  for (const { id } of items) await client.call('dispatch.queue.remove', { itemId: id });
  await reach((s) => s.home && !s.queued, 'the banner gone with its queue');
  await visit(ctx, '#home');
  log('queue');
}
