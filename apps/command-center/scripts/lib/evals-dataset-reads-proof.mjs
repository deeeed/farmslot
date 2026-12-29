// How `#evals` reads its stored datasets, and what the parts of prove-evals-ux.mjs share.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { log, open, resize, stopGateway, until } from './sessions-proof-stack.mjs';

export const SIZES = [
  ['desktop', 1440, 900],
  ['phone', 390, 844],
];
export const test = (name) => `id('${name}')`;
/** The open panel comes after the list, which has the same filters. */
export const last = (name) => `ids('${name}').at(-1)`;
export const COUNTED = (count) => /^0 trials$|live trials? →$/.test(count);
export const CHECKOUT_CARD = `ids('eval-dataset-card').find(e=>text(e.querySelector('.case'))==='Checkout regressions')`;

export async function checked({ drive }, name) {
  await drive.shot(name);
  const { wide, sideways } = await drive.state();
  assert.deepEqual([wide, sideways], [[], 0], `${name} stays inside the page`);
  log(name);
}

/** Every dataset is counted from one list that brings the cases, never from a read of each. */
export async function proveReads(context, size) {
  const { drive, page } = context;
  const sent = [];
  await page.session.call('Network.enable');
  const stop = page.session.on('Network.webSocketFrameSent', ({ response }) => {
    if (!response.payloadData.startsWith('{')) return;
    const { method, params } = JSON.parse(response.payloadData);
    if (/^eval\.dataset\./.test(method)) sent.push([method, params]);
  });
  await open(context, '#evals?view=datasets');
  const { cards } = await drive.reach(
    (s) => s.cards >= 21 && s.counts.length === s.cards && s.counts.every(COUNTED),
    'every dataset counted',
  );
  // Reads of single datasets would start as soon as the list is shown.
  await delay(500);
  assert.deepEqual(sent, [['eval.dataset.list', { includeCases: true }]]);
  sent.length = 0;
  await drive.click(CHECKOUT_CARD + ".querySelector('.case')");
  await drive.reach((s) => s.caseRows.length === 25, 'the open dataset');
  await until(() => sent.length, 'its own read');
  await delay(500);
  assert.deepEqual(
    sent.map(([method]) => method),
    ['eval.dataset.get'],
    'an open dataset is still read on its own',
  );
  sent.length = 0;
  await drive.click("all.filter(e=>e.tagName==='BUTTON'&&text(e)==='Refresh'&&shown(e)).at(-1)");
  await until(() => sent.length >= 2, 'a refresh');
  await delay(500);
  assert.deepEqual(sent.map(([method]) => method).sort(), [
    'eval.dataset.get',
    'eval.dataset.list',
  ]);
  stop();
  await page.session.call('Network.disable');
  log(`${size}-reads`, `${cards} datasets, 1 eval.dataset.list, 0 eval.dataset.get`);
}

/** The live trials of these stored cases: one, three and none. */
const SHARED_CASES = ['Checkout case 101', 'Checkout case 100', 'Checkout case 102'];

/**
 * The list and an open dataset's own read are two snapshots, and every view takes the newer one.
 * Runs after the parts that count datasets, because it adds some.
 */
export async function proveSnapshots(context, size) {
  const { drive, call, runs } = context;
  const { cases } = await call('eval.dataset.get', { datasetId: runs.dataset });
  const [one, three, none] = SHARED_CASES.map(
    (label) => cases.find((entry) => entry.label === label).caseId,
  );
  const make = async (label) =>
    (await call('eval.dataset.create', { project: 'demo', label, caseIds: [one] })).dataset
      .datasetId;
  const add = (datasetId, caseId) =>
    call('eval.dataset.case.upsert', { datasetId, case: { caseId } });
  const shared = await make(`Shared ${size}`);
  const card = (label) =>
    `ids('eval-dataset-card').find(e=>text(e.querySelector('.case'))==='${label} ${size}')`;
  const count = (label) => `${card(label)}?.querySelector('[data-testid=eval-live-count]')`;
  const picked = async (amount, label) => {
    await drive.reach((s) => s.tab === 'Launch', label);
    await until(
      async () =>
        (await drive.read(
          "return all.filter(e=>e.type==='checkbox'&&e.checked&&e.closest?.('.pick-list')).length",
        )) === amount,
      label,
    );
  };

  await open(context, '#evals?view=datasets');
  await until(
    async () => (await drive.read(`return text(${count('Shared')})`)) === '1 live trial →',
    'the listed count',
  );
  // Another client saves a case after the list was read.
  await add(shared, three);
  await drive.click(`${card('Shared')}.querySelector('.case')`);
  await drive.reach(
    (s) => [...s.caseRows].sort().join() === '1 live trial →,3 live trials →',
    'an opened dataset counts the case its own read brought',
  );
  await drive.click("ids('eval-launch-dataset').at(-1)");
  await picked(2, 'both cases in the plan');

  // Launch keeps its read of the dataset while the Datasets tab reads the list again.
  await drive.click(test('evals-tab-datasets'));
  await drive.reach((s) => s.tab === 'Datasets' && s.caseRows.length === 2, 'back to it');
  await add(shared, none);
  await drive.click("all.filter(e=>e.tagName==='BUTTON'&&text(e)==='Refresh'&&shown(e)).at(-1)");
  await drive.reach((s) => s.caseRows.length === 3, 'the case added since');
  await drive.click("ids('eval-launch-dataset').at(-1)");
  await picked(3, 'a second launch plans the case added since the first');

  log(`${size}-snapshots`);
}

/** What the list brought is enough to open a dataset and its live trials without a connection. */
export async function proveOffline(context) {
  const { drive, call, runs, page } = context;
  const label = 'Never opened';
  const { cases } = await call('eval.dataset.get', { datasetId: runs.dataset });
  const { caseId } = cases.find((entry) => entry.label === SHARED_CASES[0]);
  await call('eval.dataset.create', { project: 'demo', label, caseIds: [caseId] });
  await open(context, '#evals?view=datasets');
  const card = `ids('eval-dataset-card').find(e=>text(e.querySelector('.case'))==='${label}')`;
  const counted = `return text(${card}?.querySelector('[data-testid=eval-live-count]'))`;
  await until(async () => (await drive.read(counted)) === '1 live trial →', 'every count');
  await stopGateway();
  for (const [size, width, height] of SIZES) {
    await resize(page, width, height, size === 'phone');
    await drive.click(`${card}.querySelector('.case')`);
    await drive.reach((s) => s.caseRows.join() === '1 live trial →', 'the dataset opens');
    await checked(context, `${size}-offline-dataset`);
    await drive.click(last('eval-live-count'));
    // The only trial opens at once, on a phone over the list.
    await drive.click(test('eval-split-close'));
    await drive.reach(
      (s) => s.trials.length === 1 && /1 live trial of Never opened/.test(s.scope),
      'its live trials',
    );
    await checked(context, `${size}-offline-live`);
    await drive.click(test('evals-tab-datasets'));
    await drive.reach((s) => s.tab === 'Datasets', 'back to the datasets');
    await drive.click("ids('eval-split-close')[0]??ids('eval-dataset-back')[0]");
    await drive.reach((s) => s.cards > 21 && !/dataset=/.test(s.hash), 'the list');
  }
}
