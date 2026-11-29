import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

import { resolveMachinePoolEntry } from '../../../packages/slot-config/src/machine-pool.js';

import { codexProxy, type StackPoolLayout, stackPoolFiles } from './remote-node-stack.mts';

for (const refuse of [false, true]) {
  test(
    `swallowed review input is durably injected before acceptance, refusal=${refuse}`,
    { timeout: 15_000 },
    async (t) => {
      const root = await mkdtemp(path.join(tmpdir(), 'review-proxy-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const holds = path.join(root, 'holds');
      await mkdir(holds);
      await writeFile(path.join(holds, 'review'), 'swallow');
      const log = path.join(root, 'wire');
      const real = path.join(root, 'real.cjs');
      await writeFile(
        real,
        `#!/usr/bin/env node
const fs = require('node:fs');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line); fs.appendFileSync(${JSON.stringify(log)}, line+'\\n');
 const send = result => process.stdout.write(JSON.stringify({id:m.id,...result})+'\\n');
 if(m.method==='thread/start') send({result:{thread:{id:'retained-thread'}}});
 if(m.method==='thread/inject_items') send(${refuse ? "{error:{code:-32600,message:'injection refused'}}" : '{result:{}}'});
});
`,
        { mode: 0o700 },
      );
      const script = path.join(root, 'proxy.cjs');
      await writeFile(script, codexProxy(real, holds));
      const child = spawn(process.execPath, [script, 'app-server'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      t.after(async () => {
        if (child.exitCode === null) {
          const exited = once(child, 'exit');
          child.stdin.end();
          await exited;
        }
      });
      const responses = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      child.stdin.write(JSON.stringify({ id: 1, method: 'thread/start', params: {} }) + '\n');
      assert.equal(JSON.parse((await responses.next()).value!).result.thread.id, 'retained-thread');
      child.stdin.write(
        JSON.stringify({
          id: 2,
          method: 'turn/start',
          params: { threadId: 'retained-thread', input: [{ type: 'text', text: 'review input' }] },
        }) + '\n',
      );
      const reply = JSON.parse((await responses.next()).value!);
      const wire = (await readFile(log, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const injected = wire.find((message) => message.method === 'thread/inject_items');
      assert.ok(
        injected,
        'the real runner must persist the user input before the fixture accepts it',
      );
      assert.deepEqual(injected.params, {
        threadId: 'retained-thread',
        items: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'review input' }],
          },
        ],
      });
      assert.equal(
        wire.some((message) => message.method === 'turn/start'),
        false,
        'no model turn is forwarded',
      );
      assert.equal(reply.id, 2);
      if (refuse) assert.equal(reply.error.message, 'injection refused');
      else assert.ok(reply.result.turn.id);
    },
  );
}

const poolLayout = (projects: string[], nodeLink?: boolean): StackPoolLayout => ({
  machine: 'recovery-node',
  proofHost: 'recovery-node.invalid',
  sshUser: 'operator',
  projects,
  slots: projects.map((project) => `${project}-1`),
  slotRepo: (slotId) => `/fixture/slots/${slotId}`,
  claudePath: '/fixture/bin/claude',
  nodeLink,
});

const poolEntries = async (dir: string) =>
  Promise.all(
    (await readdir(dir)).map(async (file) => ({
      file,
      pool: JSON.parse(await readFile(path.join(dir, file), 'utf8')),
    })),
  );

/** Writes the stack's pool files and resolves the machine from each view as the gateway does. */
async function resolveStackPools(root: string, layout: StackPoolLayout) {
  for (const { dir, file, pool } of stackPoolFiles(layout)) {
    await mkdir(path.join(root, dir), { recursive: true });
    await writeFile(path.join(root, dir, file), JSON.stringify(pool));
  }
  const resolve = async (dir: string) =>
    resolveMachinePoolEntry(await poolEntries(path.join(root, dir)), layout.machine);
  return { gateway: await resolve('pool'), node: await resolve('node-pool') };
}

test('a multi-project stack resolves its machine from canonical pools without the node link', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'stack-pools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { gateway, node } = await resolveStackPools(root, poolLayout(['recovery-a', 'recovery-b']));
  for (const [view, entry, host] of [
    ['gateway', gateway, 'recovery-node.invalid'],
    ['node', node, 'localhost'],
  ] as const) {
    assert.equal(entry?.file, 'recovery-node.json', view);
    assert.equal(entry.pool.host, host, view);
    assert.equal(entry.pool.claude_path, '/fixture/bin/claude', view);
    assert.equal(entry.pool.dispatch_cmd, 'cd {repo} && {claude_path} {safety_flags}', view);
    assert.equal(entry.pool.env, undefined, `${view}: the node link stays off`);
  }
  // Without the canonical file the same pools are ambiguous, as recovery-matrix saw.
  await unlink(path.join(root, 'pool', 'recovery-node.json'));
  const entries = await poolEntries(path.join(root, 'pool'));
  assert.throws(
    () => resolveMachinePoolEntry(entries, 'recovery-node'),
    /ambiguous pool settings; configure pool\/recovery-node\.json/,
  );
});

test('the node link alone enables FARMSLOT_NODE_LINK_ENABLED, and one project needs no canonical pool', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'stack-pools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const projects of [['recovery-a'], ['recovery-a', 'recovery-b']]) {
    const linked = await resolveStackPools(
      path.join(root, `linked-${projects.length}`),
      poolLayout(projects, true),
    );
    for (const entry of [linked.gateway, linked.node]) {
      assert.equal(entry?.file, 'recovery-node.json');
      assert.deepEqual(entry.pool.env, { FARMSLOT_NODE_LINK_ENABLED: '1' });
    }
  }
  const single = await resolveStackPools(path.join(root, 'single'), poolLayout(['recovery-a']));
  assert.equal(single.gateway?.file, 'recovery-a.json');
  assert.equal(single.gateway.pool.env, undefined);
  assert.deepEqual(
    stackPoolFiles(poolLayout(['recovery-a'])).map(({ dir, file }) => `${dir}/${file}`),
    ['pool/recovery-a.json', 'node-pool/recovery-a.json'],
  );
});
