// The Needs You channel, end to end on the built bundle: a private gateway with seeded runs, a local
// chat on the fixture runner that really asks for approval, and real keys and clicks in a browser at
// 1280x860 and 375x812. Never touches the operator gateway.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-needs-you-channel.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

/** Runs in the gateway's environment before it boots: four gates and two background reviews. */
async function seed(output) {
  const { createRun, getRun, persistRunNow, updateRun } =
    await import('../../../services/gateway/src/runs/store.js');
  const add = async (name, status, decisions = []) => {
    const { id } = createRun({ flowType: 'dev', project: 'needs-you-proof', ticketOrPr: name });
    // A finished run's decisions stay in the inbox for two days after it completed.
    const completed = status === 'done' ? { completedAt: minutesAgo(1) } : {};
    updateRun(id, { status, summary: name, decisions, ...completed });
    await persistRunNow(getRun(id), 'needs you proof seed');
    return id;
  };
  const decision = (id, type, title, minutes, extra = {}) => ({
    id,
    type,
    title,
    description: `${title}. What should the run do next?`,
    actions: [
      { id: 'dismiss', label: 'Dismiss', style: 'primary', description: 'Close this alert' },
      { id: 'keep', label: 'Keep waiting', style: 'default' },
    ],
    createdAt: minutesAgo(minutes),
    ...extra,
  });
  const runs = {
    blocked: await add('BLOCKED', 'monitoring', [
      decision('ny-blocked', 'blocked_alert', 'The worker cannot install its dependencies', 190),
    ]),
    plan: await add('PLAN', 'monitoring', [
      decision(
        'ny-plan',
        'plan_confirmation',
        `Confirm the plan for ${'a-very-long-branch-name-without-any-break-'.repeat(4)}`,
        45,
      ),
    ]),
    alert: await add('ALERT', 'monitoring', [
      decision('ny-alert', 'monitor_proof', 'The worker stopped', 12),
    ]),
    // At its gate, with no decision of its own in the inbox.
    gated: await add('Gated run', 'human-gating'),
    retro: await add('RETRO', 'done', [
      decision('ny-retro', 'retrospective', 'Retrospective for the finished run', 600, {
        payload: {
          kind: 'retrospective',
          whatThisIs: 'What the run learned.',
          outcome: 'done',
          actionEffects: [{ actionId: 'dismiss', summary: 'Nothing is saved.' }],
        },
      }),
    ]),
    learnings: await add('LEARN', 'done', [
      decision('ny-improvement', 'improvement', 'Improve the worker template', 500, {
        payload: {
          kind: 'improvement',
          rationale: 'Tell workers to install first.',
          proposedChanges: [{ filePath: 'worker.md', before: 'a\n', after: 'a\nb\n' }],
        },
      }),
    ]),
  };
  writeFileSync(output, JSON.stringify(runs));
}

// The proof stack starts this same file as its seed script, with the output path as the argument.
if (process.argv[2]) {
  // Only inside that stack's throwaway root, so a stray argument never writes to a real run store.
  const { FARMSLOT_GATEWAY_PROFILE: profile, FARMSLOT_RUNS_DIR: runsDir = '' } = process.env;
  const root = path.dirname(runsDir);
  assert.ok(
    profile === 'proof' &&
      /\/tmp\/wbp-[^/]+$/.test(root) &&
      path.dirname(path.resolve(process.argv[2])) === root,
    'This script takes no arguments',
  );
  await seed(process.argv[2]);
  process.exit(0);
}

const { log, open, resize, runProof, until } = await import('./lib/sessions-proof-stack.mjs');

const STATE = `const inbox=all.find(e=>e.tagName==='DECISION-INBOX');
  const rows=all.filter(e=>e.dataset?.needsYouKey);
  const nav=all.find(e=>e.dataset?.sidebarSection==='decisions');
  const deep=r=>{const a=r.activeElement;return a?.shadowRoot?.activeElement?deep(a.shadowRoot):a;};
  const at=deep(document);
  return {inbox:Boolean(inbox),rows:rows.map(e=>e.dataset.needsYouKey),
    text:text(inbox),active:rows.filter(e=>e.hasAttribute('data-active')).map(e=>e.dataset.needsYouKey),
    focus:at?.dataset?.needsYouKey??(!at||at===document.body?'page':at.tagName.toLowerCase()),
    group:nav?.dataset.sidebarGroup??'',badge:text(id('sidebar-needs-you-badge')),
    pill:text(id('activity-pill-needs-you')),
    drawer:Boolean(id('cc-copilot-overlay-context-toggle')),
    menu:all.some(e=>e.getAttribute?.('role')==='menu'&&shown(e)),
    hunk:text(all.find(e=>e.tagName==='DIFF-REVIEW')).match(/\\d+\\/\\d+/)?.[0]??'',
    ages:ids('needs-you-age').map(text),
    sections:all.filter(e=>e.dataset?.testid?.startsWith('needs-you-section-')&&shown(e)).map(e=>e.dataset.testid.slice(18)),
    chips:Object.fromEntries(all.filter(e=>e.classList?.contains('ny-chip')).map(e=>[e.dataset.testid.slice(17),Number(text(e.querySelector('.ny-chip-count')))])),
    pressed:all.filter(e=>e.classList?.contains('ny-chip')&&e.getAttribute('aria-pressed')==='true').map(e=>e.dataset.testid.slice(17)).join(),
    approve:id('native-approve')?.disabled===false,
    cut:!inbox?[]:walk(inbox.shadowRoot).filter(e=>shown(e)&&(e.matches('button,a,[data-needs-you-key],.ny-badge'))&&!e.closest('diff-review')
      &&(e.getBoundingClientRect().right>innerWidth+1||e.getBoundingClientRect().left<0||e.scrollWidth>e.clientWidth+1&&getComputedStyle(e).display!=='inline'))
      .map(e=>e.tagName+':'+text(e).slice(0,40)),
    sideways:(b=>b?b.scrollWidth-b.clientWidth:0)(inbox?.shadowRoot.querySelector('.inbox-body'))};`;

const KEYS = { Escape: 27, Enter: 13 };

function keyboard(page) {
  return async (...names) => {
    for (const key of names) {
      const keyCode = KEYS[key] ?? key.toUpperCase().charCodeAt(0);
      const event = { key, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
      const text = key === 'Enter' ? '\r' : key.length === 1 ? key : undefined;
      await page.session.call('Input.dispatchKeyEvent', {
        type: 'keyDown',
        ...event,
        ...(text ? { text } : {}),
      });
      await page.session.call('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    }
  };
}

const visit = async ({ page, drive }, route, rows, label) => {
  await open({ page }, route);
  return drive.reach((s) => s.inbox && s.rows.length === rows, label);
};

async function shot(drive, name) {
  await drive.shot(name);
  const { cut, sideways } = await drive.state();
  assert.deepEqual([cut, sideways], [[], 0], `${name} clipped`);
}

/** Order, counts, badge, and the split between urgent work and background reviews. */
async function triage(ctx, name, urgent, learnings) {
  const { drive } = ctx;
  const { click, reach } = drive;
  const first = await visit(ctx, '#decisions', urgent.length, `${name} urgent list`);
  assert.deepEqual(first.rows, urgent, 'oldest wait first');
  assert.equal(first.group, 'primary');
  assert.equal(first.badge, String(urgent.length), 'the badge leaves background reviews out');
  assert.ok(first.pill.endsWith(String(urgent.length)), `activity bar says ${first.pill}`);
  assert.deepEqual(first.sections, ['all_urgent']);
  assert.equal(first.pressed, 'all_urgent');
  const sessions = urgent.filter((key) => key.startsWith('session:'));
  const gates = urgent.filter((key) => !key.startsWith('session:'));
  assert.deepEqual(first.chips, {
    all_urgent: urgent.length,
    sessions: sessions.length,
    run_gates: gates.length,
    review_learnings: learnings.length,
  });
  assert.ok(
    first.ages.some((age) => /^waiting \d+h \d+m$/.test(age)),
    `ages ${first.ages}`,
  );
  assert.doesNotMatch(first.text, /Retrospective for|Improve the worker/);
  await shot(drive, `${name}-1-urgent`);

  for (const [filter, rows] of [
    ['sessions', sessions],
    ['run_gates', gates],
    ['review_learnings', learnings],
  ]) {
    await click(`id('needs-you-filter-${filter}')`);
    const seen = await reach((s) => s.pressed === filter, `${name} ${filter}`);
    assert.deepEqual(seen.rows, rows, filter);
    assert.ok(seen.hash.startsWith('#decisions?') && seen.hash.includes(`view=${filter}`));
    await shot(drive, `${name}-2-${filter}`);
  }
  const reviews = await drive.state();
  assert.match(reviews.text, /Tell workers to install first/);
  assert.match(reviews.text, /What the run learned/);

  await click("id('needs-you-filter-all_urgent')");
  const back = await reach((s) => s.pressed === 'all_urgent', `${name} all urgent`);
  assert.equal(back.hash.includes('view='), false, 'the default leaves #decisions as it was');
  await click("id('needs-you-learnings-bucket')");
  await reach((s) => s.pressed === 'review_learnings', `${name} bucket opens the reviews`);
  log(`${name} triage`);
}

/** `j`/`k` stop at the ends, Escape lets go, and typing a digit in a card never answers it. */
async function keys(ctx, name, urgent) {
  const { drive, press, page } = ctx;
  const { click, reach } = drive;
  await visit(ctx, '#decisions', urgent.length, `${name} list`);
  const at = (key, label) =>
    reach((s) => s.focus === key && s.active.join() === key, `${name} ${label}`);
  await press('j');
  await at(urgent[0], 'j takes the first row');
  await press('j');
  await at(urgent[1], 'j moves down');
  await press('k', 'k');
  await at(urgent[0], 'k stops at the top');
  for (const _ of urgent) await press('j');
  await at(urgent.at(-1), 'j stops at the end');
  await shot(drive, `${name}-3-active`);
  await press('Escape');
  await reach((s) => s.focus === 'page' && s.active.length === 0, `${name} Escape lets go`);

  await open({ page }, '#decisions?view=review_learnings');
  await reach((s) => s.rows.length === 2, `${name} reviews`);
  await click("all.find(e=>e.classList?.contains('chat-input'))");
  await press('1', 'j');
  const typed = await drive.read("return all.find(e=>e.classList?.contains('chat-input')).value;");
  assert.equal(typed, '1j', 'keys in a message box are text');
  assert.equal((await drive.state()).rows.length, 2);
  // Under the pointer, the proposal's diff keeps its own `j`; elsewhere `j` moves between rows.
  await press('Escape');
  await drive.read(
    'deepBlur();function deepBlur(r=document){const a=r.activeElement;a?.shadowRoot?deepBlur(a.shadowRoot):a?.blur();}',
  );
  const point = (find) =>
    drive.read(`const e=${find};e.scrollIntoView({block:'center'});const b=e.getBoundingClientRect();
      return {x:b.left+b.width/2,y:b.top+b.height/2};`);
  const hover = async (find) =>
    page.session.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...(await point(find)) });
  await hover("all.find(e=>e.classList?.contains('dr-shortcut-hint')||e.tagName==='DIFF-REVIEW')");
  await press('Escape', 'j');
  await reach((s) => s.hunk === '1/1' && s.active.length === 0, `${name} the diff steps its hunk`);
  await hover("id('needs-you-summary')");
  await press('j');
  await at('decision:ny-improvement', 'j moves between rows again');

  // An open menu owns the keys: `j` must not reach a decision behind it.
  await visit(ctx, '#decisions', urgent.length, `${name} list again`);
  await click("id('cc-copilot-overlay-trigger')");
  await reach((s) => s.menu, `${name} Quick Actions open`);
  await press('j', '1');
  const behind = await drive.state();
  assert.deepEqual([behind.active, behind.rows], [[], urgent], 'nothing moved behind the menu');
  // Nor from inside the Co-Pilot drawer, which leaves the page visible beside it.
  await click("id('quick-action-copilot')");
  await reach((s) => s.drawer && !s.menu, `${name} Co-Pilot drawer open`);
  await click("id('cc-copilot-overlay-context-toggle')");
  const inDrawer = await drive.read(
    'const a=document.activeElement;return Boolean(a?.closest("[role=dialog]"));',
  );
  assert.equal(inDrawer, true, 'focus is in the drawer');
  await press('j', '1');
  const beside = await drive.state();
  assert.deepEqual([beside.active, beside.rows], [[], urgent], 'nothing moved beside the drawer');
  log(`${name} keys`);
}

/** Enter opens what the row is about: its chat, its run, or the decision alone. */
async function opens(ctx, name, urgent, gated) {
  const { drive, press } = ctx;
  const { reach, click } = drive;
  const go = async (key) => {
    await visit(ctx, '#decisions', urgent.length, `${name} list`);
    for (let i = 0; i <= urgent.indexOf(key); i += 1) await press('j');
    await reach((s) => s.focus === key, `${name} ${key}`);
    await press('Enter');
  };
  const chat = urgent.find((key) => key.startsWith('session:'));
  await go(chat);
  await reach((s) => s.hash.startsWith('#native?') && s.approve, `${name} chat asks for approval`);
  await drive.shot(`${name}-4-chat`);
  await go(`run:${gated}`);
  await reach((s) => s.hash.startsWith(`#run/${gated}`), `${name} gated run`);
  await go('decision:ny-blocked');
  const alone = await reach(
    (s) => s.hash.includes('gate=ny-blocked') && s.rows.length === 1,
    `${name} decision`,
  );
  assert.deepEqual(alone.rows, ['decision:ny-blocked']);
  await shot(drive, `${name}-5-decision`);
  await click("id('needs-you-show-all')");
  await reach((s) => s.rows.length === urgent.length, `${name} show all`);
  // The row's own link does the same with one click.
  await click("id('needs-you-open')");
  await reach((s) => !s.hash.startsWith('#decisions'), `${name} one click opens`);
  // Links and bookmarks made before the rename still land here.
  await visit(ctx, '#inbox?gate=ny-retro', 1, `${name} old link`);
  log(`${name} opens`);
}

/** Answering updates the list and the badge, keeps the place, and reaches the gateway. */
async function answers({ page, drive, press, client, call }, urgent, runs) {
  const { reach, click } = drive;
  await visit({ page, drive }, '#decisions', urgent.length, 'list');
  await press('j');
  await reach((s) => s.focus === 'decision:ny-blocked', 'oldest decision');
  await press('1');
  const left = await reach((s) => s.rows.length === urgent.length - 1, 'answered decision leaves');
  assert.equal(left.badge, String(urgent.length - 1));
  assert.deepEqual(left.active, [urgent[1]], 'the next row takes its place');
  assert.notEqual(left.focus, urgent[1], 'unfocused, so another `1` cannot answer it');
  const { run } = await client.call('run.get', { runId: runs.blocked });
  assert.equal(run.decisions[0].resolvedAction, 'dismiss');

  await click("all.find(e=>e.dataset?.decisionId==='ny-alert'&&e.dataset.actionId==='dismiss')");
  await reach((s) => !s.rows.includes('decision:ny-alert'), 'a click answers too');
  await call('native.session.close', {});
  const rest = await reach((s) => s.rows.length === urgent.length - 3, 'a closed chat leaves');
  assert.equal(rest.badge, String(urgent.length - 3));

  await client.call('run.cancel', { runId: runs.gated });
  await click("all.find(e=>e.dataset?.decisionId==='ny-plan'&&e.dataset.actionId==='dismiss')");
  const empty = await reach((s) => s.rows.length === 0 && s.badge === '', 'nothing left');
  assert.match(empty.text, /Nothing needs you right now/);
  assert.equal(empty.chips.review_learnings, 2, 'reviews still wait, uncounted');
  await shot(drive, 'phone-6-empty');
  log('answers');
}

async function prove({ client, create, page, drive, runs }) {
  const { session: chat } = await until(() => create({ name: 'needs-you-chat' }), 'chat', 90_000);
  const call = (method, params) =>
    client.call(method, { sessionId: chat.id, executionNodeId: 'local', ...params });
  await call('native.session.send', { text: 'approval', commandId: crypto.randomUUID() });
  const ctx = { client, call, page, drive, press: keyboard(page) };
  const urgent = [
    'decision:ny-blocked',
    'decision:ny-plan',
    'decision:ny-alert',
    `session:local:${chat.id}`,
    `run:${runs.gated}`,
  ];
  const learnings = ['decision:ny-improvement', 'decision:ny-retro'];
  for (const [name, width, height, mobile] of [
    ['desktop', 1280, 860, false],
    ['phone', 375, 812, true],
  ]) {
    await resize(page, width, height, mobile);
    await triage(ctx, name, urgent, learnings);
    await keys(ctx, name, urgent);
    await opens(ctx, name, urgent, runs.gated);
  }
  await answers(ctx, urgent, runs);
  return { urgent, learnings };
}

await runProof(fileURLToPath(import.meta.url), STATE, prove, { built: true });
