// The Needs You channel, end to end on the built bundle: a private gateway with seeded runs, a local
// chat on the fixture runner that really asks for approval, and real keys and clicks in a browser at
// 1280x860 and 375x812. Never touches the operator gateway.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-needs-you-channel.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

/**
 * Runs in the gateway's environment before it boots: gates on runs, two decisions without a run and
 * two background reviews.
 */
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
        'engine_output_review',
        `Review the output of ${'a-very-long-branch-name-without-any-break-'.repeat(4)}`,
        45,
        {
          payload: { kind: 'output-review', manifestDigest: 'digest', reportPath: 'report.md' },
          actions: [
            { id: 'mark-reviewed', label: 'Mark reviewed', style: 'primary' },
            { id: 'close-run', label: 'Close run', style: 'danger' },
          ],
        },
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
  // Decisions no run owns, as workers and `farmslot roadmap` write them.
  const standalone = (id, minutes, title, context) => {
    const task = path.join(process.env.FARMSLOT_PROJECTS_DIR, 'needs-you-proof', 'tasks', id);
    mkdirSync(task, { recursive: true });
    const { createdAt, ...rest } = decision(id, 'blocked_alert', title, minutes);
    writeFileSync(
      path.join(task, '.pending_decision.json'),
      JSON.stringify({ ...rest, context, created_at: createdAt }),
    );
  };
  standalone('ny-idea', 100, 'Review the promotion of an idea', {
    kind: 'roadmap-promotion',
    route: '#roadmap?item=ri_proof',
  });
  standalone('ny-alone', 20, 'A build outside any run is stuck', {});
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

const { env, log, open, resize, runProof, temporary, until } =
  await import('./lib/sessions-proof-stack.mjs');
env.FARMSLOT_PROJECTS_DIR = path.join(temporary, 'projects');
mkdirSync(env.FARMSLOT_PROJECTS_DIR);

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
    answers:all.filter(e=>e.dataset?.actionId&&shown(e)).map(e=>e.dataset.decisionId+':'+e.dataset.actionId),
    copilot:ids('decision-ask-copilot').length,
    links:rows.flatMap(row=>[...row.querySelectorAll('[data-testid="needs-you-open"]')].map(a=>text(a)+' '+a.getAttribute('href'))),
    home:ids('needs-call-card').map(e=>({key:e.dataset.needsKey,buttons:e.querySelectorAll('button').length,links:[...e.querySelectorAll('a')].map(a=>text(a)+' '+a.getAttribute('href'))})),
    run:text(all.find(e=>e.classList?.contains('gate-section')&&shown(e))),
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
async function triage(ctx, name, urgent, learnings, links) {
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
  assert.deepEqual(first.links, links, 'each row links to the screen that answers it');
  assert.deepEqual(first.answers, [], 'the list answers nothing itself');
  assert.equal(first.copilot, urgent.filter((key) => key.startsWith('decision:')).length);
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
  assert.deepEqual(reviews.answers, []);
  assert.match(reviews.links.join(), /Open decision → #decisions\?gate=ny-improvement/);
  assert.match(reviews.links.join(), /Open review → #family\//);

  await click("id('needs-you-filter-all_urgent')");
  const back = await reach((s) => s.pressed === 'all_urgent', `${name} all urgent`);
  assert.equal(back.hash.includes('view='), false, 'the default leaves #decisions as it was');
  await click("id('needs-you-learnings-bucket')");
  await reach((s) => s.pressed === 'review_learnings', `${name} bucket opens the reviews`);
  log(`${name} triage`);
}

/** `j`/`k` stop at the ends, Escape lets go, and a digit answers nothing from the list. */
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
  await press('1', '2');
  // Long enough for an answer to reach the gateway and come back.
  await delay(500);
  assert.deepEqual((await drive.state()).rows, urgent, 'a digit answers nothing');
  const { run } = await ctx.client.call('run.get', { runId: ctx.runs.blocked });
  assert.equal(run.decisions[0].resolvedAt, undefined);
  for (const _ of urgent) await press('j');
  await at(urgent.at(-1), 'j stops at the end');
  await shot(drive, `${name}-3-active`);
  await press('Escape');
  await reach((s) => s.focus === 'page' && s.active.length === 0, `${name} Escape lets go`);

  await open({ page }, '#decisions?gate=ny-improvement');
  await reach((s) => s.rows.length === 1 && s.answers.length === 2, `${name} proposal`);
  await click("all.find(e=>e.classList?.contains('chat-input'))");
  await press('1', 'j');
  const typed = await drive.read("return all.find(e=>e.classList?.contains('chat-input')).value;");
  assert.equal(typed, '1j', 'keys in a message box are text');
  assert.equal((await drive.state()).rows.length, 1);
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
  await reach(
    (s) => s.hash.startsWith(`#run/${ctx.runs.blocked}`) && /Dismiss/.test(s.run),
    `${name} the run shows the decision and its answers`,
  );
  await go('decision:ny-plan');
  await reach(
    (s) => s.hash.startsWith(`#run/${ctx.runs.plan}`) && /Mark reviewed/.test(s.run),
    `${name} the run shows its output review`,
  );
  await drive.shot(`${name}-5-output-review`);
  await go('decision:ny-alone');
  const alone = await reach(
    (s) => s.hash.includes('gate=ny-alone') && s.rows.length === 1,
    `${name} decision`,
  );
  assert.deepEqual(alone.rows, ['decision:ny-alone']);
  assert.match(alone.text, /What should the run do next/);
  assert.deepEqual(alone.answers, ['ny-alone:dismiss', 'ny-alone:keep']);
  assert.deepEqual(alone.links, [], 'an opened decision does not link to itself');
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

/** Home's cards link to the same screens and hold no button. */
async function home({ page, drive }, name, urgent, links) {
  await open({ page }, '#home');
  const { home: cards } = await drive.reach((s) => s.home.length === 6, `${name} Home`);
  assert.deepEqual(
    cards.map((card) => card.key),
    urgent.slice(0, 6),
  );
  assert.ok(cards.every((card) => card.buttons === 0));
  // Six of the seven cards show; the roadmap request has two links.
  assert.deepEqual(
    cards.flatMap((card) => card.links),
    links.slice(0, 7),
  );
  await drive.shot(`${name}-7-home`);
  log(`${name} home`);
}

/** Answering on the screens that own the decisions updates the list, the badge and the gateway. */
async function answers({ page, drive, press, client, call }, urgent, runs) {
  const { reach, click } = drive;
  const list = (rows, label) => visit({ page, drive }, '#decisions', rows, label);
  // On its own page a decision takes a digit.
  await visit({ page, drive }, '#decisions?gate=ny-alone', 1, 'opened decision');
  await press('j');
  await reach((s) => s.focus === 'decision:ny-alone', 'opened decision in focus');
  await press('1');
  await reach((s) => s.rows.length === 0, 'answered by its key');
  const left = await list(urgent.length - 1, 'answered decision left the list');
  assert.equal(left.badge, String(urgent.length - 1));

  await visit({ page, drive }, '#decisions?gate=ny-idea', 1, 'the roadmap request');
  await click("all.find(e=>e.dataset?.decisionId==='ny-idea'&&e.dataset.actionId==='dismiss')");
  await reach((s) => s.rows.length === 0, 'a click answers too');

  await open({ page }, `#run/${runs.blocked}`);
  await click("all.find(e=>e.classList?.contains('gate-action-btn')&&/Dismiss/.test(text(e)))");
  await until(async () => {
    const { run } = await client.call('run.get', { runId: runs.blocked });
    return run.decisions[0].resolvedAction === 'dismiss';
  }, 'answered on the run');

  await call('native.session.close', {});
  for (const id of [runs.gated, runs.plan, runs.alert])
    await client.call('run.cancel', { runId: id });
  await list(0, 'nothing left');
  // A list still loading has no rows either, so wait for the reviews it must end up with.
  const empty = await reach(
    (s) => s.badge === '' && s.chips.review_learnings === 2,
    'no badge, and the reviews still wait uncounted',
  );
  assert.deepEqual(empty.rows, []);
  assert.match(empty.text, /Nothing needs you right now/);
  await shot(drive, 'phone-6-empty');
  log('answers');
}

async function prove({ client, create, page, drive, runs }) {
  const { session: chat } = await until(() => create({ name: 'needs-you-chat' }), 'chat', 90_000);
  const call = (method, params) =>
    client.call(method, { sessionId: chat.id, executionNodeId: 'local', ...params });
  await call('native.session.send', { text: 'approval', commandId: crypto.randomUUID() });
  const ctx = { client, call, page, drive, runs, press: keyboard(page) };
  const urgent = [
    'decision:ny-blocked',
    'decision:ny-idea',
    'decision:ny-plan',
    'decision:ny-alone',
    'decision:ny-alert',
    `session:local:${chat.id}`,
    `run:${runs.gated}`,
  ];
  const links = [
    `Open run → #run/${runs.blocked}`,
    'Open roadmap item → #roadmap?item=ri_proof',
    'Open decision → #decisions?gate=ny-idea',
    `Open run to review → #run/${runs.plan}`,
    'Open decision → #decisions?gate=ny-alone',
    `Open run → #run/${runs.alert}`,
    `Open chat → #native?sessionId=${chat.id}&executionNodeId=local`,
    `Open run → #run/${runs.gated}`,
  ];
  const learnings = ['decision:ny-improvement', 'decision:ny-retro'];
  for (const [name, width, height, mobile] of [
    ['desktop', 1280, 860, false],
    ['phone', 375, 812, true],
  ]) {
    await resize(page, width, height, mobile);
    await triage(ctx, name, urgent, learnings, links);
    await home(ctx, name, urgent, links);
    await keys(ctx, name, urgent);
    await opens(ctx, name, urgent, runs.gated);
  }
  await answers(ctx, urgent, runs);
  return { urgent, learnings };
}

await runProof(fileURLToPath(import.meta.url), STATE, prove, { built: true });
