// The dispatch queue on Progress Home, for prove-front-door.mjs.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';

import { at, visit } from './front-door-stack.mjs';
import { log, resize } from './sessions-proof-stack.mjs';

const REASON = 'Waiting for an allowed slot and model to become available';
// Queued before the gateway starts, with a wait as the dispatcher writes it.
writeFileSync(
  at('queue.json'),
  JSON.stringify([
    {
      id: 'seeded',
      flowType: 'fix-bug',
      project: 'proof-app',
      ticketOrPr: 'CONF-30',
      allowedSlots: ['proof-1'],
      status: 'queued',
      priority: 1,
      createdAt: new Date().toISOString(),
      waitingReason: REASON,
    },
  ]),
);

/** Queues a ticket for the slot that is only worked by hand, so it waits until it is removed. */
export const enqueue = async ({ client }, ticketOrPr, extra) =>
  (
    await client.call('dispatch.queue.add', {
      flowType: 'fix-bug',
      project: 'proof-app',
      ticketOrPr,
      allowedSlots: ['proof-1'],
      ...extra,
    })
  ).item;

/** Progress Home's banner of dispatches that wait for a slot. */
export async function proveQueue(ctx) {
  const { page, drive, client } = ctx;
  const { reach, shot, click } = drive;
  await visit(ctx, '#home');
  await reach((s) => /\(1\).*CONF-30/.test(s.queued), 'the banner of a saved queue');
  const items = [{ id: 'seeded' }];
  const label = 'Backlog: CONF-32 with a title far longer than the row of a phone can ever hold';
  for (const [ticket, extra] of [
    ['CONF-31', { priority: 31 }],
    ['CONF-32', { priority: 32, label }],
    ['CONF-33', { priority: 33 }],
  ])
    items.push(await enqueue(ctx, ticket, extra));
  const { queued } = await reach((s) => /Dispatch queue \(4\)/.test(s.queued), 'the banner, live');
  assert.match(queued, /CONF-30.*CONF-31.*CONF-32/);
  assert.doesNotMatch(queued, /CONF-33/, 'the rest are on the queue page');
  await resize(page, 1366, 900, false);
  await shot('queue-desktop');
  await resize(page, 390, 844, true);
  await reach((s) => s.queued, 'the banner on a phone');
  await drive.read("id('home-pending-dispatches').scrollIntoView({block:'center'});");
  const rows = await drive.read(
    `return [...id('home-pending-dispatches').querySelectorAll('.head')].map(row=>{
      const [name,wait]=row.children;
      return {name:name.textContent,whole:name.clientWidth>=name.scrollWidth,wait:wait.clientWidth>60};});`,
  );
  assert.deepEqual(
    rows,
    [
      { name: 'CONF-30', whole: true, wait: true },
      { name: 'CONF-31', whole: true, wait: true },
      { name: label, whole: false, wait: true },
    ],
    'neither a long wait nor a long name hides the other',
  );
  const wider = "const p=id('progress-home');return p.scrollWidth-p.clientWidth;";
  assert.equal(await drive.read(wider), 0, 'and Home does not scroll sideways');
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
