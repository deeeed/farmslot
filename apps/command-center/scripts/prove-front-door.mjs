// The Command Center front door, end to end on the built bundle: Progress Home, the Ideas queue,
// the Command Bar with its dispatch card, Lead Mode, Fleet Health, the Quick Shell and the close
// key over all of them. A private gateway, local chats on the fixture runner and a real tmux.
// Only the fixture runner can start: every other runner's command is replaced by one that fails.
// Each part is also broken on purpose once, and its own check must then fail.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-front-door.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import { BLUR, closes } from './lib/close-key-stacks.mjs';
import { CONFIRM, FRONT_DOOR_STATE, unconfirm } from './lib/front-door-page.mjs';
import { enqueue, proveQueue } from './lib/front-door-queue.mjs';
import { FOLDERS, proveShell, seedLaunches, START } from './lib/front-door-shell.mjs';
import { at, visit, workChat } from './lib/front-door-stack.mjs';
import { addSecondPool, withSecondNode } from './lib/second-node.mjs';
import { log, open, reload, resize, runProof, until } from './lib/sessions-proof-stack.mjs';
import { keyboard } from './lib/sidebar-close-keys-page.mjs';

addSecondPool([], 'localhost');

/** What the gateway asks of a refined idea. */
const REFINED = [
  ...['Problem', 'Proposed Solution', 'Non-goals', 'Risks', 'Dispatch Notes'],
  'Acceptance Criteria',
]
  .map((heading) => `## ${heading}\n- The chart follows the theme.\n`)
  .join('\n');

/** Whether anything that costs tokens runs: the Co-Pilot, or a chat this proof did not start. */
async function spending({ client }) {
  const { session } = await client.call('copilot.status', {});
  const { sessions } = await client.call('native.session.list', {});
  return { copilot: session?.nativeSession ?? null, chats: sessions.length };
}

const OPEN_CHAT = "id('work-inspector-open-chat')";

async function proveHome(ctx, before) {
  const { page, drive, keys, runs } = ctx;
  const { reach, shot, click } = drive;
  await open({ page }, '');
  const home = await reach(
    (s) => s.home && s.needs.length === 2 && s.units.length === 1,
    'Home by default',
  );
  assert.deepEqual(
    home.links.map((link) => link.route),
    ['home', 'fleet', 'decisions', 'terminal', 'plan', 'runs', 'prs', 'drops'],
  );
  assert.ok(home.links.every((link) => link.icon));
  assert.equal(home.lead, 'copilot');
  assert.match(home.leadText, /\$0 idle/);
  await shot('1-home');
  assert.deepEqual(await spending(ctx), before, 'Home starts no agent session');

  await click("id('needs-call-open')");
  await reach((s) => /^#run\//.test(s.hash) && !s.home, 'a decision opened on its run');
  const { run } = await ctx.client.call('run.get', { runId: runs.decision });
  assert.ok(
    run.decisions.every((decision) => !decision.resolvedAt),
    'and answered by nobody',
  );
  await visit(ctx, '#home');
  await reach((s) => s.home && s.units.length === 1, 'Home again');

  await click("id('active-work-unit').querySelector('.name')");
  await reach((s) => s.inspector && /workPanel=steps/.test(s.hash), 'the Work Inspector');
  await shot('2-inspector');
  for (const tab of ['proofs', 'git', 'health']) {
    await click(`id('work-inspector')?.shadowRoot.querySelector('#tab-${tab}')`);
    await reach((s) => s.hash.includes(`workPanel=${tab}`), `the ${tab} tab`);
  }
  await reload({ page });
  await reach((s) => s.inspector && s.hash.includes('workPanel=health'), 'drawer after a reload');
  await page.evaluate(BLUR);
  await closes(ctx, 'Alt+w', 'the Work Inspector', (s) => !s.inspector && s.home);

  await click("id('active-work-unit').querySelector('.name')");
  await reach((s) => s.inspector, 'the Work Inspector again');
  await click(OPEN_CHAT);
  const { sessions } = await ctx.client.call('native.session.list', {});
  const lane = sessions.find((session) => session.name === 'door-beta');
  const inChat = (s) => s.hash.includes(`sessionId=${lane.id}`) && s.composer !== null && !s.home;
  await reach(inChat, 'Open chat opens the chat of that unit');
  await page.evaluate('history.back()');
  const back = await reach((s) => s.home && s.units.length === 1, 'Back to Home');
  assert.deepEqual([back.inspector, /sel=|workPanel=/.test(back.hash)], [false, false], back.hash);
  await page.evaluate('history.forward()');
  await reach(inChat, 'Forward to the chat');
  await click("id('work-inspector-toggle')?.querySelector('.work-bar-label')");
  await reach((s) => s.inspector, 'the Work Inspector inside the chat');
  assert.equal(await drive.read(`return Boolean(${OPEN_CHAT});`), false, 'no Open chat in a chat');
  await shot('2-inspector-in-chat');
  await visit(ctx, '#home');
  await reach((s) => s.home && !s.inspector, 'Home without the drawer');
  await keys.press('Alt+1');
  await reach((s) => s.hash.startsWith('#fleet'), 'Option+1 stays Fleet');
  await page.evaluate("document.querySelector('.fa-brand-link').click()");
  await reach((s) => s.home, 'the Farmslot mark opens Home');
  log('home');
}

async function proveIdeas(ctx) {
  const { page, drive, keys, client } = ctx;
  const { reach, click } = drive;
  const type = (text) => page.session.call('Input.insertText', { text });
  await visit(ctx, '#home');
  await reach((s) => s.home, 'Home');
  await keys.press('Meta+i');
  await reach((s) => s.mode === 'idea' && s.focus === 'command-bar-input', 'Cmd+I on Home');
  await type('Dark charts');
  await keys.press('Enter');
  await reach((s) => s.ideas['Dark charts'] === 'captured' && s.mode === 'chat', 'an Idea');

  await visit(ctx, '#fleet');
  await keys.press('Meta+k');
  await reach((s) => s.overlay && s.focus === 'command-bar-input', 'the bar over Fleet');
  await type('/idea Faster search');
  await reach((s) => s.submit === 'Capture', '/idea');
  await drive.shot('3-idea-overlay');
  await keys.press('Enter');
  await reach((s) => /Captured “Faster search”/.test(s.notice) && !s.draft, 'captured from /idea');
  await closes(ctx, 'Alt+w', 'the Command Bar, from its box', (s) => !s.bar);

  const { items } = await client.call('roadmap.list', { includeArchived: false });
  assert.deepEqual(
    items.map((item) => item.stage),
    ['rough', 'rough'],
  );
  const dark = items.find((item) => item.title === 'Dark charts');
  await client.call('roadmap.save', {
    item: { ...dark, project: 'proof-app', stage: 'refined', body: `Dark charts\n\n${REFINED}` },
    expectedHash: dark.fileHash,
  });
  await visit(ctx, '#home');
  await reach((s) => s.ideas['Dark charts'] === 'ready', 'Ready');
  await drive.shot('4-ideas');
  await click("id('idea-promote')");
  await reach((s) => s.ideas['Dark charts'] === 'dispatched', 'Dispatched');
  const backlog = await client.call('backlog.list', {});
  assert.ok(JSON.stringify(backlog).includes('Dark charts'), 'on the dispatch backlog');
  await click("id('idea-refine')");
  await reach((s) => s.hash.startsWith('#chat?sessionId='), 'the refinement chat', 60_000);
  const after = await client.call('roadmap.list', { includeArchived: false });
  assert.equal(after.items.find((item) => item.title === 'Faster search').stage, 'refining');
  log('ideas');
}

async function proveFleet(ctx) {
  const { page, drive, keys } = ctx;
  const { reach } = drive;
  await visit(ctx, '#home');
  await reach((s) => s.home && /Fleet · /.test(s.pill), 'the Fleet pill');
  for (const chord of ['Alt+w', 'Meta+w', 'Meta+h', 'Escape']) {
    await page.evaluate(BLUR);
    await keys.press('Meta+h');
    const { fleet } = await reach((s) => s.fleet && s.nodes > 0, 'Fleet Health');
    assert.match(fleet, /slot/i);
    await closes(ctx, chord, 'Fleet Health', (s) => !s.fleet && s.home);
  }
  await keys.press('Meta+h');
  await reach((s) => s.nodes > 0, 'Fleet Health');
  await drive.shot('5-fleet-health');
  await keys.press('Escape');
  log('fleet health');
}

const said = async ({ client }, chat, text) =>
  JSON.stringify(
    await client.call('native.session.read', {
      sessionId: chat.id,
      executionNodeId: chat.executionNodeId,
    }),
  ).includes(text);

/** How often a runner in this checkout, such as the Co-Pilot's, was given `text`. */
const taken = (text) => readFileSync(at('checkout-chats', 'inputs'), 'utf8').split(text).length - 1;

async function proveLeadMode(ctx, alpha) {
  const { page, drive, keys, client } = ctx;
  const { reach, click } = drive;
  const type = (text) => page.session.call('Input.insertText', { text });
  await visit(ctx, '#fleet');
  await click("id('lead-mode-button')");
  await reach((s) => s.leadOpen, 'Lead Mode');
  await click("id('lead-mode-pinned')");
  await click(`ids('lead-mode-session').find(e=>e.dataset.sessionId==='${alpha.id}')`);
  await reach((s) => s.lead === 'pinned' && s.leadText.startsWith('door-alpha @'), 'pinned');
  await drive.shot('6-lead-pinned');
  if ((await drive.state()).leadOpen)
    await closes(ctx, 'Meta+w', 'Lead Mode', (s) => !s.leadOpen && s.hash.startsWith('#fleet'));
  await reload({ page });
  await reach((s) => s.lead === 'pinned', 'Lead Mode is kept');
  await page.evaluate(BLUR);
  await keys.press('Meta+j');
  await reach((s) => s.overlay && s.submit === 'Send to lead', 'Cmd+J opens the bar');
  await type('Status of the pinned lane please');
  await page.evaluate(unconfirm(false));
  await keys.press('Enter');
  await reach((s) => /Sent to door-alpha/.test(s.notice), 'sent to the lead');
  assert.ok(await page.evaluate(CONFIRM), 'its send was answered before the chat confirmed it');
  await until(() => said(ctx, alpha, 'Status of the pinned lane please'), 'the lead has it');
  await keys.press('Escape');
  await reach((s) => !s.bar, 'Escape closes the bar');

  await click("id('lead-mode-button')");
  await click("id('lead-mode-off')");
  await reach((s) => s.lead === 'off', 'off');
  await visit(ctx, '#home');
  await reach((s) => s.launcher && s.submit === 'New Chat', 'the inline New Chat launcher');
  const runners = await drive.read(
    "return all.filter(e=>e.dataset?.testid?.startsWith('review-dispatch-runner-')).map(e=>e.dataset.choiceValue);",
  );
  assert.ok(runners.includes('codex') && !runners.includes('claude-acp'), `runners: ${runners}`);
  await drive.shot('7-lead-off');
  await click("id('review-dispatch-runner-codex')");
  await reach((s) => s.runner === 'codex', 'the fixture runner');
  const chats = (await client.call('native.session.list', {})).sessions.length;
  await click("id('command-bar-input')");
  await type('Start a lane for the docs');
  await page.evaluate(unconfirm(true));
  await keys.press('Enter');
  // Never confirmed: the words and the chat both stay, and sending again repeats neither.
  await reach((s) => s.started && /not confirmed/.test(s.error), 'an unconfirmed opening', 60_000);
  assert.equal((await drive.state()).draft, 'Start a lane for the docs');
  await drive.shot('7-unconfirmed');
  assert.ok(await page.evaluate(CONFIRM));
  await click("id('command-bar-input')");
  await keys.press('Enter');
  const { hash } = await reach((s) => /^#(native|chat)\?/.test(s.hash), 'a new chat', 60_000);
  const id = new URLSearchParams(hash.split('?')[1]).get('sessionId');
  const { sessions } = await client.call('native.session.list', {});
  assert.equal(sessions.length, chats + 1);
  const chat = sessions.find((session) => session.id === id);
  await until(() => taken('Start a lane for the docs'), 'with its opening message');
  assert.equal(taken('Start a lane for the docs'), 1, 'given to its runner once');
  assert.ok(chat);

  await visit(ctx, '#fleet');
  await click("id('lead-mode-button')");
  await click("id('lead-mode-copilot')");
  await reach((s) => s.lead === 'copilot' && /\$0 idle/.test(s.leadText), 'back to the Co-Pilot');
  assert.equal((await spending(ctx)).copilot, null, 'choosing the Co-Pilot does not wake it');
  log('lead mode');
}

async function proveDispatch(ctx) {
  const { page, drive, keys, client } = ctx;
  const { reach, click } = drive;
  const type = (text) => page.session.call('Input.insertText', { text });
  await visit(ctx, '#fleet');
  await keys.press('Meta+k');
  await reach((s) => s.focus === 'command-bar-input', 'the bar');
  await type('why did CONF-2274 stall?');
  await reach((s) => s.tickets.length === 0 && s.submit === 'Wake & send', 'a question stays chat');
  await click("id('command-bar-offer-dispatch')");
  await reach((s) => s.tickets.join() === 'CONF-2274', 'and offers its ticket');
  await click("id('command-bar-input')");
  await page.session.call('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'a',
    code: 'KeyA',
    modifiers: 4,
    windowsVirtualKeyCode: 65,
    commands: ['selectAll'],
  });
  await type('- CONF-2274\n- CONF-2275\nhttps://github.com/acme/wallet/pull/12');
  await reach(
    (s) =>
      s.tickets.join() === 'CONF-2274,CONF-2275,acme/wallet#12' &&
      s.ticketText.every((line) => line.includes('proof-app')),
    'the dispatch card, each ticket with its project',
  );
  await drive.shot('8-dispatch-card');
  await click("ids('dispatch-ticket')[2].querySelector('button')");
  await reach((s) => s.tickets.length === 2, 'a ticket removed');
  const state = await drive.state();
  log('dispatch card', JSON.stringify([state.dispatch, state.ticketText]));
  await click("id('command-bar-input')");
  await keys.press('Enter');
  await reach(
    (s) => s.ticketText.every((line) => /Run started/.test(line)) && !s.dispatch,
    'one run per ticket',
    60_000,
  );
  await drive.shot('9-dispatched');
  const { runs } = await client.call('run.list', {});
  for (const ticket of ['CONF-2274', 'CONF-2275'])
    assert.equal(runs.filter((run) => run.ticketOrPr === ticket).length, 1, ticket);
  await closes(ctx, 'Meta+w', 'the dispatch card', (s) => !s.bar);
  log('dispatch');
}

/** The Co-Pilot last: from here on a session runs. */
async function proveWake(ctx) {
  const { page, drive, keys, client } = ctx;
  const { reach } = drive;
  await client.call('copilot.configure', { runner: 'codex' });
  await visit(ctx, '#home');
  await reach((s) => s.home && s.submit === 'Wake & send', 'Home');
  await keys.press('Meta+j');
  await reach((s) => s.focus === 'command-bar-input', 'Cmd+J on Home');
  await page.session.call('Input.insertText', { text: 'What needs me today?' });
  await keys.press('Enter');
  await reach((s) => s.copilot && !s.draft, 'the Co-Pilot drawer', 90_000);
  await until(
    async () => (await client.call('copilot.status', {})).session?.nativeSession,
    'the first message wakes it',
    90_000,
  );
  await until(() => taken('What needs me today?') === 1, 'the runner has the message');
  await drive.shot('11-copilot-awake');
  await closes(ctx, 'Meta+w', 'the Co-Pilot drawer', (s) => !s.copilot && s.home);

  // The next message goes past the composer: a draft kept there stays, and is not sent.
  await visit(ctx, '#copilot');
  await reach((s) => s.composer === '', 'its composer');
  await drive.click("id('native-message')");
  await page.session.call('Input.insertText', { text: 'An unsent draft' });
  await reach((s) => s.composer === 'An unsent draft', 'a draft in the Co-Pilot composer');
  await keys.press('Meta+k');
  await reach((s) => s.focus === 'command-bar-input', 'the bar over the Co-Pilot');
  await page.session.call('Input.insertText', { text: 'And after that?' });
  await keys.press('Enter');
  await reach((s) => !s.bar && s.composer === 'An unsent draft', 'sent, and the draft is kept');
  await until(() => taken('And after that?'), 'the second message');
  assert.deepEqual(
    ['What needs me today?', 'And after that?', 'An unsent draft'].map(taken),
    [1, 1, 0],
    'each message once, the draft never',
  );
  log('co-pilot');
}

async function provePhone(ctx) {
  const { page, drive, keys } = ctx;
  await resize(page, 390, 844, true);
  await visit(ctx, '#home');
  await drive.reach((s) => s.home && s.bar, 'Home on a phone');
  await drive.shot('12-phone-home');
  await keys.press('Meta+h');
  await drive.reach((s) => s.nodes > 0, 'Fleet Health on a phone');
  await drive.shot('13-phone-fleet');
  await resize(page, 1440, 900, false);
  log('phone');
}

/** Breaks one piece in the page, and requires the check that covers it to fail. */
async function breakChecks(ctx) {
  const { page, drive, keys } = ctx;
  const noop = (tag, method) => `customElements.get('${tag}').prototype.${method}=()=>{};`;
  const swallow = (code) =>
    `window.addEventListener('keydown',e=>{if(e.code==='${code}')e.stopImmediatePropagation();},true);`;
  const openBar = async () => {
    await keys.press('Meta+k');
    await drive.reach((s) => s.focus === 'command-bar-input', 'the bar');
  };
  /** Opens the launcher, and again once its code is loaded and `damage` can reach it. */
  const openShell = async (damage) => {
    await keys.press('Meta+Shift+t');
    await drive.reach((s) => s.focus === START, 'the launcher');
    await keys.press('Escape');
    if (damage) await page.evaluate(damage);
    await keys.press('Meta+Shift+t');
    await drive.reach((s) => s.shellTarget, 'the launcher again');
  };
  const breaks = [
    [
      'shell on Enter',
      '',
      async (damaged) => {
        await openShell(damaged && `(()=>{${noop('quick-shell-drawer', 'launch')}})()`);
        await keys.press('Enter');
      },
      (s) => s.live || s.shellStart === 'Opening shell…',
    ],
    [
      'launcher keys over Sessions',
      '',
      async (damaged) => {
        if ((await drive.state()).rail) await drive.click("id('sessions-workbench-enable-btn')");
        await until(async () => {
          await keys.press('j', '1');
          return (await drive.state()).tab === 'workbench-tab-chat';
        }, 'a session in the workbench');
        await keys.press('2');
        await drive.reach((s) => s.tab !== 'workbench-tab-chat', 'the page has its own 2');
        await keys.press('1');
        await drive.reach((s) => s.tab === 'workbench-tab-chat', 'the first tab again');
        await openShell(damaged && `(()=>{${noop('quick-shell-drawer', 'handleKey')}})()`);
        await keys.press('2');
        // Long enough for the page to act on a key it should not get.
        await delay(300);
      },
      (s) => s.tab === 'workbench-tab-chat',
      '#sessions',
    ],
    [
      'folder number',
      swallow('Digit2'),
      async () => {
        await seedLaunches(ctx);
        await openShell();
        await drive.reach((s) => s.shellFolders[1] === FOLDERS[1], 'a second folder');
        await keys.press('2');
      },
      (s) => s.shellFolders[1]?.endsWith('*'),
    ],
    ['fleet key', swallow('KeyH'), () => keys.press('Meta+h'), (s) => s.nodes > 0],
    [
      'ticket paste',
      '',
      async (damaged) => {
        await openBar();
        // Broken by its input: lower-case words are not Jira keys.
        await page.session.call('Input.insertText', { text: damaged ? 'conf-2274' : 'CONF-2274' });
      },
      (s) => s.tickets.length === 1,
    ],
    [
      'close key',
      swallow('KeyW'),
      async () => {
        await openBar();
        await keys.press('Meta+w');
      },
      (s) => !s.bar,
    ],
    [
      'inspector row',
      noop('progress-home', 'inspect'),
      () => drive.click("id('active-work-unit').querySelector('.name')"),
      (s) => s.inspector,
      '#home',
    ],
    [
      'open chat',
      '',
      async (damaged) => {
        await drive.click("id('active-work-unit').querySelector('.name')");
        await drive.reach((s) => s.inspector, 'the Work Inspector');
        if (damaged) await drive.read(`${OPEN_CHAT}.removeAttribute('href');`);
        await drive.click(OPEN_CHAT);
      },
      (s) => s.hash.includes('sessionId=') && !s.home,
      '#home',
    ],
    [
      'queue banner',
      noop('progress-home', 'renderPendingDispatches'),
      (damaged) => enqueue(ctx, damaged ? 'CONF-41' : 'CONF-42'),
      (s) => /CONF-4[12]/.test(s.queued),
      '#home',
    ],
    [
      'lead saved',
      "document.querySelector('front-door-controls').mode.save=async()=>{};",
      async () => {
        await drive.click("id('lead-mode-button')");
        await drive.reach((s) => s.leadOpen, 'Lead Mode');
        await drive.read(
          "const p=all.find(e=>e.tagName==='LEAD-MODE-POPOVER');if(window.proofDamaged)p.mode.save=async()=>{};return true;",
        );
        await drive.click("id('lead-mode-off')");
      },
      (s) => s.lead === 'off',
    ],
  ];
  const broken = [];
  for (const [name, damage, act, check, route = '#fleet'] of breaks) {
    for (const damaged of [true, false]) {
      await visit(ctx, route);
      await drive.reach((s) => route !== '#home' || s.units.length, `${name} page`);
      if (damaged) await drive.read(`window.proofDamaged=true;${damage}return true;`);
      await act(damaged);
      const worked = await until(async () => check(await drive.state()), name, 2_000).then(
        () => true,
        () => false,
      );
      assert.equal(worked, !damaged, `${name} ${damaged ? 'broken' : 'restored'}`);
    }
    broken.push(name);
  }
  log('break checks', broken.join(', '));
  return broken;
}

async function prove({ client, call, create, page, drive, runs }) {
  await resize(page, 1440, 900, false);
  const { session: alpha } = await until(() => create({ name: 'door-alpha' }), 'chat', 90_000);
  await workChat(create);
  // The gateway may have read an older status file at startup.
  await client.call('fleet.refresh', {});
  await until(async () => (await client.call('nodes.list', {})).nodes.length, 'the node', 60_000);
  const ctx = { client, page, drive, runs, keys: keyboard(page) };
  const parts = {
    home: async () => proveHome(ctx, { copilot: null, chats: 2 }),
    queue: () => proveQueue(ctx),
    ideas: () => proveIdeas(ctx),
    fleet: () => proveFleet(ctx),
    lead: () => proveLeadMode(ctx, alpha),
    dispatch: () => proveDispatch(ctx),
    shell: () => withSecondNode(call, () => proveShell(ctx)),
    wake: () => proveWake(ctx),
    phone: () => provePhone(ctx),
  };
  const only = process.env.FRONT_DOOR_PROOF_ONLY?.split(',');
  for (const [name, part] of Object.entries(parts)) if (!only || only.includes(name)) await part();
  return { broken: !only || only.includes('breaks') ? await breakChecks(ctx) : [] };
}

await runProof(
  'apps/command-center/scripts/sessions-workbench-proof-fixture.mts',
  FRONT_DOOR_STATE,
  prove,
  {
    built: true,
    slots: ['door-1', 'door-2'].map((id) => {
      const repo = at(id);
      mkdirSync(repo);
      return { id, enabled: true, session: id, project: 'proof-app', repo };
    }),
  },
);
