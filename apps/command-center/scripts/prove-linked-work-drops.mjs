// Linked drops of a session, end to end on the built bundle: a private gateway, a local native chat
// on the fixture runner, and real pointer input. The chat first links 50 drops the farm no longer
// has, then pushes titled ones, so the new drops land past the cap. Proves they are listed all the
// same, newest first under the Drops filter with their titles, that the 50 stay folded away, that
// Search still finds the chat by a parked id, and that a drop deleted from Linked work, from the
// Drops page or by the CLI leaves the open page and stays gone after a reload. Last, a closed chat
// whose list row holds only its newest links still opens with all of them.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-linked-work-drops.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  env,
  log,
  open,
  reload,
  resize,
  runProof,
  source,
  url,
} from './lib/sessions-proof-stack.mjs';

// Until `drop.list` answers, the fold holds every linked drop as `titles not loaded`; waits below are
// for the `expired` label that follows it.
const STATE = `const bar=all.find(e=>e.tagName==='NATIVE-LINKED-WORK-BAR'&&shown(e));const pop=id('native-link-popover');
  const fold=id('native-link-expired');const pill=id('native-link-drops');
  return {bar:Boolean(bar),pill:text(pill),tip:pill?.title??'',open:Boolean(pop),
    filter:text(ids('native-link-filter').find(e=>e.getAttribute('aria-pressed')==='true')),
    rows:[...(pop?.querySelectorAll(':scope > ul > li')??[])].map(e=>text(e.querySelector('.link-label'))),
    fold:text(fold?.querySelector('summary')),folded:fold?!fold.open:null,
    dead:[...(fold?.querySelectorAll('li')??[])].filter(e=>e.checkVisibility()).length,
    deadLinks:fold?.querySelectorAll('a').length??0,
    listed:all.filter(e=>e.classList?.contains('item-title')&&shown(e)).map(text),
    title:text(all.find(e=>e.classList?.contains('preview-title')&&shown(e)))};`;

async function prove({ call, create, page, drive }) {
  const { session } = await create({ name: 'Linked drops' });
  const target = { sessionId: session.id, executionNodeId: 'local' };
  const evicted = Array.from({ length: 50 }, () => randomUUID());
  await call('native.session.links.update', { ...target, add: { dropIds: evicted } });
  const push = async (params) =>
    (await call('drop.push', { ...params, nativeSession: target })).drop;
  const file = (contentType, content) => ({
    artifact: { contentType, contentBase64: Buffer.from(content).toString('base64') },
  });
  await push({ text: 'mm-harness PR #840', label: 'Harness review' });
  await push(file('text/html', '<!doctype html><title>Release &amp; rollout</title><p>x</p>'));
  await push(file('text/markdown', 'Intro\n\n# Upload plan\n'));
  await push({ kind: 'link', text: 'https://github.com/acme/app/pull/3191?token=hidden' });
  const note = await push({ text: '\n  First line of a note\nsecond line' });
  const NEWEST_FIRST = [
    'First line of a note',
    'github.com/acme/app/pull/3191',
    'Upload plan',
    'Release & rollout',
    'Harness review',
  ];
  const linkedTo = async (id) =>
    (await call('native.session.search', { query: `artifact:${id}` })).hits.map(
      (hit) => hit.sessionId,
    );
  assert.deepEqual(
    await linkedTo(evicted[0]),
    [session.id],
    'a link outside the visible 50 is still searchable',
  );

  // Every delete asks first; the page waits on the answer.
  const asked = [];
  await page.session.call('Page.enable');
  page.session.on('Page.javascriptDialogOpening', ({ message }) => {
    asked.push(message);
    void page.session.call('Page.handleJavaScriptDialog', { accept: true });
  });

  const chat = `#native?sessionId=${session.id}&executionNodeId=local`;
  await resize(page, 1280, 860, false);
  await open({ page }, chat);
  const closed = await drive.reach((s) => s.bar && s.pill, 'drops count');
  assert.match(closed.pill, /^50 drops ▾$/);
  assert.match(closed.tip, /newest first/);
  await drive.click("id('native-link-drops')");
  const listed = await drive.reach((s) => s.open && /expired/.test(s.fold), 'linked drops');
  assert.deepEqual(listed.rows, NEWEST_FIRST);
  assert.deepEqual([listed.filter, listed.fold], ['Drops 5', '45 expired drops']);
  assert.deepEqual([listed.folded, listed.dead, listed.deadLinks], [true, 0, 0]);
  await drive.shot('popover-drops');
  await drive.click("id('native-link-expired').querySelector('summary')");
  await drive.reach((s) => s.dead > 0 && s.folded === false, 'expired drops on request');
  await drive.shot('popover-expired');
  await drive.click("id('native-link-expired').querySelector('summary')");
  log('popover', 'titled drops newest first, 45 expired folded');

  await drive.click("id('native-link-edit')");
  await drive.click("ids('native-link-delete-drop')[0]");
  await drive.reach((s) => s.rows.length === 4 && s.rows[0] === NEWEST_FIRST[1], 'deleted here');
  assert.match(asked.at(-1), /Delete "First line of a note"/);
  assert.deepEqual(await linkedTo(note.id), [], 'the link went with the drop');
  await reload({ page });
  await drive.reach((s) => s.bar && s.pill, 'after reload');
  await drive.click("id('native-link-drops')");
  const kept = await drive.reach((s) => s.open && /expired/.test(s.fold), 'after reload, open');
  assert.deepEqual(kept.rows, NEWEST_FIRST.slice(1));
  log('popover delete', 'gone at once and after a reload');

  await open({ page }, '#drops');
  const drops = await drive.reach((s) => s.listed.length === 4, 'Drops page');
  assert.deepEqual(drops.listed, NEWEST_FIRST.slice(1));
  await drive.click("all.find(e=>e.classList?.contains('item')&&text(e).includes('Upload plan'))");
  await drive.reach((s) => s.title === 'Upload plan', 'selected');
  await drive.shot('drops-before-delete');
  await drive.click("id('drops-delete')");
  const left = ['github.com/acme/app/pull/3191', 'Release & rollout', 'Harness review'];
  const after = await drive.reach((s) => s.listed.length === 3, 'deleted live');
  assert.deepEqual([after.listed, after.hash], [left, '#drops']);
  await drive.shot('drops-after-delete');
  await reload({ page });
  const reloaded = await drive.reach((s) => s.listed.length > 0, 'Drops after reload');
  assert.deepEqual(reloaded.listed, left);
  log('drop.delete', 'left the open page and stayed gone after a reload');

  const [oldest] = (await call('drop.list', {})).drops.slice(-1);
  const cli = [
    '--import',
    'tsx',
    path.join(source, 'packages/cli/bin/farmslot.mjs'),
    '--url',
    url,
    '--json',
    'drop',
    'rm',
  ];
  const run = (id) => promisify(execFile)(process.execPath, [...cli, id], { cwd: source, env });
  assert.match((await run(oldest.id)).stdout, new RegExp(oldest.id));
  await drive.reach((s) => s.listed.length === 2, 'the CLI delete reached the open page');
  await assert.rejects(run(oldest.id), (error) => /NOT_FOUND/.test(error.stdout + error.stderr));
  log('farmslot drop rm', 'deletes once, then reports the miss');

  await resize(page, 375, 812, true);
  await open({ page }, chat);
  await drive.reach((s) => s.bar && s.pill, 'chat at 375');
  await drive.click("id('native-link-drops')");
  await drive.reach((s) => s.open && s.rows.length === 2, 'popover at 375');
  await drive.shot('popover-375');

  // 51 live drops: the oldest waits past the cap and takes the place of a deleted one, unasked.
  const live = [];
  for (let n = 0; n < 49; n++) live.push(await push({ text: `Live ${n}` }));
  await open({ page }, chat);
  await drive.reach((s) => s.bar && s.pill, 'chat with 51 live drops');
  await drive.click("id('native-link-drops')");
  const full = await drive.reach((s) => s.rows.length === 50, 'a full window');
  assert.deepEqual([full.rows[0], full.fold], ['Live 48', '']);
  const waiting = ['github.com/acme/app/pull/3191', 'Release & rollout'].find(
    (title) => !full.rows.includes(title),
  );
  assert.ok(waiting);
  await call('drop.delete', { idOrSlug: live[10].id });
  await drive.reach(
    (s) => s.rows.length === 50 && s.rows.includes(waiting) && !s.rows.includes('Live 10'),
    'the waiting drop moved in without a reload',
  );
  log('visible window', 'refilled in the open popover after a delete elsewhere');

  // The list keeps only the newest links of older closed chats; opening one shows them all.
  await resize(page, 1280, 860, false);
  const ended = [];
  for (let n = 0; n < 4; n++) {
    const chat = (await create({ name: `Ended ${n}` })).session;
    const at = { sessionId: chat.id, executionNodeId: 'local' };
    await call('native.session.links.update', {
      ...at,
      add: {
        prs: Array.from({ length: 20 }, (_, index) => ({ repo: 'acme/app', number: index + 1 })),
        dropIds: Array.from({ length: 50 }, () => randomUUID()),
      },
    });
    await call('native.session.close', at);
    ended.push(at);
  }
  const rows = (await call('native.session.list', {})).sessions;
  const row = (at) => rows.find((item) => item.id === at.sessionId);
  assert.equal(row(target).workLinkTotals, undefined, 'a live chat keeps its row');
  assert.equal(row(ended[3]).workLinks.dropIds.length, 50, 'the last closed chat keeps its links');
  assert.equal(row(ended[0]).workLinks.dropIds.length, 1);
  assert.deepEqual(row(ended[0]).workLinkTotals, { prs: 20, tickets: 0, runIds: 0, dropIds: 50 });
  await open({ page }, `#native?sessionId=${ended[0].sessionId}&executionNodeId=local`);
  await drive.reach((s) => /^50 drops/.test(s.pill), 'every link of an older closed chat');
  await drive.shot('closed-chat-links');
  log('closed chat', 'lists a preview, opens with every link');
  return { asked };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
