import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { NodeLinkCommand, NodeLinkGrant } from '@farmslot/protocol';

import { NodeLinkAgent } from './agent.js';

const principal = { principalId: 'node-fixture', generation: 0 };
function grant(root: string, id: string): NodeLinkGrant {
  return {
    target: { nodeId: 'fixture', resourceId: 'workspace' },
    root,
    authority: {
      requester: { principalId: 'operator', generation: 1 },
      executor: principal,
      grantId: id,
      approvalId: id,
      approval: 'framework',
    },
    expiresAt: Date.now() + 60_000,
    operations: ['file.write'],
  };
}

test('more than thirty-two definitive pre-admission refusals do not leak grants', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-refusal-grants-')));
  const agent = new NodeLinkAgent(
    path.join(root, 'receipts'),
    'fixture',
    principal,
    () => true,
    () => true,
  );
  t.after(async () => {
    await agent.retire();
    await rm(root, { recursive: true, force: true });
  });
  for (let n = 0; n < 40; n++) {
    const policy = grant(root, `grant-${n}`);
    await agent.handle('node.link.authorize', policy);
    const command: NodeLinkCommand = {
      commandId: `command-${n}`,
      operation: 'file.write',
      target: policy.target,
      authority: policy.authority,
      expiresAt: Date.now() - 1,
      input: { root, relPath: 'never-written', content: 'no' },
    };
    await assert.rejects(agent.handle('node.link.command', command), { code: 'COMMAND_EXPIRED' });
  }
});

test('settled process streams with lost release cannot permanently exhaust connection capacity', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-settled-streams-')));
  const agent = new NodeLinkAgent(
    path.join(root, 'receipts'),
    'fixture',
    principal,
    () => true,
    () => true,
  );
  t.after(async () => {
    await agent.retire();
    await rm(root, { recursive: true, force: true });
  });
  for (let n = 0; n < 40; n++) {
    const process = {
      argv: [globalThis.process.execPath, '-e', 'process.stdout.write("x")'],
      cwd: root,
      timeoutMs: 1000,
      maxOutputBytes: 1024,
    };
    const policy: NodeLinkGrant = {
      ...grant(root, `grant-${n}`),
      operations: ['process.run'],
      process,
    };
    await agent.handle('node.link.authorize', policy);
    const result = await agent.handle('node.link.command', {
      commandId: `process-${n}`,
      operation: 'process.run',
      target: policy.target,
      authority: policy.authority,
      expiresAt: policy.expiresAt,
      input: process,
    });
    assert(
      result && typeof result === 'object' && 'state' in result && result.state === 'completed',
    );
  }
});

test('authorize reclaims settled streams when mixed grants reach inFlight capacity', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-mixed-grants-')));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  // Populate 20 settled process streams (below streams.size === 32) without releasing them,
  // capturing emitted stream frame cursors so we can verify an unacknowledged stream
  // stays valid for final ACK even after mixed grants reclaim its execution grant.
  const sentFrames: Array<{
    command: NodeLinkCommand;
    cursor: { streamId: string; incarnation: string; offset: number };
  }> = [];
  const commands = new Map<string, NodeLinkCommand>();
  const trackingAgent = new NodeLinkAgent(
    path.join(root, 'receipts-ack'),
    'fixture',
    principal,
    () => true,
    (event) => {
      const payload =
        event && typeof event === 'object' && 'payload' in event
          ? (event as { payload?: unknown }).payload
          : undefined;
      if (
        payload &&
        typeof payload === 'object' &&
        'kind' in payload &&
        payload.kind === 'frame' &&
        'frame' in payload
      ) {
        const inner = payload.frame as {
          streamId: string;
          incarnation: string;
          offset: number;
          payload: { commandId: string };
        };
        const match = commands.get(inner.payload.commandId);
        if (match) {
          sentFrames.push({
            command: match,
            cursor: {
              streamId: inner.streamId,
              incarnation: inner.incarnation,
              offset: inner.offset,
            },
          });
        }
      }
      return true;
    },
  );
  t.after(() => trackingAgent.retire());
  for (let n = 0; n < 20; n++) {
    const process = {
      argv: [globalThis.process.execPath, '-e', 'process.stdout.write("ok")'],
      cwd: root,
      timeoutMs: 10_000,
      maxOutputBytes: 1024,
    };
    const policy: NodeLinkGrant = {
      ...grant(root, `stream-grant-${n}`),
      operations: ['process.run'],
      process,
    };
    const cmd: NodeLinkCommand = {
      commandId: `stream-cmd-${n}`,
      operation: 'process.run',
      target: policy.target,
      authority: policy.authority,
      expiresAt: policy.expiresAt,
      input: process,
    };
    commands.set(cmd.commandId, cmd);
    await trackingAgent.handle('node.link.authorize', policy);
    const result = await trackingAgent.handle('node.link.command', cmd);
    assert(
      result && typeof result === 'object' && 'state' in result && result.state === 'completed',
    );
  }
  // Bind 20 additional non-stream grants; total grants would exceed 32 unless settled streams are reclaimed.
  for (let n = 0; n < 20; n++) {
    const policy = grant(root, `file-grant-${n}`);
    await trackingAgent.handle('node.link.authorize', policy);
  }
  // Rebinding and retrying a command whose settled unacked stream already had its grant reclaimed
  // must not revoke the freshly rebound grant when grant capacity is reached again.
  const firstFrame = sentFrames[0]!;
  const retryGrant: NodeLinkGrant = {
    authority: firstFrame.command.authority,
    target: firstFrame.command.target,
    expiresAt: Date.now() + 60_000,
    operations: ['process.run'],
    process: firstFrame.command.input as NodeLinkGrant['process'],
  };
  await trackingAgent.handle('node.link.authorize', retryGrant);
  // Top up grants to full 32 capacity before retrying node.link.command so pruneStreams runs under pressure.
  for (let n = 20; n < 31; n++) {
    await trackingAgent.handle('node.link.authorize', grant(root, `file-grant-${n}`));
  }
  const retriedReceipt = await trackingAgent.handle('node.link.command', firstFrame.command);
  assert(
    retriedReceipt &&
      typeof retriedReceipt === 'object' &&
      'state' in retriedReceipt &&
      retriedReceipt.state === 'completed',
  );
  // Final ACK for an earlier settled stream must still match its original incarnation (no INVALID_CURSOR).
  assert.ok(sentFrames.length > 0, 'at least one stream frame was emitted');
  const ack = await trackingAgent.handle('node.link.ack', {
    command: firstFrame.command,
    cursor: firstFrame.cursor,
  });
  assert.deepEqual(ack, { acknowledged: firstFrame.cursor.offset });
});

test('refreshing a settled stream grant below capacity is not revoked when later pressure triggers pruning', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-refresh-grant-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agent = new NodeLinkAgent(
    path.join(root, 'receipts'),
    'fixture',
    principal,
    () => true,
    () => true,
  );
  t.after(() => agent.retire());

  // Settle two unacked process streams (2 grants).
  const streamCommands: NodeLinkCommand[] = [];
  for (let n = 0; n < 2; n++) {
    const proc = {
      argv: [globalThis.process.execPath, '-e', 'process.stdout.write("hi")'],
      cwd: root,
      timeoutMs: 10_000,
      maxOutputBytes: 1024,
    };
    const policy: NodeLinkGrant = {
      ...grant(root, `refresh-stream-${n}`),
      operations: ['process.run'],
      process: proc,
    };
    const cmd: NodeLinkCommand = {
      commandId: `refresh-stream-cmd-${n}`,
      operation: 'process.run',
      target: policy.target,
      authority: policy.authority,
      expiresAt: policy.expiresAt,
      input: proc,
    };
    streamCommands.push(cmd);
    await agent.handle('node.link.authorize', policy);
    await agent.handle('node.link.command', cmd);
  }

  // Fill to 31 grants (below 32, so neither settled stream has been pruned yet).
  for (let n = 0; n < 29; n++) {
    await agent.handle('node.link.authorize', grant(root, `filler-grant-${n}`));
  }

  // Refresh stream 0's grant while at 31 grants (still below capacity).
  const targetCmd = streamCommands[0]!;
  await agent.handle('node.link.authorize', {
    authority: targetCmd.authority,
    target: targetCmd.target,
    expiresAt: Date.now() + 60_000,
    operations: ['process.run'],
    process: targetCmd.input as NodeLinkGrant['process'],
  });

  // Fill to 32 grants and add one more binding so pruneStreams(true) runs under pressure:
  // stream 1's stale grant is reclaimed, while stream 0's refreshed grant stays bound.
  await agent.handle('node.link.authorize', grant(root, 'filler-grant-29'));
  await agent.handle('node.link.authorize', grant(root, 'filler-grant-30'));

  // Retrying stream 0 must succeed with its refreshed grant (no STALE_AUTHORITY).
  const retryReceipt = await agent.handle('node.link.command', targetCmd);
  assert(
    retryReceipt &&
      typeof retryReceipt === 'object' &&
      'state' in retryReceipt &&
      retryReceipt.state === 'completed',
  );
});

test('concurrent stdout and stderr bursts above streamBytes never evict unsent frames or reset', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-concurrent-streams-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const frames: Array<{
    kind: string;
    frame?: {
      offset: number;
      streamId: string;
      incarnation: string;
      payload: { stream?: string; text?: string };
    };
  }> = [];
  let command: NodeLinkCommand;
  let ackChain = Promise.resolve();
  const agent = new NodeLinkAgent(
    path.join(root, 'receipts'),
    'fixture',
    principal,
    () => true,
    (event) => {
      if (event.event === 'node.link.stream') {
        const payload = event.payload as (typeof frames)[number];
        frames.push(payload);
        if (payload.kind === 'frame' && payload.frame) {
          const cursor = {
            streamId: payload.frame.streamId,
            incarnation: payload.frame.incarnation,
            offset: payload.frame.offset,
          };
          ackChain = ackChain.then(async () => {
            await new Promise((resolve) => setTimeout(resolve, 1));
            await agent.handle('node.link.ack', { command, cursor });
          });
        }
      }
      return true;
    },
  );
  t.after(async () => {
    await ackChain.catch(() => {});
    await agent.retire();
  });
  const proc = {
    argv: [
      globalThis.process.execPath,
      '-e',
      'for (let i = 0; i < 6; i++) { process.stdout.write("A".repeat(60000)); process.stderr.write("B".repeat(60000)); }',
    ],
    cwd: root,
    timeoutMs: 15_000,
    maxOutputBytes: 2 * 1024 * 1024,
  };
  const policy: NodeLinkGrant = {
    ...grant(root, 'concurrent-stream-burst'),
    operations: ['process.run'],
    process: proc,
  };
  command = {
    commandId: 'concurrent-stream-burst-cmd',
    operation: 'process.run',
    target: policy.target,
    authority: policy.authority,
    expiresAt: policy.expiresAt,
    input: proc,
  };
  await agent.handle('node.link.authorize', policy);
  const receipt = await agent.handle('node.link.command', command);
  assert(
    receipt && typeof receipt === 'object' && 'state' in receipt && receipt.state === 'completed',
  );
  assert.equal(
    frames.filter((entry) => entry.kind === 'reset').length,
    0,
    'serialized appends must never evict unsent frames and trigger reset',
  );
  const stdout = frames
    .filter((entry) => entry.kind === 'frame' && entry.frame?.payload.stream === 'stdout')
    .map((entry) => entry.frame?.payload.text ?? '')
    .join('');
  const stderr = frames
    .filter((entry) => entry.kind === 'frame' && entry.frame?.payload.stream === 'stderr')
    .map((entry) => entry.frame?.payload.text ?? '')
    .join('');
  assert.equal(stdout.length, 360_000);
  assert.equal(stderr.length, 360_000);
});
