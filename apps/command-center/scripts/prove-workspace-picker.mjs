// The farm-first workspace picker of the new chat form, end to end on the built bundle at 1280x860
// and 375x812: a private gateway, two native nodes, three farms, seeded runs and live chats on the
// fixture runner. Every step is a real click or key press.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-workspace-picker.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import path from 'node:path';

import {
  base,
  env,
  log,
  open,
  output,
  resize,
  runProof,
  source,
  temporary,
  until,
  url,
} from './lib/sessions-proof-stack.mjs';

env.FARMSLOT_PROJECTS_DIR = path.join(temporary, 'projects');

const LONG_FARM = 'a-farm-with-quite-a-long-project-name';
const STATE = `const picker=all.find(e=>e.tagName==='NATIVE-WORKSPACE-PICKER'&&shown(e));
  const $=q=>[...(picker?.shadowRoot.querySelectorAll(q)??[])];
  const rows=$('[data-workspace-key]');const auto=$('[data-auto-pick-key]')[0];const modal=$('.modal')[0];
  const active=$('[data-workspace-index][data-active=true]')[0];
  const inside=(e,p)=>{const a=e.getBoundingClientRect(),b=p.getBoundingClientRect();
    return a.left>=b.left-1&&a.right<=b.right+1&&e.scrollWidth<=e.clientWidth+1;};
  const pill=a=>Object.fromEntries($('['+a+']').map(e=>[e.getAttribute(a),e.querySelector('.pill-count').textContent.trim()]));
  return {ready:Boolean(picker),open:Boolean(modal),trigger:text($('.trigger-title')[0]),
    farms:pill('data-farm-pill'),nodes:pill('data-node-pill'),
    pressed:$('[aria-pressed=true]').map(e=>e.dataset.farmPill??e.dataset.nodePill),
    labels:rows.map(e=>e.dataset.choiceLabel),
    badges:Object.fromEntries(rows.map(e=>[e.dataset.choiceLabel,text(e.querySelector('[data-slot-occupancy]'))])),
    auto:text(auto?.querySelector('.option-label')),
    active:active?(active===auto?'auto':active.dataset.choiceLabel):'',
    described:(({shadowRoot:r}={})=>text(r?.getElementById(r.activeElement?.getAttribute('aria-activedescendant'))?.querySelector('.option-label')))(picker??{}),
    focus:picker?.shadowRoot.activeElement?.dataset.testid??'',
    chosen:picker?{cwd:picker.cwd,node:picker.executionNodeId,custom:picker.customCwd}:null,
    spill:modal?[...$('.pill,.option,.toolbar,.footer,.tabs'),...$('.listbox')].filter(e=>!inside(e,modal))
      .map(e=>e.className+':'+text(e).slice(0,40)):[]};`;

const KEYS = { ArrowDown: 40, ArrowUp: 38, Enter: 13 };
async function press(page, ...keys) {
  for (const key of keys) {
    const event = { key, code: key, windowsVirtualKeyCode: KEYS[key] };
    await page.session.call('Input.dispatchKeyEvent', { type: 'keyDown', ...event });
    await page.session.call('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  }
}

const inPicker = (selector) =>
  `all.find(e=>e.matches(${JSON.stringify(selector)})&&e.getRootNode().host?.tagName==='NATIVE-WORKSPACE-PICKER'&&shown(e))`;
const TRIGGER = inPicker('.trigger');
const SEARCH = inPicker('.search-input');
const farmPill = (farm) => inPicker(`[data-farm-pill="${farm}"]`);
const nodePill = (node) => inPicker(`[data-node-pill="${node}"]`);

function startSecondNode({ name, secret }) {
  const nativeState = path.join(temporary, 'second-native');
  const fd = openSync(path.join(output, 'second-node.log'), 'w');
  const child = spawn(process.execPath, ['--import', 'tsx', 'services/node/src/index.ts'], {
    cwd: source,
    env: {
      ...base,
      FARMSLOT_HOME: path.join(temporary, 'second-home'),
      FARMSLOT_POOL_DIR: path.join(temporary, 'pool'),
      FARMSLOT_NATIVE_STATE_DIR: nativeState,
      FARMSLOT_NODE_TOKEN: secret,
      FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
      SCREEN_CONTROL_SOCKET: path.join(temporary, 'second.sock'),
      GATEWAY_URL: url,
      MACHINE_NAME: name,
      TSX_TSCONFIG_PATH: path.join(source, 'services/node/tsconfig.json'),
    },
    stdio: ['ignore', fd, fd],
  });
  closeSync(fd);
  return async () => {
    if (child.exitCode === null && !child.signalCode) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      await exited;
      clearTimeout(timer);
    }
    // The node's native host outlives it by design; its state directory names it.
    spawnSync('pkill', ['-f', nativeState]);
  };
}

/** Nothing in the open modal sticks out of it, and the page does not scroll sideways. */
async function fits({ shot, state }, name) {
  await shot(name);
  assert.deepEqual((await state()).spill, [], `${name} clips`);
}

async function viewport({ page, drive, runs }, size) {
  const { click, type, reach } = drive;
  const { slots, secondNode } = runs;
  const shown = (name) => fits(drive, `${size}-${name}`);
  const farmIs = (farm, check = () => true) =>
    reach((s) => s.pressed[0] === farm && check(s), `farm ${farm}`);
  await open({ page }, '#terminal?view=new&transport=native');
  await reach((s) => s.ready && s.trigger, 'new chat form');

  await click(TRIGGER);
  const all = await reach((s) => s.open && s.farms['wallet-app'] === '16', 'picker');
  assert.deepEqual(all.pressed, ['all', 'all']);
  assert.equal(all.farms['docs-site'], '2');
  assert.equal(all.auto, '', 'no farm, no auto-pick');
  assert.equal(all.badges['wallet-1'], 'busy');
  assert.equal(all.badges['wallet-2'], '1 active');
  assert.equal(all.badges['wallet-3'], 'idle');
  await shown('1-all');

  // Mouse: farm pill, then the auto-pick row. The chats are on the first node, so the second one's
  // idle slots win the tie, although their names sort last.
  await click(farmPill('wallet-app'));
  const wallet = await farmIs('wallet-app', (s) => s.labels.length === 16);
  assert.equal(wallet.auto, `Auto-pick idle slot · zeta-wallet-1 · ${secondNode.name} (idle)`);
  assert.equal(wallet.nodes[secondNode.name], '4', 'node pills count the farm');
  assert.deepEqual([wallet.active, wallet.focus], ['auto', 'native-workspace-search']);
  assert.equal(wallet.described, wallet.auto, 'the search box names the highlighted row');
  await shown('2-farm');
  await click(inPicker('[data-auto-pick-key]'));
  const mouse = await reach((s) => !s.open && s.trigger === 'zeta-wallet-1', 'mouse pick');
  assert.deepEqual(mouse.chosen, {
    cwd: slots['zeta-wallet-1'],
    node: secondNode.name,
    custom: false,
  });

  // Keyboard: down and back up to the auto-pick, then Enter. Farm and node filters combine.
  await click(TRIGGER);
  await reach((s) => s.open, 'picker again');
  await click(farmPill('wallet-app'));
  await farmIs('wallet-app');
  const firstNode = Object.keys(wallet.nodes).find((id) => id !== 'all' && id !== secondNode.name);
  await click(nodePill(firstNode));
  const onNode = await farmIs('wallet-app', (s) => s.labels.length === 12);
  assert.match(onNode.auto, /^Auto-pick idle slot · wallet-3 · .* \(idle\)$/);
  await press(page, 'ArrowDown');
  await reach((s) => s.active === onNode.labels[0], 'ArrowDown leaves the auto-pick');
  await press(page, 'ArrowUp');
  await reach((s) => s.active === 'auto', 'ArrowUp returns to it');
  await press(page, 'Enter');
  const keyed = await reach((s) => !s.open && s.trigger === 'wallet-3', 'keyboard pick');
  assert.equal(keyed.chosen.cwd, slots['wallet-3']);

  // Search alone: a farm's name offers its auto-pick, a slot's name takes that slot.
  await click(TRIGGER);
  await reach((s) => s.open, 'picker for search');
  await type(SEARCH, 'docs');
  const docs = await reach((s) => s.active === 'auto' && s.labels.length === 2, 'farm search');
  assert.match(docs.auto, /^Auto-pick least busy slot · docs-2 · .* \(1 active chat\)$/);
  await shown('3-least-busy');
  await page.session.call('Input.insertText', { text: '-1' });
  await reach((s) => s.active === 'docs-1', 'slot search');
  await press(page, 'Enter');
  await reach((s) => !s.open && s.trigger === 'docs-1', 'a busy slot can still be chosen');

  // The longest farm name, and an overridden row below the auto-pick.
  await click(TRIGGER);
  await reach((s) => s.open, 'picker for override');
  await click(farmPill(LONG_FARM));
  await farmIs(LONG_FARM, (s) => s.labels.length === 8);
  await shown('4-long-name');
  await click(inPicker('[data-choice-label="long-5"]'));
  await reach((s) => !s.open && s.trigger === 'long-5', 'manual override');
  log(size);
}

/** Occupancy follows the live session list while the picker stays open. */
async function liveUpdate({ call, page, drive }, docsChat) {
  await open({ page }, '#terminal?view=new&transport=native');
  await drive.reach((s) => s.ready && s.trigger, 'new chat form');
  await drive.click(TRIGGER);
  await drive.reach((s) => s.open, 'picker');
  await drive.click(farmPill('docs-site'));
  await drive.reach((s) => s.auto.includes('(1 active chat)'), 'docs is busy');
  await call('native.session.close', {
    sessionId: docsChat.id,
    executionNodeId: docsChat.executionNodeId,
  });
  await drive.reach(
    (s) => s.auto.startsWith('Auto-pick idle slot · docs-2') && s.badges['docs-2'] === 'idle',
    'closing the chat frees the slot',
  );
  log('live update');
}

async function prove(ctx) {
  const { call, create, page, runs } = ctx;
  const stopSecondNode = startSecondNode(runs.secondNode);
  try {
    let executionNodes = [];
    await until(
      async () => {
        ({ executionNodes = [] } = await call('native.session.catalog', {}));
        const second = executionNodes.find((node) => node.executionNodeId === runs.secondNode.name);
        return second && !second.unavailableReason;
      },
      'second node',
      60_000,
    ).catch((error) => {
      throw new Error(`${error.message}: ${JSON.stringify(executionNodes)}`);
    });
    const chats = {};
    for (const slot of ['wallet-2', 'docs-2'])
      chats[slot] = (
        await until(() => create({ name: `proof-${slot}`, cwd: runs.slots[slot] }), slot, 90_000)
      ).session;
    await resize(page, 1280, 860, false);
    await viewport(ctx, 'desktop');
    await resize(page, 375, 812, true);
    await viewport(ctx, 'phone');
    await liveUpdate(ctx, chats['docs-2']);
    return { viewports: ['1280x860', '375x812'] };
  } finally {
    await stopSecondNode();
  }
}

await runProof('apps/command-center/scripts/workspace-picker-proof-fixture.mts', STATE, prove, {
  built: true,
});
