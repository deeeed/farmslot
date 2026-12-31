import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { type NodeLinkCommand, NodeLinkFailure, type NodeLinkGrant } from '@farmslot/protocol';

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

test('large streamed process output (> 256 KB) stays byte-exact in order under delayed ACK backpressure', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-stream-order-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Build a > 400 KB payload containing distinct line indices and multi-byte UTF-8 characters
  // so any out-of-order slice interleaving or split UTF-8 byte sequence breaks the SHA-256 check.
  const lines: string[] = [];
  for (let i = 0; i < 9_000; i++) {
    lines.push(`line-${String(i).padStart(5, '0')}: — café ✓ payload-padding-${i % 97}\n`);
  }
  // Characters that grow most in JSON must not make a frame that holds up the socket.
  const payloadText = `${lines.join('')}${'\x1b'.repeat(50_000)}${'界'.repeat(40_000)}${'😀'.repeat(20_000)}`;
  assert(Buffer.byteLength(payloadText) > 350_000, 'fixture must exceed 256 KB streamBytes limit');
  // The longest identifiers a command may carry count toward the frame too.
  const longId = '界'.repeat(512);
  const fixtureFile = path.join(root, 'large-diff.txt');
  await writeFile(fixtureFile, payloadText, 'utf8');

  const receivedChunks: string[] = [];
  let ackChain: Promise<unknown> = Promise.resolve();
  let cmd!: NodeLinkCommand;
  let largestFrame = 0;
  const agent = new NodeLinkAgent(
    path.join(root, 'receipts'),
    'fixture',
    principal,
    () => true,
    (event, encoded) => {
      assert.equal(encoded, JSON.stringify(event));
      largestFrame = Math.max(largestFrame, Buffer.byteLength(encoded ?? ''));
      const payload = event.payload as
        | {
            kind: 'frame';
            frame: {
              streamId: string;
              incarnation: string;
              offset: number;
              payload: { text: string; stream?: string };
            };
          }
        | { kind: 'reset' };
      if (payload.kind !== 'frame') return true;
      if (payload.frame.payload.stream === 'stdout') {
        receivedChunks.push(payload.frame.payload.text);
      }
      const cursor = {
        streamId: payload.frame.streamId,
        incarnation: payload.frame.incarnation,
        offset: payload.frame.offset,
      };
      // Delay ACKs to force NODE_LINK_LIMITS.streamBytes backpressure mid-stream.
      ackChain = ackChain.then(async () => {
        await new Promise((resolve) => setTimeout(resolve, 4));
        await agent.handle('node.link.ack', { command: cmd, cursor });
      });
      return true;
    },
  );
  t.after(() => agent.retire());

  const proc = {
    argv: [
      globalThis.process.execPath,
      '-e',
      `const fs = require('node:fs'); fs.createReadStream(${JSON.stringify(fixtureFile)}).pipe(process.stdout);`,
    ],
    cwd: root,
    timeoutMs: 15_000,
    maxOutputBytes: 4 * 1024 * 1024,
  };
  const policy: NodeLinkGrant = {
    ...grant(root, longId),
    target: { nodeId: 'fixture', resourceId: longId },
    authority: {
      ...grant(root, longId).authority,
      lease: { runId: longId, contextId: longId, leaseId: longId, generation: longId },
    },
    operations: ['process.run'],
    process: proc,
  };
  cmd = {
    commandId: longId,
    operation: 'process.run',
    target: policy.target,
    authority: policy.authority,
    expiresAt: policy.expiresAt,
    input: proc,
  };
  await agent.handle('node.link.authorize', policy);
  const receipt = (await agent.handle('node.link.command', cmd)) as {
    state: string;
    result: { kind: string; exitCode: number; stdout: { bytes: number; sha256: string } };
  };
  await ackChain;

  assert.equal(receipt.state, 'completed');
  assert.equal(receipt.result.kind, 'streamed-process-result');
  assert.equal(receipt.result.exitCode, 0);
  const reassembled = receivedChunks.join('');
  assert.equal(Buffer.byteLength(reassembled), receipt.result.stdout.bytes);
  assert.equal(
    createHash('sha256').update(reassembled).digest('hex'),
    receipt.result.stdout.sha256,
    'streamed chunks must reassemble in exact byte order without interleaving',
  );
  assert.equal(reassembled, payloadText);
  assert.ok(largestFrame > 32 * 1024 && largestFrame <= 48 * 1024, `${largestFrame} bytes`);
});

test('pre-admission STALE_AUTHORITY and POLICY_REFUSED set admitted:false only when command was never admitted', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-preadmit-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agent = new NodeLinkAgent(
    path.join(root, 'receipts'),
    'fixture',
    principal,
    () => true,
    () => true,
  );
  t.after(() => agent.retire());

  // 1. Grant evicted before command admission -> STALE_AUTHORITY with details.admitted === false.
  const firstPolicy = grant(root, 'grant-evicted');
  await agent.handle('node.link.authorize', firstPolicy);
  await agent.handle('node.link.authorize', {
    ...firstPolicy,
    authority: {
      ...firstPolicy.authority,
      grantId: 'grant-replacement',
      lease: { runId: 'run-2', contextId: 'workspace', leaseId: 'lease-2', generation: '2' },
    },
  });
  const unadmittedCmd: NodeLinkCommand = {
    commandId: 'never-admitted-stale',
    operation: 'file.write',
    target: firstPolicy.target,
    authority: firstPolicy.authority,
    expiresAt: firstPolicy.expiresAt,
    input: { root, relPath: 'nope.txt', content: 'no', expectedHash: null },
  };
  await assert.rejects(agent.handle('node.link.command', unadmittedCmd), (error: unknown) => {
    assert(error instanceof NodeLinkFailure);
    assert.equal(error.code, 'STALE_AUTHORITY');
    assert.equal(error.details?.admitted, false);
    return true;
  });

  // 2. Policy mismatch before admission -> POLICY_REFUSED with details.admitted === false.
  const policyGrant = grant(root, 'grant-policy');
  await agent.handle('node.link.authorize', policyGrant);
  await assert.rejects(
    agent.handle('node.link.command', {
      commandId: 'never-admitted-policy',
      operation: 'file.write',
      target: policyGrant.target,
      authority: policyGrant.authority,
      expiresAt: policyGrant.expiresAt,
      input: { root: '/', relPath: 'escape.txt', content: 'no', expectedHash: null },
    }),
    (error: unknown) => {
      assert(error instanceof NodeLinkFailure);
      assert.equal(error.code, 'POLICY_REFUSED');
      assert.equal(error.details?.admitted, false);
      return true;
    },
  );

  // 3. Command that WAS already admitted on disk must NOT claim admitted:false on a later STALE_AUTHORITY.
  const admittedGrant = grant(root, 'grant-admitted');
  await agent.handle('node.link.authorize', admittedGrant);
  const admittedCmd: NodeLinkCommand = {
    commandId: 'already-admitted-cmd',
    operation: 'file.write',
    target: admittedGrant.target,
    authority: admittedGrant.authority,
    expiresAt: admittedGrant.expiresAt,
    input: { root, relPath: 'written.txt', content: 'yes', expectedHash: null },
  };
  const receipt = (await agent.handle('node.link.command', admittedCmd)) as { state: string };
  assert.equal(receipt.state, 'completed');
  // Evict the grant, then re-send the already-admitted commandId.
  await agent.handle('node.link.authorize', {
    ...admittedGrant,
    authority: {
      ...admittedGrant.authority,
      grantId: 'grant-after-admitted',
      lease: { runId: 'run-3', contextId: 'workspace', leaseId: 'lease-3', generation: '3' },
    },
  });
  await assert.rejects(agent.handle('node.link.command', admittedCmd), (error: unknown) => {
    assert(error instanceof NodeLinkFailure);
    assert.equal(error.code, 'STALE_AUTHORITY');
    assert.notEqual(error.details?.admitted, false);
    return true;
  });

  // 4. Unreadable/corrupt receipt store withholds admitted:false and preserves read failure cause.
  const corruptCmdId = 'corrupt-receipt-cmd';
  const corruptReceiptPath = path.join(
    root,
    'receipts',
    `${createHash('sha256').update(corruptCmdId).digest('hex')}.json`,
  );
  await writeFile(corruptReceiptPath, '{corrupt json', 'utf8');
  await assert.rejects(
    agent.handle('node.link.command', {
      ...admittedCmd,
      commandId: corruptCmdId,
    }),
    (error: unknown) => {
      assert(error instanceof NodeLinkFailure);
      assert.equal(error.code, 'STALE_AUTHORITY');
      assert.notEqual(error.details?.admitted, false);
      assert.match(error.message, /could not verify non-admission from receipt store/u);
      assert(error.cause instanceof Error, 'expected receipt read failure preserved on cause');
      return true;
    },
  );
});

test('process.run exceeding maxBuffer or timeout after >128 KiB returns bounded inline ExecResult instead of mismatched stream summary', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-overflow-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  let cmd!: NodeLinkCommand;
  let ackChain: Promise<unknown> = Promise.resolve();
  const agent = new NodeLinkAgent(
    path.join(root, 'receipts'),
    'fixture',
    principal,
    () => true,
    (event) => {
      const payload = event.payload as
        | {
            kind: 'frame';
            frame: { streamId: string; incarnation: string; offset: number };
          }
        | { kind: 'reset' };
      if (payload.kind !== 'frame') return true;
      const cursor = {
        streamId: payload.frame.streamId,
        incarnation: payload.frame.incarnation,
        offset: payload.frame.offset,
      };
      ackChain = ackChain.then(() =>
        agent.handle('node.link.ack', { command: cmd, cursor }).catch(() => undefined),
      );
      return true;
    },
  );
  t.after(() => agent.retire());

  // 1. maxBuffer overflow after > 200 KiB of stdout.
  const overflowProc = {
    argv: [globalThis.process.execPath, '-e', "process.stdout.write('A'.repeat(400 * 1024));"],
    cwd: root,
    timeoutMs: 15_000,
    maxOutputBytes: 200 * 1024,
  };
  const overflowPolicy: NodeLinkGrant = {
    ...grant(root, 'overflow-inline-fallback'),
    operations: ['process.run'],
    process: overflowProc,
  };
  cmd = {
    commandId: 'overflow-inline-fallback-cmd',
    operation: 'process.run',
    target: overflowPolicy.target,
    authority: overflowPolicy.authority,
    expiresAt: overflowPolicy.expiresAt,
    input: overflowProc,
  };
  await agent.handle('node.link.authorize', overflowPolicy);
  const overflowReceipt = (await agent.handle('node.link.command', cmd)) as {
    state: string;
    result: { kind?: string; exitCode: number; stdout: string; stderr: string };
  };
  await ackChain;
  assert.equal(overflowReceipt.state, 'completed');
  assert.equal(
    overflowReceipt.result.kind,
    undefined,
    'maxBuffer overflow must not return a streamed-process-result with unstreamed stderr',
  );
  assert.equal(overflowReceipt.result.exitCode, 1);
  assert.match(overflowReceipt.result.stderr, /maxBuffer exceeded/);
  assert.ok(
    Buffer.byteLength(JSON.stringify(overflowReceipt.result)) <= 128 * 1024,
    'inline fallback result must remain within the 128 KiB receipt budget',
  );

  // 2. Timeout after > 200 KiB of stdout.
  const timeoutProc = {
    argv: [
      globalThis.process.execPath,
      '-e',
      "process.stdout.write('B'.repeat(200 * 1024)); setTimeout(() => {}, 10_000);",
    ],
    cwd: root,
    timeoutMs: 300,
    maxOutputBytes: 1024 * 1024,
  };
  const timeoutPolicy: NodeLinkGrant = {
    ...grant(root, 'timeout-inline-fallback'),
    operations: ['process.run'],
    process: timeoutProc,
  };
  cmd = {
    commandId: 'timeout-inline-fallback-cmd',
    operation: 'process.run',
    target: timeoutPolicy.target,
    authority: timeoutPolicy.authority,
    expiresAt: timeoutPolicy.expiresAt,
    input: timeoutProc,
  };
  await agent.handle('node.link.authorize', timeoutPolicy);
  const timeoutReceipt = (await agent.handle('node.link.command', cmd)) as {
    state: string;
    result: { kind?: string; exitCode: number; stdout: string; stderr: string };
  };
  await ackChain;
  assert.equal(timeoutReceipt.state, 'completed');
  assert.equal(timeoutReceipt.result.kind, undefined);
  assert.equal(timeoutReceipt.result.exitCode, 124);
  assert.match(timeoutReceipt.result.stderr, /command timed out/);
  assert.ok(Buffer.byteLength(JSON.stringify(timeoutReceipt.result)) <= 128 * 1024);
});
