// Tags of eval datasets and cases on `#evals`: added, edited and removed in place, filtering their
// list by a click on a pill, and held by the link and the gateway over a reload. Real clicks and
// typing against a private gateway, desktop and phone.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-evals-tags.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import path from 'node:path';

import {
  env,
  log,
  open,
  reload,
  resize,
  runProof,
  temporary,
} from './lib/sessions-proof-stack.mjs';

const STATE = `const editors=ids('eval-tags').filter(shown);
  const pills=e=>[...e.shadowRoot.querySelectorAll('[data-testid=tag-pill]')];
  return {tags:Object.fromEntries(editors.map(e=>[e.dataset.owner,pills(e).map(text)])),
    pressed:editors.flatMap(e=>pills(e).filter(p=>p.getAttribute('aria-pressed')==='true')
      .map(p=>e.dataset.owner+text(p))),
    editing:Boolean(id('tag-input')),
    datasets:ids('eval-dataset-card').filter(shown).length,rows:ids('eval-case-row').filter(shown).length,
    choices:ids('eval-filter-evalTag').filter(shown).map(e=>[...e.options].map(o=>text(o))),
    form:Boolean(id('eval-provenance-form')),domain:Boolean(id('eval-provenance-domain')),
    split:Boolean(id('eval-provenance-split')),
    position:text(id('eval-case-choice')?.parentElement).match(/Case \\d+ of \\d+/)?.[0]??'',
    scroll:document.documentElement.scrollWidth-innerWidth,
    wide:all.filter(e=>shown(e)&&e.closest?.('.evals-page,.eval-scroll')
      &&!e.closest('.table-scroll,.matrix,pre')&&e.getBoundingClientRect().right>innerWidth+1)
      .map(e=>e.tagName+'.'+e.className)};`;
const test = (name) => `id('${name}')`;
const editor = (owner) => `ids('eval-tags').filter(shown).find(e=>e.dataset.owner==='${owner}')`;
const inside = (owner, name) =>
  `${editor(owner)}?.shadowRoot.querySelector('[data-testid=${name}]')`;
const pill = (owner, tag) =>
  `[...${editor(owner)}.shadowRoot.querySelectorAll('[data-testid=tag-pill]')].find(e=>text(e)==='#${tag}')`;

async function shot({ drive }, name) {
  await drive.shot(name);
  const { wide, scroll } = await drive.state();
  assert.deepEqual(wide, [], `${name} stays inside the page`);
  assert.ok(scroll <= 0, `${name} does not scroll sideways`);
  log(name);
}

/** Types a whole new list over the old one and saves it. */
async function edit({ drive, page }, owner, typed, expected, name, meanwhile) {
  await drive.click(inside(owner, 'tag-manage'));
  await drive.reach((s) => s.editing, 'the tag form');
  await drive.click(inside(owner, 'tag-input'));
  await drive.read(`${inside(owner, 'tag-input')}.select()`);
  if (typed) await page.session.call('Input.insertText', { text: typed });
  else
    for (const type of ['keyDown', 'keyUp'])
      await page.session.call('Input.dispatchKeyEvent', {
        type,
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
      });
  if (name) await shot({ drive }, name);
  await meanwhile?.();
  await drive.click(inside(owner, 'tag-save'));
  await drive.reach(
    (s) => !s.editing && JSON.stringify(s.tags[owner] ?? []) === JSON.stringify(expected),
    `${owner} shows ${expected}`,
  );
}

async function proveDatasets(context, size) {
  const { drive, call, runs } = context;
  const { datasetId } = runs;
  await open(context, '#evals?view=datasets');
  const first = await drive.reach((s) => s.datasets === 2, 'both datasets');
  assert.deepEqual(first.choices, [], 'no tag, so nothing to choose');
  await edit(
    context,
    datasetId,
    'Checkout, #Wave 1, checkout',
    ['#checkout', '#wave-1'],
    `${size}-dataset-edit`,
  );
  const stored = async () => (await call('eval.dataset.get', { datasetId })).dataset;
  assert.deepEqual((await stored()).tags, ['checkout', 'wave-1']);
  assert.equal((await stored()).items.length, 3);

  await drive.click(pill(datasetId, 'checkout'));
  const filtered = await drive.reach((s) => s.datasets === 1, 'only the tagged dataset');
  assert.match(filtered.hash, /evalTag=checkout/);
  assert.deepEqual(filtered.pressed, [`${datasetId}#checkout`]);
  assert.deepEqual(filtered.choices, [['All', '#checkout', '#wave-1']]);
  await shot(context, `${size}-datasets-filtered`);
  await reload(context);
  await drive.reach(
    (s) => s.datasets === 1 && s.pressed.length === 1,
    'the filter survives a reload',
  );
  await drive.click(pill(datasetId, 'checkout'));
  const all = await drive.reach((s) => s.datasets === 2, 'the same pill clears it');
  assert.doesNotMatch(all.hash, /evalTag/);
}

async function proveCases(context, size) {
  const { drive, call, runs } = context;
  const { datasetId } = runs;
  const route = `#evals?view=datasets&dataset=${datasetId}`;
  await open(context, `${route}&evalCase=cart-total`);
  await drive.reach((s) => /^Case \d of 3$/.test(s.position) && s.tags['cart-total'], 'the case');
  const read = async () =>
    (await call('eval.dataset.get', { datasetId })).cases.find((c) => c.caseId === 'cart-total');
  const before = await read();
  // Someone else corrects the case while the form is open here.
  const source = { ...before.source, title: `Corrected on ${size}` };
  await edit(
    context,
    'cart-total',
    'Discount, flaky',
    ['#discount', '#flaky'],
    `${size}-case-edit`,
    () => call('eval.dataset.case.upsert', { datasetId, case: { ...before, source } }),
  );
  const after = await read();
  assert.deepEqual(after.tags, ['discount', 'flaky']);
  assert.deepEqual(after.metadata, before.metadata, 'provenance is left alone');
  assert.deepEqual(after.source, source, 'and so is the correction');
  await drive.click(test('eval-provenance-edit'));
  const form = await drive.reach((s) => s.form, 'the provenance form');
  assert.deepEqual([form.split, form.domain], [true, false], 'Split stays and Domain is gone');
  await shot(context, `${size}-case-no-domain`);

  await drive.click(pill('cart-total', 'flaky'));
  const listed = await drive.reach((s) => s.rows === 1, 'the cases that share the tag');
  assert.match(listed.hash, /evalTag=flaky/);
  assert.doesNotMatch(listed.hash, /evalCase=/);
  assert.ok(listed.pressed.includes('cart-total#flaky'));
  await drive.read(`${editor('cart-total')}.scrollIntoView({block:'center'})`);
  await shot(context, `${size}-cases-filtered`);
  await open(context, listed.hash);
  await drive.reach((s) => s.rows === 1, 'the link alone shows the same cases');
  await drive.click(pill('cart-total', 'flaky'));
  await drive.reach((s) => s.rows === 3, 'every case again');

  // The next size starts from untagged records, and clearing is itself proved.
  await open(context, `${route}&evalCase=cart-total`);
  await drive.reach((s) => s.tags['cart-total']?.length === 2, 'the case again');
  await edit(context, 'cart-total', '', []);
  assert.equal((await read()).tags, undefined);
  await call('eval.dataset.update', { datasetId, tags: [] });
}

async function prove(context) {
  for (const [size, width, height] of [
    ['desktop', 1440, 900],
    ['phone', 390, 844],
  ]) {
    await resize(context.page, width, height, size === 'phone');
    await proveDatasets(context, size);
    await proveCases(context, size);
  }
  return { checked: ['desktop', 'phone'] };
}

env.FARMSLOT_PROJECTS_DIR = path.join(temporary, 'projects');
env.FARMSLOT_EVAL_DATASET_ROOT = path.join(temporary, 'bench');
await runProof('apps/command-center/scripts/evals-case-detail-proof-fixture.mts', STATE, prove);
