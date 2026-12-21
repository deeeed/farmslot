// Zero mocks: the real node agent admits and runs the commands, on an isolated farm root.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';

const root = await realpath(await mkdtemp(path.join(tmpdir(), 'slot-closeout-')));
after(() => rm(root, { recursive: true, force: true }));
Object.assign(process.env, {
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_HOME: path.join(root, 'home'),
});
const MACHINE = 'linked-node';
const SLOT = 'linked-1';
const slot = { slotId: SLOT, machine: MACHINE };
for (const dir of ['pool', 'projects/proof', 'home'])
  await mkdir(path.join(root, dir), { recursive: true });
await writeFile(path.join(root, 'projects/proof/project.json'), JSON.stringify({ name: 'proof' }));
await writeFile(
  path.join(root, `pool/${MACHINE}.json`),
  JSON.stringify({
    machine: MACHINE,
    host: `${MACHINE}.invalid`,
    project: 'proof',
    env: { FARMSLOT_NODE_LINK_ENABLED: '1' },
    slots: [{ id: SLOT, enabled: true, repo: root }],
  }),
);
await writeFile(
  path.join(root, 'status.json'),
  JSON.stringify({ slots: [{ slot: SLOT, machine: MACHINE, lifecycle: 'ready', slot_epoch: 3 }] }),
);

const { slotGuarded, unsettledCommandSlots } = await import('../core/native-worker-exclusion.js');
const { connectNodeAgent } = await import('./settling-node.test-support.js');
const { closeoutRunCommands, slotCloseoutBlocker } = await import('./slot-command-closeout.js');

async function connect(t: TestContext, withhold: Parameters<typeof connectNodeAgent>[2] = []) {
  const state = await mkdtemp(path.join(root, 'node-'));
  const node = await connectNodeAgent(MACHINE, state, withhold);
  t.after(() => node.disconnect());
  return node;
}

const guardCleared = () =>
  new Promise<void>((resolve) => {
    const stop = unsettledCommandSlots.onCleared(() => {
      stop();
      resolve();
    });
  });

for (const [owner, runId] of [
  ['an earlier run', 'earlier-run'],
  ['the gateway itself, without a lease', undefined],
] as const)
  test(`an agent that cannot list its commands refuses a claim beside one of ${owner}`, async (t) => {
    const node = await connect(t, ['resourceSettle']);
    const open = await node.hang(SLOT, runId);
    let pause: () => void = () => {};
    const paused = new Promise<void>((resolve) => (pause = resolve));
    const cleared = guardCleared();
    const sleep = async () => {
      pause();
      await open.ended;
    };
    assert.match(
      (await slotCloseoutBlocker(slot, { sleep })) ?? '',
      /refuses a new owner for linked-1: .*not confirmed closeout\. Update its node agent/,
    );
    assert.equal(slotGuarded(SLOT), true);
    assert.equal(
      await closeoutRunCommands(slot, 'earlier-run'),
      null,
      'it cannot cancel for a run',
    );
    await paused;
    process.kill(open.pid);
    await cleared;
    assert.equal(await slotCloseoutBlocker(slot), null, 'the next owner is admitted');
    assert.equal(node.methods.includes('node.link.resource.settle'), false);
  });

test('a node-link machine that is offline has confirmed nothing, before the claim or while watched', async (t) => {
  const offline = /linked-node is not connected to confirm/;
  let rounds = 0;
  const cleared = guardCleared();
  let node: Awaited<ReturnType<typeof connect>> | undefined;
  const sleep = async () => {
    // The first watch round finds it still offline, and it returns before the second.
    if (++rounds === 1) assert.equal(slotGuarded(SLOT), true);
    else node ??= await connect(t);
  };
  assert.match((await slotCloseoutBlocker(slot, { sleep })) ?? '', offline);
  await cleared;
  assert.ok(rounds >= 2);
  assert.deepEqual(new Set(node?.methods), new Set(['node.link.resource.settle']));
  assert.equal(await closeoutRunCommands(slot, 'earlier-run'), null);
  await node?.disconnect();
  assert.match((await closeoutRunCommands(slot, 'earlier-run')) ?? '', offline);
});
