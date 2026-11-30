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
      timeoutMs: 1000,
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
