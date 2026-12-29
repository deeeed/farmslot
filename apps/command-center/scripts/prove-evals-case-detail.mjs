// One stored case on `#evals`: its provenance and the form that edits it, its prompt, the case
// switcher, Launch for that case alone, and its live trials beside the archived ones. Real clicks
// and typing against a private gateway, desktop and phone.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-evals-case-detail.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import path from 'node:path';

import { sortEvalCases } from '@farmslot/protocol';

import {
  env,
  log,
  open,
  reload,
  resize,
  runProof,
  temporary,
} from './lib/sessions-proof-stack.mjs';

const STATE = `const link=n=>{const e=id('eval-provenance-link-'+n);
    return e&&[text(e),e.getAttribute('href'),e.target,e.rel];};
  const prompt=id('eval-case-prompt'),intake=id('eval-intake'),choice=id('eval-case-choice');
  return {links:Object.fromEntries(['pr','jira','base','merge'].map(n=>[n,link(n)??null])),
    strip:text(id('eval-provenance')),error:text(all.find(e=>e.getAttribute?.('role')==='alert'&&shown(e))),
    badges:all.filter(e=>e.dataset?.testid?.startsWith('eval-provenance-badge-')).map(text),
    form:Boolean(id('eval-provenance-form')),
    promptTags:prompt&&[...prompt.querySelectorAll('h1,strong,li,pre,script,img')].map(e=>e.tagName),
    promptText:text(prompt),promptLinks:prompt&&[...prompt.querySelectorAll('a')].map(e=>e.getAttribute('href')),
    xss:window.__xss??null,copy:text(id('eval-prompt-copy')),
    intake:intake&&intake.open,intakeText:intake?intake.innerText:'',
    position:text(choice?.parentElement).match(/Case \\d+ of \\d+/)?.[0]??'',choice:choice?.value??'',
    options:choice?.options.length??0,
    live:ids('eval-case-live-trial').map(text),deltas:ids('eval-live-delta').map(text),
    liveBase:ids('eval-case-live-trial').filter(e=>e.classList.contains('base')).map(e=>e.dataset.rowId),
    liveNote:text(id('eval-case-live-trials')),
    engines:ids('eval-case-live-trial').map(e=>text(e.querySelector('.case'))+': '+[...e.querySelectorAll('runner-model-badge')].map(b=>b.runner+' '+b.model)),
    full:ids('eval-open-full').map(e=>e.getAttribute('href')),
    archived:all.filter(e=>e.tagName==='ARTICLE'&&shown(e)&&/bench-/.test(text(e))).map(text),
    detail:all.some(e=>e.tagName==='RUN-DETAIL'&&shown(e)),
    basket:ids('eval-dataset-cases').flatMap(e=>[...e.querySelectorAll('input')].map(i=>i.checked)),
    wide:all.filter(e=>shown(e)&&e.closest?.('.evals-page,.eval-scroll')
      &&!e.closest('.table-scroll,pre')&&e.getBoundingClientRect().right>innerWidth+1)
      .map(e=>e.tagName+'.'+e.className)};`;
const test = (name) => `id('${name}')`;
const commit = (letter) => [
  `https://github.com/example/shop/commit/${letter.repeat(40)}`,
  '_blank',
  'noopener noreferrer',
];

/** A full-page look at one part of the case: scrolled to it, inside the page. */
async function shot({ drive }, name, find) {
  await drive.read(`${find}?.scrollIntoView({block:'start'})`);
  await drive.shot(name);
  assert.deepEqual((await drive.state()).wide, [], `${name} stays inside the page`);
  log(name);
}

async function proveCase(context, size) {
  const { drive, runs } = context;
  const route = `#evals?view=datasets&dataset=${runs.datasetId}`;
  await open(context, `${route}&evalCase=cart-total`);
  const seen = await drive.reach((s) => s.live.length === 4 && s.archived.length === 2, 'the case');
  assert.deepEqual(seen.links, {
    pr: [
      'PRexample/shop#101 ↗',
      'https://github.com/example/shop/pull/101',
      '_blank',
      'noopener noreferrer',
    ],
    jira: [
      'JiraSHOP-101 ↗',
      'https://jira.example.com/browse/SHOP-101',
      '_blank',
      'noopener noreferrer',
    ],
    base: ['Baseaaaaaaaa ↗', ...commit('a')],
    merge: ['Mergebbbbbbbb ↗', ...commit('b')],
  });
  assert.deepEqual(seen.badges, ['Splitholdout', 'Cohortwave-3', 'Merged2026-04-05']);
  await shot(context, `${size}-provenance`, test('eval-case-choice'));

  // Formatted, with every tag and script address of the text inert.
  assert.deepEqual(seen.promptTags, ['H1', 'STRONG', 'LI', 'LI', 'PRE']);
  assert.match(seen.promptText, /onerror=/, 'a tag in the prompt is shown as text');
  assert.ok(seen.promptLinks.every((href) => !href || /^https:/.test(href)));
  assert.equal(seen.xss, null);
  assert.equal(seen.copy, 'Copy');
  await drive.click(test('eval-prompt-copy'));
  await drive.reach((s) => s.copy === 'Copied', 'copied');
  await shot(context, `${size}-prompt`, test('eval-case-prompt'));

  assert.equal(seen.intake, false, 'nothing stored, so it is closed');
  assert.doesNotMatch(seen.intakeText, /Original text not stored|Open intake JSON/);
  await drive.click(`${test('eval-intake')}?.querySelector('summary')`);
  await drive.reach((s) => /Original text not stored/.test(s.intakeText), 'intake opens');

  return route;
}

async function proveTrials(context, size) {
  const { drive, runs } = context;
  const seen = await drive.state();
  assert.match(seen.liveNote, /Compared with .+ \(archived\)/);
  assert.ok(seen.deltas.includes('+3.5 min') && seen.deltas.includes('+17 turns'));
  await drive.click(
    `ids('eval-case-live-trial').find(e=>e.dataset.rowId==='${runs.first}').querySelector('.pin-baseline')`,
  );
  const pinned = await drive.reach((s) => s.liveBase[0] === runs.first, 'a live baseline');
  assert.match(pinned.hash, new RegExp(`evalBase=${runs.first}`));
  assert.match(pinned.liveNote, /Compared with Codex arm/);
  // The failed trial recorded only its turns, and the running one is not compared yet.
  assert.deepEqual([...pinned.deltas].sort(), ['+$0.2500', '+6 turns', '−15 turns', '−2.5 min']);
  assert.ok(pinned.live.some((card) => /Claude arm.*done/.test(card)));
  assert.ok(
    pinned.engines.some((engine) => /^Claude arm: claude claude-opus/.test(engine)),
    pinned.engines.join(),
  );
  assert.equal(pinned.archived.length, 2, 'the archived cards stay');
  await shot(context, `${size}-live-trials`, test('eval-case-live-trials'));
  await open(context, pinned.hash);
  await drive.reach((s) => s.liveBase[0] === runs.first, 'the pin survives a reload');
  // The card, its detail and its diff all open beside the list, and Back returns to the same case.
  const card = `ids('eval-case-live-trial').find(e=>e.dataset.rowId==='${runs.second}')`;
  for (const [find, diff] of [
    [`${card}.querySelector('.case')`, false],
    [`${card}.querySelector('[data-testid=eval-live-run-link]')`, false],
    [`${card}.querySelector('[data-testid=eval-live-diff-link]')`, true],
  ]) {
    await drive.click(find);
    const opened = await drive.reach((s) => s.detail && !s.live.length, `${find} opens`);
    assert.match(opened.hash, new RegExp(`^#evals\\?.*[?&]run=${runs.second}`));
    assert.equal(/[?&]tab=diff/.test(opened.hash), diff);
    assert.deepEqual(opened.full, [`#run/${runs.second}`]);
    await shot(context, `${size}-live-run${diff ? '-diff' : ''}`, test('eval-panel-back'));
    await drive.click(test('eval-panel-back'));
    const back = await drive.reach((s) => s.live.length === 4 && !s.detail, 'back to the case');
    assert.equal(back.liveBase[0], runs.first, 'the baseline stays pinned');
    assert.doesNotMatch(back.hash, /[?&](run|tab)=/);
  }
  // A running trial has no captured diff yet, so its button leads to the live diff of its slot.
  const active = "ids('eval-case-live-trial').find(e=>/Running arm/.test(text(e)))";
  await drive.click(`${active}.querySelector('[data-testid=eval-live-diff-link]')`);
  const slot = await drive.reach((s) => !/^#evals/.test(s.hash), 'the live diff of the slot');
  assert.match(slot.hash, /demo-1/);
  assert.match(slot.hash, new RegExp(runs.running));
  await drive.read('history.back()');
  await drive.reach((s) => s.live.length === 4 && !s.detail, 'back to the case from the slot');
  log(`${size}-trials`);
}

async function proveSwitch(context, size, route) {
  const { drive, page, call, runs } = context;
  // Newest first, so the edit of one pass moves that case for the next.
  const { cases } = await call('eval.dataset.get', { datasetId: runs.datasetId });
  const order = sortEvalCases(cases, 'newest').map(({ caseId }) => caseId);
  await open(context, `${route}&evalCase=${order[0]}`);
  const first = await drive.reach((s) => s.position === 'Case 1 of 3', 'the first case');
  assert.equal(first.options, 3);
  await drive.click(test('eval-case-next'));
  await drive.reach((s) => s.position === 'Case 2 of 3' && s.choice === order[1], 'Next');
  await drive.click(test('eval-case-previous'));
  await drive.reach((s) => s.position === 'Case 1 of 3', 'Previous');
  // By number, as a keyboard user picks from the focused list.
  await drive.read(`${test('eval-case-choice')}.focus()`);
  await page.session.call('Input.dispatchKeyEvent', { type: 'char', text: '3', key: '3' });
  const typed = await drive.reach((s) => s.position === 'Case 3 of 3', 'picked by typing');
  assert.match(typed.hash, new RegExp(`evalCase=${order[2]}`));

  await open(context, `${route}&evalCase=unsafe`);
  const unsafe = await drive.reach((s) => s.choice === 'unsafe' && s.intake, 'the unsafe case');
  assert.equal(unsafe.links.jira, null, 'a script address is no link');
  assert.match(unsafe.strip, /SHOP-103/);
  assert.equal(unsafe.links.pr[1], 'https://github.com/example/shop/pull/103');
  assert.equal(unsafe.xss, null);
  assert.match(unsafe.intakeText, /as PR 103 did/);
  await shot(context, `${size}-unsafe-links`, test('eval-case-choice'));
}

async function proveEdit(context, size, route) {
  const { drive, call, runs } = context;
  const read = async () => {
    const { cases } = await call('eval.dataset.get', { datasetId: runs.datasetId });
    return cases.find((entry) => entry.caseId === 'receipt');
  };
  const before = await read();
  await open(context, `${route}&evalCase=receipt`);
  const packaged = await drive.reach((s) => s.links.merge, 'facts of the reference package');
  assert.deepEqual(packaged.links.merge, ['Mergecccccccc ↗', ...commit('c')]);
  assert.ok(packaged.badges.includes('Branchfix/receipt'));
  await drive.click(test('eval-provenance-edit'));
  await drive.reach((s) => s.form, 'the form');
  const replace = async (key, value) => {
    await drive.read(`${test(`eval-provenance-${key}`)}.select()`);
    await drive.click(test(`eval-provenance-${key}`));
    await drive.read(`${test(`eval-provenance-${key}`)}.select()`);
    await context.page.session.call('Input.insertText', { text: value });
  };
  const key = size === 'desktop' ? 'SHOP-1' : 'SHOP-2';
  await replace('jiraKey', key.toLowerCase());
  await replace('jiraUrl', 'javascript:alert(1)');
  await drive.click(test('eval-provenance-save'));
  const refused = await drive.reach((s) => /jiraUrl needs an http/.test(s.error), 'refused');
  assert.ok(refused.form, 'what was typed stays');
  assert.deepEqual(await read(), before, 'nothing is stored');
  await assert.rejects(
    call('eval.dataset.case.upsert', {
      datasetId: runs.datasetId,
      case: {
        caseId: 'receipt',
        taskProfile: before.taskProfile,
        source: before.source,
        objectiveHash: before.objectiveHash,
        metadata: { jiraUrl: 'javascript:alert(1)' },
      },
    }),
    /jiraUrl/,
  );
  // Someone else edits another field while this form is open.
  const cohort = `wave-${size}`;
  await call('eval.dataset.case.upsert', {
    datasetId: runs.datasetId,
    case: {
      caseId: 'receipt',
      taskProfile: before.taskProfile,
      source: before.source,
      objectiveHash: before.objectiveHash,
    },
    metadataPatch: { cohort },
  });
  await replace('jiraUrl', `https://jira.example.com/browse/${key}`);
  await shot(context, `${size}-provenance-edit`, test('eval-case-choice'));
  await drive.click(test('eval-provenance-save'));
  // The form closes before the case is read again, and the other size left its own link here.
  await drive.reach(
    (s) => !s.form && s.links.jira?.[1] === `https://jira.example.com/browse/${key}`,
    'saved link',
  );
  const after = await read();
  assert.deepEqual(after.metadata, {
    split: 'dev',
    cohort,
    jiraKey: key,
    jiraUrl: `https://jira.example.com/browse/${key}`,
  });
  assert.deepEqual(
    [after.objectiveHash, after.problemStatement, after.source],
    [before.objectiveHash, before.problemStatement, before.source],
  );
  await shot(context, `${size}-provenance-saved`, test('eval-case-choice'));
}

async function proveLaunch(context, size) {
  const { drive, runs } = context;
  await drive.click(test('eval-launch-case'));
  const one = [false, true, false];
  const picked = (s) => JSON.stringify(s.basket) === JSON.stringify(one);
  const plan = await drive.reach(picked, 'only this case is picked');
  assert.match(plan.hash, /view=plan/);
  assert.match(plan.hash, new RegExp(`dataset=${runs.datasetId}`));
  await shot(context, `${size}-launch-trial`, test('eval-dataset-cases'));
  await reload(context);
  await drive.reach(picked, 'the pick survives a reload');
}

async function prove(context) {
  for (const [size, width, height] of [
    ['desktop', 1440, 900],
    ['phone', 390, 844],
  ]) {
    await resize(context.page, width, height, size === 'phone');
    const route = await proveCase(context, size);
    await proveTrials(context, size);
    await proveSwitch(context, size, route);
    await proveEdit(context, size, route);
    await proveLaunch(context, size);
  }
  return { checked: ['desktop', 'phone'] };
}

env.FARMSLOT_PROJECTS_DIR = path.join(temporary, 'projects');
env.FARMSLOT_EVAL_DATASET_ROOT = path.join(temporary, 'bench');
await runProof('apps/command-center/scripts/evals-case-detail-proof-fixture.mts', STATE, prove);
